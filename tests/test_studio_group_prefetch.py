"""The speculative lane only owns temporary bytes, never submission or output."""
from contextlib import ExitStack, contextmanager
from io import BytesIO
from pathlib import Path
import sys
from threading import Event
from types import SimpleNamespace as NS

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "apps/studio-api"))


@pytest.mark.parametrize("case", ["reuse", "changed", "abort", "cancel", "settings", "error", "low_memory"])
def test_one_slot_revalidates_and_releases_on_every_exit(monkeypatch, case):
    from studio_api import group_prefetch as group
    from studio_api.job_source_materialization import SourceMaterializationError
    from studio_api.worker_pipeline import WorkerPipeline, bind_worker_pipeline

    stop = Event()
    pipeline = WorkerPipeline(session_factory=None, stop_event=stop, resource_guard=lambda: case != "low_memory")
    started, closed = Event(), Event()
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
        source = NS(identity=NS(job_source_id="b"), stream=stream)
        return group._Prepared(stack, "initial", source, "prepared", {"offset": 0})

    def render(**kwargs):
        prepared.append(kwargs["offset"])
        return group.nullcontext("foreground")

    monkeypatch.setattr(group, "materialize_processing_job_source", read)
    monkeypatch.setattr(group, "_prepare", prepare)
    monkeypatch.setattr(group, "_snapshot", lambda *a: "changed" if case == "changed" else "initial")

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
        if case == "changed":
            with pytest.raises(SourceMaterializationError):
                run(db, heartbeat_session_factory=object())
        else:
            run(db, heartbeat_session_factory=object())
        assert pipeline.drain() is None
    assert closed.is_set() == (case in {"changed", "abort", "reuse", "settings"})
    assert reads == (["a", "b"] if case in {"low_memory", "cancel", "error"} else ["a"])
    assert pipeline.tripped.is_set() == (case in {"error", "low_memory", "changed"})
    if case == "settings":
        assert prepared == [1]
