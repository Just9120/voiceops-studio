from __future__ import annotations

from datetime import datetime, timedelta
from enum import Enum
from typing import Callable

from sqlalchemy.orm import Session

from .job_claim_lease import JobLeaseError, acquire_job_lease, acquire_next_ready_job_lease, independent_job_filters
from .job_processing_orchestrator import (
    JobProcessingOrchestrationError,
    JobProcessingOrchestrationResult,
    orchestrate_processing_job,
)
from .security import utcnow
from .diagnostics import resolve_job_correlation_id, write_diagnostic_event
from .models import JobSourceStatus, SourceType, TranscriptionJob
from .stage_timings import record_job_stages, record_queue_wait
from .worker_pipeline import current_pipeline, is_independent_worker, parallel_source_size_limit


class JobProcessingRunnerReason(str, Enum):
    claim_failed = "claim_failed"
    claim_commit_failed = "claim_commit_failed"
    orchestration_failed = "orchestration_failed"


class JobProcessingRunnerError(RuntimeError):
    def __init__(self, reason: JobProcessingRunnerReason):
        self.reason = reason
        super().__init__(reason.value)


def claim_next_and_orchestrate_processing_job(
    db: Session,
    *,
    lease_owner_id: str,
    lease_ttl: timedelta,
    settings,
    clock: Callable[[], datetime] | None = None,
    next_lease_acquirer: Callable = acquire_next_ready_job_lease,
    orchestrator: Callable = orchestrate_processing_job,
    heartbeat_session_factory: Callable | None = None,
) -> JobProcessingOrchestrationResult | None:
    """Claim the next ready queued job, commit the lease, then run the orchestrator once.

    Idle state is represented by ``None`` and ends the selection transaction.
    """

    clock = clock or utcnow
    now = clock()
    try:
        handle = next_lease_acquirer(
            db,
            lease_owner_id=lease_owner_id,
            now=now,
            lease_ttl=lease_ttl,
        )
    except JobLeaseError:
        db.rollback()
        raise
    except Exception as exc:
        db.rollback()
        raise JobProcessingRunnerError(JobProcessingRunnerReason.claim_failed) from exc

    if handle is None:
        db.rollback()
        return None

    return _commit_and_orchestrate(
        db,
        handle=handle,
        settings=settings,
        clock=clock,
        orchestrator=orchestrator,
        lease_ttl=lease_ttl,
        heartbeat_session_factory=heartbeat_session_factory,
    )


def claim_and_orchestrate_processing_job(
    db: Session,
    *,
    job_id: str,
    lease_owner_id: str,
    lease_ttl: timedelta,
    settings,
    clock: Callable[[], datetime] | None = None,
    lease_acquirer: Callable = acquire_job_lease,
    orchestrator: Callable = orchestrate_processing_job,
    heartbeat_session_factory: Callable | None = None,
) -> JobProcessingOrchestrationResult:
    """Claim one explicit queued job, commit the lease, then run the orchestrator once."""

    clock = clock or utcnow
    now = clock()
    try:
        handle = lease_acquirer(
            db,
            job_id=job_id,
            lease_owner_id=lease_owner_id,
            now=now,
            lease_ttl=lease_ttl,
        )
    except JobLeaseError:
        db.rollback()
        raise
    except Exception as exc:
        db.rollback()
        raise JobProcessingRunnerError(JobProcessingRunnerReason.claim_failed) from exc

    return _commit_and_orchestrate(
        db,
        handle=handle,
        settings=settings,
        clock=clock,
        orchestrator=orchestrator,
        lease_ttl=lease_ttl,
        heartbeat_session_factory=heartbeat_session_factory,
    )


