import sys
from pathlib import Path
from threading import Event, Thread

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "apps/studio-api"))
from studio_api import worker_pipeline as lane


def make_pipeline(guard=lambda: True):
    return lane.WorkerPipeline(session_factory=None, stop_event=Event(), resource_guard=guard)


def test_one_lookahead_slot_keeps_finished_resource_until_release():
    pipeline = make_pipeline()
    running = Event()
    unblock = Event()

    def action():
        assert lane.current_pipeline() is pipeline
        running.set()
        assert unblock.wait(3)
        return "held"

    future = pipeline.try_start(action)
    assert running.wait(3)
    assert pipeline.try_start(lambda: pytest.fail("second slot")) is None
    unblock.set()
    assert future.result(timeout=3) == "held"
    assert pipeline.try_start(lambda: pytest.fail("first slot still owned")) is None
    assert pipeline.consume(future) == "held"
    pipeline.stop_event.set()
    assert pipeline.try_start(lambda: pytest.fail("new work after stop")) is None


def test_independent_duration_defers_a_large_source_until_primary_is_done():
    pipeline = make_pipeline()
    probe_reached = Event()
    prepared = Event()

    def action():
        assert lane.is_independent_worker()
        probe_reached.set()
        lane.auxiliary_media_duration(lane.parallel_source_duration_limit() + 1)
        prepared.set()
        return "finished"

    pipeline.set_independent(action)
    future = pipeline.start_independent()
    assert probe_reached.wait(3)
    assert not prepared.is_set()
    assert pipeline.start_independent() is None
    assert pipeline.drain() == "finished"
    assert future.done() and prepared.is_set()


def test_provider_gate_prevents_reservation_until_other_dispatch_finishes():
    pipeline = make_pipeline()
    waiting = Event()
    effects = []
    class Database:
        def rollback(self):
            waiting.set()

    def auxiliary():
        with lane.bind_worker_pipeline(pipeline), lane.provider_dispatch(Database(), "elevenlabs"):
            effects.append("aux reserve")
    with lane.bind_worker_pipeline(pipeline), lane.provider_dispatch(Database(), "elevenlabs"):
        waiting.clear()
        thread = Thread(target=auxiliary)
        thread.start()
        assert waiting.wait(3)
        assert effects == []
        effects.append("main reserve")
        effects.append("main commit")
    thread.join(timeout=3)
    assert effects == ["main reserve", "main commit", "aux reserve"]


def test_unknown_resources_and_failed_pipeline_are_sequential(tmp_path):
    values = {"cpu.max": "200000 100000", "memory.max": "4294967296",
              "memory.current": "1073741824", "pids.max": "256", "pids.current": "16"}
    for name, value in values.items():
        (tmp_path / name).write_text(value, encoding="ascii")
    assert lane.parallel_resource_guard(cgroup=tmp_path, scratch=tmp_path)
    (tmp_path / "memory.max").write_text("max", encoding="ascii")
    assert not lane.parallel_resource_guard(cgroup=tmp_path, scratch=tmp_path)
    pipeline = make_pipeline(lambda: lane.parallel_resource_guard(cgroup=tmp_path, scratch=tmp_path))
    assert pipeline.try_start(lambda: pytest.fail("unknown resource budget")) is None
    (tmp_path / "memory.max").write_text(values["memory.max"], encoding="ascii")
    assert pipeline.tripped.is_set()
    assert pipeline.try_start(lambda: pytest.fail("latched failure")) is None


@pytest.mark.parametrize("failure", ["progress", "db"])
def test_runtime_readiness_loss_latches_future_iterations(monkeypatch, failure):
    import logging
    monkeypatch.setenv("STUDIO_DATABASE_URL", "sqlite+pysqlite:///:memory:")
    from studio_api.runtime_observability import WorkerRuntimeHeartbeat

    pipeline = make_pipeline()
    calls = []
    def unready():
        pipeline.trip()
        beat.stop_event.set()
    def database():
        calls.append(True)
        raise RuntimeError("synthetic database unavailable")
    beat = WorkerRuntimeHeartbeat(
        session_factory=database, identity=None, instance_id="synthetic", interval_seconds=0,
        logger=logging.getLogger(__name__), progress_check=lambda: failure == "db", on_unready=unready,
    )
    beat._run()
    assert bool(calls) == (failure == "db")
    assert not beat.is_ready()
    assert pipeline.tripped.is_set()
    assert pipeline.try_start(lambda: pytest.fail("new work after heartbeat loss")) is None


def test_job_lease_loss_latches_the_same_pipeline(monkeypatch):
    from datetime import timedelta
    monkeypatch.setenv("STUDIO_DATABASE_URL", "sqlite+pysqlite:///:memory:")
    from studio_api.job_lease_heartbeat import LeaseHeartbeat, LeaseHeartbeatFailureReason

    pipeline = make_pipeline()
    def unavailable():
        raise RuntimeError("temporary lease database loss")
    with lane.bind_worker_pipeline(pipeline):
        heartbeat = LeaseHeartbeat(
            session_factory=unavailable, job_id="synthetic", lease_owner_id="worker",
            lease_generation=1, lease_ttl=timedelta(minutes=5),
            heartbeat_interval=timedelta(seconds=5), stage="source_provider",
        )
    # Renewal runs in its own context and still disables new lookahead tasks.
    heartbeat._renew_once()
    assert heartbeat.failure_reason == LeaseHeartbeatFailureReason.lease_heartbeat_commit_failed.value
    assert pipeline.tripped.is_set()


def test_starting_optional_lookahead_failure_does_not_abort_provider(monkeypatch):
    monkeypatch.setenv("STUDIO_DATABASE_URL", "sqlite+pysqlite:///:memory:")
    from studio_api import group_prefetch
    from studio_api.job_elevenlabs_transcription import _start_provider_lookahead

    pipeline = make_pipeline()
    def fail():
        raise RuntimeError("lookahead preflight failed")
    monkeypatch.setattr(group_prefetch, "start_group_prefetch", fail)
    with lane.bind_worker_pipeline(pipeline):
        _start_provider_lookahead()
    assert pipeline.tripped.is_set()
