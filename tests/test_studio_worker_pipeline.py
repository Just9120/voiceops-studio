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


@pytest.mark.parametrize("reason", ["resource_loss", "multipart"])
def test_independent_duration_defers_unsafe_work(reason):
    pipeline = make_pipeline()
    probe_reached = Event()
    prepared = Event()

    def action():
        assert lane.is_independent_worker()
        lane.auxiliary_media_duration(8 * 3600)
        probe_reached.set()
        if reason == "multipart":
            lane.defer_independent_media_split()
        else:
            pipeline.resource_guard = lambda: False
            lane.auxiliary_media_duration(90)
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


def test_pair_budget_charges_host_scratch_memory_and_pool(tmp_path, monkeypatch, caplog):
    import logging
    from types import SimpleNamespace
    caplog.set_level(logging.INFO)
    mib = 1024 ** 2
    (tmp_path / "pressure").mkdir()
    files = {"memory.max": str(4096*mib), "memory.current": str(1024*mib),
             "meminfo": "MemAvailable: 6000000 kB", "cpu.max": "200000 100000",
             "pids.max": "256", "pids.current": "6"}
    files.update({"pressure/" + key: "some avg10=0.0" for key in ("cpu", "io", "memory")})
    for name, value in files.items():
        (tmp_path / name).write_text(value)
    disk = SimpleNamespace(free=3072*mib)
    monkeypatch.setattr(lane.shutil, "disk_usage", lambda path: disk)
    pool = SimpleNamespace(size=lambda: 5, checkedout=lambda: 2)
    def budget():
        return lane.parallel_source_budget(512*mib, cgroup=tmp_path, proc=tmp_path, pool=pool)
    assert budget() == 512*mib
    for key, value in (("cpu.max", "100000 100000"), ("pids.current", "210"),
                       ("memory.current", str(2048*mib)), ("meminfo", "MemAvailable: 512000 kB"),
                       ("pressure/cpu", "some avg10=50"), ("pressure/io", "some avg10=12"),
                       ("pressure/memory", "some avg10=1"), ("pressure/cpu", "some avg10=nan")):
        (tmp_path / key).write_text(value)
        assert budget() == 0
        (tmp_path / key).write_text(files[key])
    assert "reason=host_pressure" in caplog.text
    disk.free = 1408*mib
    assert budget() == 128*mib
    pool.checkedout = lambda: 3
    assert not budget()
    pool.checkedout = lambda: 1
    assert budget() == 128*mib
    (tmp_path / "memory.current").unlink()
    assert budget() == 0