def _commit_and_orchestrate(
    db: Session,
    *,
    handle,
    settings,
    clock: Callable[[], datetime],
    orchestrator: Callable,
    lease_ttl: timedelta,
    heartbeat_session_factory: Callable | None,
) -> JobProcessingOrchestrationResult:
    try:
        job = db.get(TranscriptionJob, handle.job_id)
        if job:
            correlation_id = resolve_job_correlation_id(
                owner_user_id=job.owner_user_id, job_id=job.id, now=clock(), transaction=db,
            )
            event = write_diagnostic_event(
                owner_user_id=job.owner_user_id, component="worker", event_code="JOB_CLAIMED",
                project_id=job.project_id, job_id=job.id, correlation_id=correlation_id,
                metadata={}, now=clock(), transaction=db,
            )
            if not event.persisted:
                raise JobProcessingRunnerError(JobProcessingRunnerReason.claim_commit_failed)
        created_at = job.created_at if job else None
        claimed_at = job.claimed_at if job else None
        attempt = (job.attempt_count or 0) + 1 if job else None
        db.commit()
    except Exception as exc:
        db.rollback()
        raise JobProcessingRunnerError(JobProcessingRunnerReason.claim_commit_failed) from exc

    try:
        kwargs = dict(
            job_id=handle.job_id,
            lease_owner_id=handle.lease_owner_id,
            lease_generation=handle.lease_generation,
            settings=settings,
            clock=clock,
            lease_ttl=lease_ttl,
        )
        if heartbeat_session_factory is not None:
            kwargs["heartbeat_session_factory"] = heartbeat_session_factory
        _configure_independent_runner(
            job=job, owner=handle.lease_owner_id, settings=settings, clock=clock,
            orchestrator=orchestrator, lease_ttl=lease_ttl, heartbeat_session_factory=heartbeat_session_factory,
        )
        with record_job_stages(heartbeat_session_factory, job, generation=handle.lease_generation, attempt=attempt) as recorder:
            record_queue_wait(recorder, kind="transcription", created_at=created_at, claimed_at=claimed_at or clock())
            return orchestrator(db, **kwargs)
    except JobProcessingOrchestrationError:
        db.rollback()
        raise
    except Exception as exc:
        db.rollback()
        raise JobProcessingRunnerError(JobProcessingRunnerReason.orchestration_failed) from exc


def _configure_independent_runner(*, job, owner, settings, clock, orchestrator, lease_ttl, heartbeat_session_factory):
    pipeline = current_pipeline()
    if pipeline is None or is_independent_worker():
        return
    pipeline.set_independent(None)
    if (
        job is None or heartbeat_session_factory is None or not pipeline.can_start()
        or job.provider != "elevenlabs" or (job.attempt_count or 0) != 0
        or job.media_clip_start_seconds is not None or job.media_clip_end_seconds is not None
        or len(job.sources) != 1 or job.sources[0].status != JobSourceStatus.queued
    ):
        return
    source = job.sources[0].source
    maximum_size = min(parallel_source_size_limit(), settings.source_max_upload_bytes)
    if (
        source is None or source.source_type != SourceType.local_upload
        or source.reference_class != "transcription" or source.prepared_audio_context_json is not None
        or not source.s3_object_key or not source.size_bytes or source.size_bytes > maximum_size
    ):
        return
    primary = dict(job_id=job.id, source_id=source.id, storage_key=source.s3_object_key,
                   owner_user_id=job.owner_user_id, maximum_size=maximum_size)

    def select_auxiliary(db, *, lease_owner_id, now, lease_ttl):
        # SQLite cannot provide the required SKIP LOCKED semantics.
        if db.get_bind().dialect.name != "postgresql" or not pipeline.can_start():
            return None
        return acquire_next_ready_job_lease(
            db, lease_owner_id=lease_owner_id, now=now, lease_ttl=lease_ttl,
            additional_filters=independent_job_filters(now=now, **primary),
            should_stop=lambda: pipeline.stop_event.is_set() or pipeline.tripped.is_set(),
        )

    def run_auxiliary():
        with pipeline.session_factory() as db:
            return claim_next_and_orchestrate_processing_job(
                db, lease_owner_id=owner[:116] + ":lookahead", lease_ttl=lease_ttl,
                settings=settings, clock=clock, next_lease_acquirer=select_auxiliary,
                orchestrator=orchestrator, heartbeat_session_factory=heartbeat_session_factory,
            )

    pipeline.set_independent(run_auxiliary)
