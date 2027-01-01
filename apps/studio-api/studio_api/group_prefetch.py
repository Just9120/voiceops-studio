"""One read-only lookahead within a leased group. Never submit, publish or account here."""
from contextlib import ExitStack, contextmanager, nullcontext
from contextvars import ContextVar
from dataclasses import dataclass
from functools import wraps

from .integration_ports import get_cloud_files_provider
from .job_claim_lease import parallel_source_identity, source_has_provider_or_output_history
from .job_source_availability import verify_processing_job_sources
from .job_source_materialization import (
    SourceMaterializationError, _availability_reason, _compare_snapshot, _load_selected_snapshot,
    materialize_processing_job_source, processing_source_control,
)
from .long_media_preflight import confirmed_source_duration
from .media_preparation import MediaPreparationError, MediaPreparationReason, prepare_elevenlabs_media_parts
from .models import Source, TranscriptionJob, TranscriptionJobSource
from .preparation_control import PreparationInterrupted, preparation_control
from .source_storage import get_source_storage, safe_filename
from .stage_timings import record_job_stages, stage_interval, stage_source
from .transcript_timeline import select_transcript_clock
from .worker_pipeline import current_pipeline
from sqlalchemy import select


@dataclass
class _Prepared:
    stack: ExitStack
    snapshot: object
    source: object
    batch: object
    options: dict
    media_stack: ExitStack | None = None

    def discard_media(self):
        if self.media_stack is not None:
            self.media_stack.close()
            self.media_stack = None
        self.batch = None

    def close(self):
        try:
            self.discard_media()
        finally:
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
    args = dict(args)
    previous_id = args.pop("previous_job_source_id")
    pipeline = current_pipeline()
    with factory() as db, ExitStack() as stack, ExitStack() as media_stack:
        job = db.get(TranscriptionJob, args["job_id"])
        if (not job or job.provider != "elevenlabs"
                or (job.attempt_count != 1 and not job.long_duration_cost_confirmed)):
            return None
        rel_id = args["job_source_id"]
        if db.scalar(select(source_has_provider_or_output_history(rel_id))):
            return None
        snapshot = _snapshot(db, args)
        previous = db.get(TranscriptionJobSource, previous_id)
        if previous is None or previous.job_id != job.id or previous.source_id == snapshot.source_id:
            return None
        source_identity = parallel_source_identity(db, db.get(Source, snapshot.source_id), job.owner_user_id)
        previous_identity = parallel_source_identity(db, previous.source, job.owner_user_id)
        if source_identity is None or previous_identity is None or source_identity == previous_identity:
            return None
        settings = args["settings"]
        with record_job_stages(factory, job, generation=args["lease_generation"],
                               attempt=job.attempt_count), stage_source(rel_id):
            db.rollback()
            maximum_size = pipeline.source_budget(settings.source_max_upload_bytes)
            if not snapshot.size_bytes or not 0 < snapshot.size_bytes <= maximum_size:
                return None
            source = stack.enter_context(materialize_processing_job_source(db, **args))
            _compare_snapshot(snapshot, _snapshot(db, args))
            job = db.get(TranscriptionJob, args["job_id"])
            clock = select_transcript_clock(job, source)
            confirmed_duration = confirmed_source_duration(job, rel_id, clock_selection=clock)
            if job.attempt_count != 1 and confirmed_duration is None:
                return None
            options = dict(original_filename=safe_filename(source.original_filename),
                mime_type=source.mime_type, byte_count=source.byte_count,
                max_output_bytes=settings.source_max_upload_bytes, prefer_whole_recording=True,
                media_clip_start_seconds=clock.prepared_start, media_clip_end_seconds=clock.prepared_end,
                duration_warning_seconds=settings.media_duration_warning_seconds,
                max_duration_seconds=settings.media_max_duration_seconds, long_duration_confirmed=confirmed_duration is not None)
            if confirmed_duration is not None:
                options["confirmed_source_duration_seconds"] = confirmed_duration
            if getattr(source, "local_path", None) is not None:
                options["source_path"] = source.local_path
            if source.source_type == "local_upload" and source.source_created_at is None:
                options["probe_source_creation_time"] = True
            control = processing_source_control(db, job_id=args["job_id"], job_source_id=rel_id,
                lease_owner_id=args["lease_owner_id"], lease_generation=args["lease_generation"],
                clock=args["clock"], settings=settings, expected=snapshot)
            db.rollback()
            def check():
                if pipeline.stop_event.is_set() or pipeline.tripped.is_set() or pipeline.primary_done.is_set():
                    raise PreparationInterrupted("lookahead_stopped")
                control()

            try:
                with preparation_control(check):
                    batch = media_stack.enter_context(prepare_elevenlabs_media_parts(
                        stream=source.stream, allow_split=False, **options,
                    ))
            except MediaPreparationError as exc:
                if exc.reason in {MediaPreparationReason.media_split_failed,
                                  MediaPreparationReason.media_duration_confirmation_required,
                                  MediaPreparationReason.media_duration_too_long}:
                    return None
                raise
            if len(batch.parts) != 1:
                return None
            return _Prepared(stack.pop_all(), snapshot, source, batch, options, media_stack.pop_all())


def revalidate_lookahead_source(db, args, snapshot):
    _compare_snapshot(snapshot, _snapshot(db, args))
    cloud = get_cloud_files_provider()
    fetch_metadata = args.get("drive_metadata_fetcher") or cloud.metadata
    if (snapshot.source_type == "google_drive" and snapshot.drive_sha256_checksum
            and not snapshot.drive_revision_id and not snapshot.drive_md5_checksum):
        def verify_sha_only(token, file_id, **kwargs):
            metadata = fetch_metadata(token, file_id, **kwargs)
            if file_id == snapshot.drive_file_id and getattr(metadata, "sha256_checksum", None) != snapshot.drive_sha256_checksum:
                raise SourceMaterializationError(_availability_reason(["source_state_changed"]))
            return metadata
        drive_metadata_fetcher = verify_sha_only
    else:
        drive_metadata_fetcher = fetch_metadata
    availability = verify_processing_job_sources(
        db, job_id=args["job_id"], lease_owner_id=args["lease_owner_id"],
        lease_generation=args["lease_generation"], now=args["clock"](), settings=args["settings"],
        storage_factory=args.get("storage_factory", get_source_storage),
        drive_token_resolver=args.get("drive_token_resolver") or cloud.access_token,
        drive_metadata_fetcher=drive_metadata_fetcher,
        now_provider=args["clock"],
    )
    if not availability.ready:
        raise SourceMaterializationError(_availability_reason(availability.blocking_reasons))
    _compare_snapshot(snapshot, _snapshot(db, args))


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
        args = dict(kwargs, job_source_id=group.order[index + 1], previous_job_source_id=rel_id)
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
                    revalidate_lookahead_source(db, kwargs, item.snapshot)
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
    if item is not None and stream is item.source.stream:
        if item.batch is not None and preparer is prepare_elevenlabs_media_parts and options == item.options:
            with stage_interval("media_transform", status="reused"):
                return nullcontext(item.batch)
        item.discard_media()
        stream.seek(0)
    return preparer(stream=stream, **options)
