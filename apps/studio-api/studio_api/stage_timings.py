"""Durable, bounded job diagnostics independent of progress and billing."""
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import logging
from time import perf_counter
from typing import Callable, Literal

LOGGER = logging.getLogger(__name__)
JobKind = Literal["transcription", "audio_preparation"]
MAX_INTERVALS_PER_CLAIM = 1000


def _utc(value: datetime) -> datetime:
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


def _now() -> datetime:
    return datetime.now(timezone.utc)


@dataclass
class Recorder:
    session_factory: Callable
    job_id: str
    project_id: str
    user_id: str
    generation: int
    attempt: int | None
    clock: Callable = _now
    monotonic_clock: Callable = perf_counter
    remaining: int = MAX_INTERVALS_PER_CLAIM

    def start(self, stage, *, source_id=None, part_index=None, at=None):
        from .diagnostics import JOB_STAGE_EVENT, new_request_id, valid_uuid, write_diagnostic_event

        if self.remaining <= 0:
            return None
        self.remaining -= 1
        payload = {
            "interval_token": new_request_id(),
            "stage": stage, "status": "running", "generation": self.generation,
        }
        if self.attempt:
            payload["attempt"] = self.attempt
        if source_id is not None and valid_uuid(source_id):
            payload["source_id"] = source_id
        if part_index is not None:
            payload["part_index"] = part_index
        try:
            with self.session_factory() as db:
                _limit_db_wait(db)
                result = write_diagnostic_event(
                    owner_user_id=self.user_id, project_id=self.project_id, job_id=self.job_id,
                    event_code=JOB_STAGE_EVENT, component="worker", metadata=payload,
                    now=at or self.clock(), transaction=db,
                )
                db.commit()
            return (result.event_id, payload) if result.persisted else None
        except Exception:
            LOGGER.warning("job_stage_timing_start_failed")
            return None

    def finish(self, entry, *, status, duration_ms, error=None, at=None):
        from sqlalchemy import update
        from .diagnostics import JOB_STAGE_EVENT, sanitize_metadata
        from .models import DiagnosticEvent

        if entry is None:
            return
        row_id, started = entry
        payload = {**started, "status": status}
        if duration_ms is not None:
            payload["duration_ms"] = duration_ms
        if error is not None:
            payload["error_code"] = error
        safe = sanitize_metadata(JOB_STAGE_EVENT, payload)
        if safe is None:
            return
        try:
            with self.session_factory() as db:
                _limit_db_wait(db)
                db.execute(update(DiagnosticEvent).where(
                    DiagnosticEvent.id == row_id,
                    DiagnosticEvent.event_code == JOB_STAGE_EVENT,
                    DiagnosticEvent.owner_user_id == self.user_id,
                ).values(metadata_json=json.dumps(safe, sort_keys=True),
                         last_occurred_at=_utc(at or self.clock())))
                db.commit()
        except Exception:
            LOGGER.warning("job_stage_timing_finish_failed")


def _limit_db_wait(db):
    from sqlalchemy import text

    if db.get_bind().dialect.name == "postgresql":
        db.execute(text("SET LOCAL lock_timeout = '100ms'"))
        db.execute(text("SET LOCAL statement_timeout = '500ms'"))


_RECORDER: ContextVar[Recorder | None] = ContextVar("job_stage_timing", default=None)
_SOURCE: ContextVar[str | None] = ContextVar("job_stage_source", default=None)
_PART: ContextVar[int | None] = ContextVar("job_stage_part", default=None)


@contextmanager
def record_job_stages(session_factory, job, *, generation, attempt=None):
    recorder = (Recorder(session_factory, job.id, job.project_id, job.owner_user_id, generation, attempt)
                if session_factory is not None and job is not None else None)
    token = _RECORDER.set(recorder)
    try:
        yield recorder
    finally:
        _RECORDER.reset(token)


@contextmanager
def stage_source(source_id):
    token = _SOURCE.set(source_id)
    try:
        yield
    finally:
        _SOURCE.reset(token)


@contextmanager
def stage_part(part_index):
    token = _PART.set(part_index)
    try:
        yield
    finally:
        _PART.reset(token)


def _stage_error(exc):
    from .diagnostics import JOB_STAGE_ERRORS

    reason = getattr(exc, "reason", None)
    code = getattr(reason, "value", reason)
    if not isinstance(code, str) or code not in JOB_STAGE_ERRORS:
        code = "stage_failed"
    return ("cancelled" if code in {"cancelled", "cancellation_requested"} else "failed"), code


@contextmanager
def stage_interval(stage, *, status="completed"):
    recorder = _RECORDER.get()
    if recorder is None:
        yield
        return
    entry = recorder.start(stage, source_id=_SOURCE.get(), part_index=_PART.get())
    started = recorder.monotonic_clock()
    try:
        yield
    except Exception as exc:
        status, error = _stage_error(exc)
        _finish_interval(recorder, entry, started, status=status, error=error)
        raise
    else:
        _finish_interval(recorder, entry, started, status=status)


