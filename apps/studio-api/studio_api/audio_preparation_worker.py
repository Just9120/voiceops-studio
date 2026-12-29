from __future__ import annotations

from datetime import datetime, timedelta
from typing import Callable

from sqlalchemy.orm import Session

from .audio_preparation_processor import process_claimed_audio_preparation_job
from .audio_preparation_service import claim_next_audio_preparation_job
from .audio_preparation_service import renew_audio_preparation_lease
from .job_lease_heartbeat import (
    LEASE_HEARTBEAT_STAGE_SOURCE_PROVIDER,
    LeaseHeartbeat,
    lease_heartbeat_stage,
)
from .security import utcnow
from .stage_timings import record_job_stages, record_queue_wait


def claim_next_and_process_audio_preparation(
    db: Session,
    *,
    lease_owner_id: str,
    lease_ttl: timedelta,
    settings,
    clock: Callable[[], datetime] | None = None,
    processor: Callable = process_claimed_audio_preparation_job,
    heartbeat_session_factory: Callable | None = None,
    heartbeat_controller_factory: Callable = LeaseHeartbeat,
    **_ignored,
):
    now = (clock or utcnow)()
    try:
        job = claim_next_audio_preparation_job(
            db,
            lease_owner_id=lease_owner_id,
            now=now,
            lease_ttl=lease_ttl,
        )
        if job is None:
            db.rollback()
            return None
        job_id = job.id
        generation = job.lease_generation
        created_at = job.created_at
        db.commit()
    except Exception:
        db.rollback()
        raise
    kwargs = dict(
        db=db,
        job_id=job_id,
        lease_owner_id=lease_owner_id,
        lease_generation=generation,
        settings=settings,
        now=now,
    )
    if heartbeat_session_factory is None:
        return processor(**kwargs)
    heartbeat = heartbeat_controller_factory(
        session_factory=heartbeat_session_factory,
        job_id=job_id,
        lease_owner_id=lease_owner_id,
        lease_generation=generation,
        lease_ttl=lease_ttl,
        heartbeat_interval=timedelta(seconds=settings.worker_lease_heartbeat_interval_seconds),
        stage=LEASE_HEARTBEAT_STAGE_SOURCE_PROVIDER,
        lease_renewer=renew_audio_preparation_lease,
    )
    with record_job_stages(heartbeat_session_factory, job, generation=generation) as recorder:
        record_queue_wait(recorder, kind="audio_preparation", created_at=created_at, claimed_at=now)
        with lease_heartbeat_stage(heartbeat):
            return processor(**kwargs)


def claim_next_studio_work(db: Session, *, work_order=("audio", "transcription", "maintenance"), should_stop=lambda: False, **kwargs):
    from .worker_recovery import recover_expired_worker_jobs

    if should_stop():
        return None
    try:
        recover_expired_worker_jobs(db, now=utcnow())
        db.commit()
    except Exception:
        db.rollback()
        raise
    from .job_processing_runner import claim_next_and_orchestrate_processing_job
    from .transcript_maintenance_worker import (
        claim_next_and_process_transcript_maintenance,
    )

    runners = {
        "audio": claim_next_and_process_audio_preparation,
        "transcription": claim_next_and_orchestrate_processing_job,
        "maintenance": claim_next_and_process_transcript_maintenance,
    }
    if len(work_order) != len(runners) or set(work_order) != set(runners):
        raise ValueError("worker_work_order_invalid")
    for kind in work_order:
        if should_stop():
            return None
        from .worker_progress import worker_phase
        with worker_phase(kind, 120):
            result = runners[kind](db, **kwargs)
        if result is not None:
            return result
    return None
