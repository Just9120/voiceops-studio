"""One read-only lookahead within a leased group. Never submit, publish or account here."""
from contextlib import ExitStack, contextmanager, nullcontext
from contextvars import ContextVar
from dataclasses import dataclass
from functools import wraps

from .job_source_materialization import (
    _compare_snapshot, _load_selected_snapshot, materialize_processing_job_source,
    processing_source_control,
)
from .media_preparation import prepare_elevenlabs_media_parts
from .models import TranscriptionJob, TranscriptionJobOutput, TranscriptionOutputReconciliation
from .preparation_control import preparation_control
from .source_storage import safe_filename
from .stage_timings import record_job_stages, stage_interval, stage_source
from .transcription_options import job_diarization_enabled
from sqlalchemy import select


@dataclass
class _Prepared:
    stack: ExitStack
    snapshot: object
    source: object
    batch: object
    options: dict

    def close(self):
        self.stack.close()


@dataclass
class _Group:
    pipeline: object
    session_factory: object
    order: tuple = ()
    pending: object = None
    current: _Prepared | None = None
    launch: object = None

    def discard(self):
        if self.pending is not None:
            future, self.pending = self.pending, None
            self.pipeline.discard(future, lambda item: item.close() if item else None)


_group = ContextVar("studio_group_prefetch", default=None)


def group_scope(fn):
    @wraps(fn)
    def wrapped(db, **kwargs):
        from .worker_pipeline import current_pipeline
        pipeline = current_pipeline()
        factory = kwargs.get("heartbeat_session_factory")
        group = _Group(pipeline, factory) if pipeline is not None and factory is not None else None
        token = _group.set(group)
        try:
            return fn(db, **kwargs)
        finally:
            _group.reset(token)
            if group is not None:
                group.discard()
    return wrapped


def register_group(required):
    group = _group.get()
    if group is not None and len(required) > 1:
        group.order = tuple(rel.id for rel in required)


def start_group_prefetch():
    group = _group.get()
    if not group or not group.order:
        return False
    if group.launch is not None and group.pending is None:
        launch, group.launch = group.launch, None
        group.pending = group.pipeline.try_start(launch)
    return True


def _snapshot(db, args):
    return _load_selected_snapshot(db, args["job_id"], args["job_source_id"],
        args["lease_owner_id"], args["lease_generation"], args["clock"](), args["settings"])


def _prepare(factory, args):
    from .worker_pipeline import parallel_source_duration_limit, parallel_source_size_limit
    with factory() as db, ExitStack() as stack:
        job = db.get(TranscriptionJob, args["job_id"])
        if (not job or job.provider != "elevenlabs" or job.attempt_count != 1
                or job.media_clip_start_seconds is not None or job.media_clip_end_seconds is not None):
            return None
        rel_id = args["job_source_id"]
        if any(db.scalar(select(model.id).where(model.job_source_id == rel_id).limit(1))
               for model in (TranscriptionJobOutput, TranscriptionOutputReconciliation)):
            return None
        snapshot = _snapshot(db, args)
        if (snapshot.source_type != "local_upload" or not snapshot.size_bytes
                or snapshot.size_bytes > parallel_source_size_limit()
                or snapshot.prepared_audio_context_json is not None):
            return None
        prefer_whole = job_diarization_enabled(job.options_json)
        settings = args["settings"]
        with record_job_stages(factory, job, generation=args["lease_generation"],
                               attempt=job.attempt_count), stage_source(rel_id):
            db.rollback()
            source = stack.enter_context(materialize_processing_job_source(db, **args))
            options = dict(original_filename=safe_filename(source.original_filename),
                mime_type=source.mime_type, byte_count=source.byte_count,
                max_output_bytes=settings.source_max_upload_bytes, prefer_whole_recording=prefer_whole,
                media_clip_start_seconds=None, media_clip_end_seconds=None,
                duration_warning_seconds=settings.media_duration_warning_seconds,
                max_duration_seconds=settings.media_max_duration_seconds, long_duration_confirmed=False)
            if source.source_created_at is None:
                options["probe_source_creation_time"] = True
            control = processing_source_control(db, job_id=args["job_id"], job_source_id=rel_id,
                lease_owner_id=args["lease_owner_id"], lease_generation=args["lease_generation"],
                clock=args["clock"], settings=settings, expected=snapshot)
            db.rollback()
            bounded = dict(options, max_duration_seconds=min(options["max_duration_seconds"],
                parallel_source_duration_limit()), max_output_bytes=min(options["max_output_bytes"],
                parallel_source_size_limit()))
            with preparation_control(control):
                batch = stack.enter_context(prepare_elevenlabs_media_parts(stream=source.stream, **bounded))
            if len(batch.parts) != 1:
                return None
            return _Prepared(stack.pop_all(), snapshot, source, batch, options)


@contextmanager
def group_source(materializer, db, **kwargs):
    group = _group.get()
    rel_id = kwargs["job_source_id"]
    if not group or rel_id not in group.order or materializer is not materialize_processing_job_source:
        with materializer(db, **kwargs) as source:
            yield source
        return

    index = group.order.index(rel_id)
    group.launch = None
    if index + 1 < len(group.order):
        args = dict(kwargs, job_source_id=group.order[index + 1])
        def launch():
            try:
                args["now"] = args["clock"]()
                return _prepare(group.session_factory, args)
            except Exception:
                # No external side effect. Retry only through normal foreground validation.
                group.pipeline.trip()
                return None
        group.launch = launch

    item = None
    if group.pending is not None:
        future, group.pending = group.pending, None
        db.rollback()
        item = group.pipeline.consume(future)
    if item is not None:
        try:
            if item.source.identity.job_source_id == rel_id:
                try:
                    _compare_snapshot(item.snapshot, _snapshot(db, kwargs))
                except Exception:
                    group.pipeline.trip()
                    raise
                db.rollback()
                group.current = item
                with stage_interval("source_fetch", status="reused"):
                    item.source.stream.seek(0)
                yield item.source
                return
        finally:
            group.current = None
            item.close()
    with materializer(db, **kwargs) as source:
        yield source


def group_media(preparer, *, stream, **options):
    group = _group.get()
    item = group.current if group else None
    if item is not None and stream is item.source.stream and options == item.options:
        with stage_interval("media_transform", status="reused"):
            return nullcontext(item.batch)
    return preparer(stream=stream, **options)
