"""The speculative lane only owns temporary bytes, never submission or output."""
from contextlib import ExitStack, contextmanager, nullcontext
from io import BytesIO
from pathlib import Path
import sys
from threading import Event
from types import SimpleNamespace as NS

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "apps/studio-api"))


@pytest.mark.parametrize("case", ["reuse", "changed", "access_lost", "abort", "cancel", "settings", "error", "low_memory"])
def test_one_slot_revalidates_and_releases_on_every_exit(monkeypatch, case):
    from studio_api import group_prefetch as group
    from studio_api.job_source_materialization import SourceMaterializationError
    from studio_api.worker_pipeline import WorkerPipeline, bind_worker_pipeline

    stop = Event()
    pipeline = WorkerPipeline(session_factory=None, stop_event=stop, resource_guard=lambda: case != "low_memory",
                              source_budget_guard=lambda maximum: maximum)
    started, closed = Event(), Event()
    render_closed = Event()
    reads, prepared = [], []
    db = NS(rollback=lambda: None)

    @contextmanager
    def read(db, **args):
        reads.append(args["job_source_id"])
        yield NS(stream=BytesIO())

    def prepare(factory, args):
        started.set()
        if case == "error":
            raise OSError("scratch unavailable")
        assert args["job_source_id"] == "b"
        stream = BytesIO(b"media")
        stack = ExitStack()
        stack.callback(closed.set)
        stack.callback(stream.close)
        media_stack = ExitStack()
        media_stack.callback(render_closed.set)
        source = NS(identity=NS(job_source_id="b"), stream=stream)
        return group._Prepared(stack, "initial", source, "prepared", {"offset": 0}, media_stack)

    def render(**kwargs):
        if case == "settings":
            assert render_closed.is_set() and not kwargs["stream"].closed
        prepared.append(kwargs["offset"])
        return group.nullcontext("foreground")

    def confirm(db, args, snapshot):
        group._compare_snapshot(snapshot, "changed" if case in {"changed", "access_lost"} else "initial")

    monkeypatch.setattr(group, "materialize_processing_job_source", read)
    monkeypatch.setattr(group, "prepare_elevenlabs_media_parts", render)
    monkeypatch.setattr(group, "_prepare", prepare)
    monkeypatch.setattr(group, "revalidate_lookahead_source", confirm)

    @group.group_scope
    def run(db, **kwargs):
        group.register_group([NS(id="a"), NS(id="b")])
        with group.group_source(read, db, job_source_id="a", clock=lambda: 1):
            if case == "cancel":
                stop.set()
            assert group.start_group_prefetch()
            assert group.start_group_prefetch()
            if case not in {"low_memory", "cancel"}:
                assert started.wait(5)
                assert pipeline.try_start(lambda: None) is None
            if case == "abort":
                return
        with group.group_source(read, db, job_source_id="b", clock=lambda: 2) as source:
            with group.group_media(render, stream=source.stream, offset=int(case == "settings")) as batch:
                assert batch == ("prepared" if case == "reuse" else "foreground")

    with bind_worker_pipeline(pipeline):
        if case in {"changed", "access_lost"}:
            with pytest.raises(SourceMaterializationError):
                run(db, heartbeat_session_factory=object())
        else:
            run(db, heartbeat_session_factory=object())
        assert pipeline.drain() is None
    assert closed.is_set() == (case in {"changed", "access_lost", "abort", "reuse", "settings"})
    assert reads == (["a", "b"] if case in {"low_memory", "cancel", "error"} else ["a"])
    assert pipeline.tripped.is_set() == (case in {"error", "low_memory", "changed", "access_lost"})
    if case == "settings":
        assert prepared == [1]


def test_four_source_group_reuses_each_source_only_in_order(monkeypatch):
    from studio_api import group_prefetch as group
    from studio_api.worker_pipeline import WorkerPipeline, bind_worker_pipeline

    fetched, prepared, closed, seen = [], [], [], []
    pipeline = WorkerPipeline(session_factory=None, stop_event=Event(), resource_guard=lambda: True,
                              source_budget_guard=lambda maximum: maximum)
    db = NS(rollback=lambda: None)

    @contextmanager
    def read(db, **args):
        rel = args["job_source_id"]
        fetched.append(rel)
        with BytesIO(rel.encode()) as stream:
            yield NS(stream=stream)

    def render(*, stream, **options):
        return nullcontext(stream.read().decode())

    def prefetch(factory, args):
        rel = args["job_source_id"]
        prepared.append((args["previous_job_source_id"], rel))
        stream = BytesIO(rel.encode())
        stack = ExitStack()
        stack.callback(stream.close)
        stack.callback(closed.append, rel)
        return group._Prepared(stack, rel, NS(identity=NS(job_source_id=rel), stream=stream), rel, {})

    monkeypatch.setattr(group, "materialize_processing_job_source", read)
    monkeypatch.setattr(group, "prepare_elevenlabs_media_parts", render)
    monkeypatch.setattr(group, "_prepare", prefetch)
    monkeypatch.setattr(group, "revalidate_lookahead_source", lambda db, args, snap: group._compare_snapshot(snap, args["job_source_id"]))

    @group.group_scope
    def run(db, **kwargs):
        order = ["drive", "disk", "prepared", "device"]
        group.register_group([NS(id=rel) for rel in order])
        for rel in order:
            with group.group_source(read, db, job_source_id=rel, clock=lambda: 1) as source:
                with group.group_media(render, stream=source.stream) as batch:
                    seen.append(batch)
                    assert group.start_group_prefetch()

    with bind_worker_pipeline(pipeline):
        run(db, heartbeat_session_factory=object())
        assert pipeline.drain() is None
    assert fetched == ["drive"]
    assert prepared == [("drive", "disk"), ("disk", "prepared"), ("prepared", "device")]
    assert closed == ["disk", "prepared", "device"]
    assert seen == ["drive", "disk", "prepared", "device"]