def _finish_interval(recorder, entry, started, *, status, error=None):
    duration = max(0, round((recorder.monotonic_clock() - started) * 1000))
    recorder.finish(entry, status=status, duration_ms=duration, error=error)
    if entry is not None:
        LOGGER.info("studio_job_stage_measured", extra={
            "stage": entry[1]["stage"], "status": status, "duration_ms": duration,
        })


def record_enqueued(db, job, *, at, component="api"):
    """Capture entry to the queue in the same transaction as the state change."""
    from .diagnostics import JOB_QUEUE_EVENT, write_diagnostic_event

    try:
        with db.begin_nested():
            write_diagnostic_event(
                owner_user_id=job.owner_user_id, project_id=job.project_id, job_id=job.id,
                component=component, event_code=JOB_QUEUE_EVENT,
                metadata={"generation": (job.lease_generation or 0) + 1},
                now=at, transaction=db,
            )
    except Exception:
        LOGGER.warning("job_stage_enqueue_write_failed")


def record_queue_wait(recorder, *, kind, created_at, claimed_at):
    if recorder is None:
        return
    queued_at = _latest_enqueue(recorder, kind, claimed_at)
    if queued_at is None and recorder.generation == 1:
        queued_at = created_at
    if queued_at is None or _utc(queued_at) > _utc(claimed_at):
        return
    # Both endpoints are recorded wall times, potentially from different processes.
    entry = recorder.start("queue", at=queued_at)
    duration = round((_utc(claimed_at) - _utc(queued_at)).total_seconds() * 1000)
    recorder.finish(entry, at=claimed_at, status="completed", duration_ms=duration)


def _latest_enqueue(recorder, kind, claimed_at):
    from sqlalchemy import select
    from .diagnostics import JOB_QUEUE_EVENT
    from .models import DiagnosticEvent

    job_column = _diagnostic_job_column(kind)
    now = _utc(claimed_at)
    try:
        with recorder.session_factory() as db:
            _limit_db_wait(db)
            row = db.scalar(select(DiagnosticEvent).where(
                DiagnosticEvent.event_code == JOB_QUEUE_EVENT,
                DiagnosticEvent.owner_user_id == recorder.user_id,
                job_column == recorder.job_id,
                DiagnosticEvent.first_occurred_at <= now,
                DiagnosticEvent.expires_at > now,
            ).order_by(DiagnosticEvent.first_occurred_at.desc(), DiagnosticEvent.id.desc()).limit(1))
            if row:
                payload = json.loads(row.metadata_json)
                if isinstance(payload, dict) and payload.get("generation") == recorder.generation:
                    return row.first_occurred_at
    except Exception:
        LOGGER.warning("job_stage_enqueue_lookup_failed")
    return None


def _diagnostic_job_column(kind):
    from .models import DiagnosticEvent

    return DiagnosticEvent.audio_preparation_job_id if kind == "audio_preparation" else DiagnosticEvent.job_id


def load_job_stages(db, *, job_id, owner_id, kind: JobKind, limit, now):
    from sqlalchemy import select
    from .diagnostics import JOB_STAGE_EVENT, sanitize_metadata
    from .models import AudioPreparationJob, DiagnosticEvent, TranscriptionJob

    model = AudioPreparationJob if kind == "audio_preparation" else TranscriptionJob
    job = db.get(model, job_id)
    if job is None or job.owner_user_id != owner_id:
        return None
    job_column = _diagnostic_job_column(kind)
    now = _utc(now)
    rows = list(db.scalars(select(DiagnosticEvent).where(
        DiagnosticEvent.event_code == JOB_STAGE_EVENT,
        DiagnosticEvent.owner_user_id == owner_id,
        job_column == job_id,
        DiagnosticEvent.expires_at > now,
    ).order_by(DiagnosticEvent.first_occurred_at.desc(), DiagnosticEvent.id.desc()).limit(limit + 1)))
    intervals = []
    for row in reversed(rows[:limit]):
        try:
            payload = json.loads(row.metadata_json)
            metadata = sanitize_metadata(JOB_STAGE_EVENT, payload) if isinstance(payload, dict) else None
        except (TypeError, ValueError):
            continue
        if metadata is None:
            continue
        status = metadata["status"]
        if status == "running" and (
            metadata["generation"] != job.lease_generation or not job.lease_owner_id
            or not job.lease_expires_at or _utc(job.lease_expires_at) <= now
        ):
            status = "interrupted"
        intervals.append({
            "id": row.id,
            "stage": metadata["stage"],
            "status": status,
            "started_at": _utc(row.first_occurred_at).isoformat(),
            "finished_at": (_utc(row.last_occurred_at).isoformat()
                            if status not in {"running", "interrupted"} else None),
            "duration_ms": metadata.get("duration_ms"),
            "generation": metadata["generation"],
            "source_id": metadata.get("source_id"),
            "part_index": metadata.get("part_index"),
            "attempt": metadata.get("attempt"),
            "error_code": metadata.get("error_code"),
        })
    return {"job_id": job_id, "kind": kind, "stages": intervals, "truncated": len(rows) > limit}