@pytest.mark.parametrize("budget,history,staged", [(160, False, True), (64, False, False), (160, True, False)])
def test_group_prepares_confirmed_long_clip_only_with_budget_and_no_provider_history(monkeypatch, budget, history, staged):
    from studio_api import group_prefetch as group
    from studio_api.worker_pipeline import WorkerPipeline, bind_worker_pipeline

    mib = 1024 * 1024
    pipeline = WorkerPipeline(session_factory=None, stop_event=Event(), resource_guard=lambda: True,
                              source_budget_guard=lambda maximum: budget * mib)
    job = NS(id="job", provider="elevenlabs", attempt_count=2, long_duration_cost_confirmed=True,
             owner_user_id="owner", media_timeline_version=None,
             media_clip_start_seconds=100, media_clip_end_seconds=18_100)
    previous = NS(job_id="job", source_id="disk-a", source=NS(key="disk-a"))
    snapshot = NS(source_id="drive-b", size_bytes=80 * mib)
    settings = NS(source_max_upload_bytes=512 * mib, media_duration_warning_seconds=14_400,
                  media_max_duration_seconds=43_200)
    rows = {group.TranscriptionJob: job, group.TranscriptionJobSource: previous, group.Source: NS(key="drive-b")}
    db = NS(get=lambda model, key: rows[model], scalar=lambda statement: history, rollback=lambda: None)
    rendered, fetched = [], []

    @contextmanager
    def download(db, **kwargs):
        fetched.append(kwargs["job_source_id"])
        with BytesIO(b"synthetic") as stream:
            yield NS(stream=stream, original_filename="long.mp3", mime_type="audio/mpeg", byte_count=80 * mib,
                     source_type="google_drive", source_created_at=None)

    def prepare(**options):
        rendered.append(options)
        return nullcontext(NS(parts=(object(),)))

    monkeypatch.setattr(group, "parallel_source_identity", lambda db, source, owner: source.key)
    monkeypatch.setattr(group, "_snapshot", lambda db, args: snapshot)
    monkeypatch.setattr(group, "record_job_stages", lambda *args, **kwargs: nullcontext())
    monkeypatch.setattr(group, "materialize_processing_job_source", download)
    monkeypatch.setattr(group, "processing_source_control", lambda *args, **kwargs: lambda: None)
    monkeypatch.setattr(group, "confirmed_source_duration", lambda job, rel, *, clock_selection: 28_800)
    monkeypatch.setattr(group, "prepare_elevenlabs_media_parts", prepare)

    with bind_worker_pipeline(pipeline):
        result = group._prepare(lambda: nullcontext(db), dict(
            job_id="job", job_source_id="b", previous_job_source_id="a", lease_owner_id="owner",
            lease_generation=2, clock=lambda: 0, settings=settings,
        ))
    if not staged:
        assert result is None and not fetched and not rendered
        return

    try:
        assert fetched == ["b"] and len(rendered) == 1
        assert result.options["max_output_bytes"] == 512 * mib
        assert result.options["max_duration_seconds"] == 43_200
        assert result.options["media_clip_start_seconds"] == 100
        assert result.options["media_clip_end_seconds"] == 18_100
        assert result.options["long_duration_confirmed"] is True
        assert result.options["confirmed_source_duration_seconds"] == 28_800
        assert "probe_source_creation_time" not in result.options
        assert rendered[0]["allow_split"] is False
    finally:
        result.close()


@pytest.mark.parametrize("observed", ["a" * 64, "b" * 64, None])
def test_sha_only_drive_reuse_requires_fresh_matching_digest(monkeypatch, observed):
    from studio_api import group_prefetch as group
    from studio_api.job_source_materialization import SourceMaterializationError

    snapshot = NS(source_type="google_drive", drive_file_id="file", drive_sha256_checksum="a" * 64,
                  drive_revision_id=None, drive_md5_checksum=None)
    monkeypatch.setattr(group, "_snapshot", lambda db, kwargs: snapshot)
    monkeypatch.setattr(group, "get_cloud_files_provider", lambda: NS(access_token=lambda: None))
    seen = []

    def metadata(token, file_id):
        seen.append(file_id)
        return NS(sha256_checksum=observed)

    def verify(db, **kwargs):
        kwargs["drive_metadata_fetcher"]("token", "file")
        return NS(ready=True)

    monkeypatch.setattr(group, "verify_processing_job_sources", verify)
    expectation = nullcontext() if observed == snapshot.drive_sha256_checksum else pytest.raises(SourceMaterializationError)
    with expectation:
        group.revalidate_lookahead_source(object(), dict(
            drive_metadata_fetcher=metadata, job_id="job", lease_owner_id="owner", lease_generation=1,
            clock=lambda: 0, settings=object(),
        ), snapshot)
    assert seen == ["file"]
