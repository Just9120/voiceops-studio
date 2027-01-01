"""One bounded lookahead task alongside the foreground Worker."""
from concurrent.futures import Future, TimeoutError as FutureTimeout
from contextlib import contextmanager, nullcontext
from contextvars import ContextVar
from pathlib import Path
import logging
import shutil
from tempfile import gettempdir
from threading import Event, Lock, Thread

from .worker_progress import WorkerProgress, bind_worker_progress, touch_worker_progress, worker_phase

_MIB = 1024 * 1024
_PIPELINE = ContextVar("studio_worker_pipeline", default=None)
_INDEPENDENT = ContextVar("studio_worker_independent", default=False)


def _pressure(proc, resource):
    line = (proc / "pressure" / resource).read_text(encoding="ascii").splitlines()[0].split()
    if line[0] != "some":
        raise ValueError
    value = float(dict(field.split("=") for field in line[1:])["avg10"])
    if not 0 <= value <= 100:
        raise ValueError
    return value


def parallel_source_budget(maximum, *, cgroup=Path("/sys/fs/cgroup"), proc=Path("/proc"),
                           scratch=None, pool=None):
    """One slot is held through consumption. Charge tmpfs against memory too."""
    reason = "unavailable"
    try:
        quota, period = map(int, (cgroup / "cpu.max").read_text(encoding="ascii").split())
        def remaining(resource):
            limit = int((cgroup / (resource + ".max")).read_text(encoding="ascii"))
            used = int((cgroup / (resource + ".current")).read_text(encoding="ascii"))
            return limit - used if 0 <= used <= limit else 0

        available = next(line.split() for line in (proc / "meminfo").read_text(encoding="ascii").splitlines()
                         if line.startswith("MemAvailable:"))
        if available[2] != "kB":
            raise ValueError
        # Foreground scratch is already charged. Leave room for runtime/FFmpeg,
        # the next prepared file and a bounded transform or multipart workspace.
        free = min(remaining("memory") - 1024 * _MIB,
                   int(available[1]) * 1024 - 2048 * _MIB,
                   shutil.disk_usage(scratch or gettempdir()).free - 256 * _MIB)
        if period <= 0 or quota < 2 * period or remaining("pids") < 48:
            reason = "cpu_or_pids"
        elif pool is not None and pool.size() - pool.checkedout() < 3:
            reason = "db_pool"
        elif any(_pressure(proc, key) >= threshold for key, threshold in
                 (("cpu", 50), ("memory", 1), ("io", 10))):
            reason = "host_pressure"
        elif maximum > 0 and free > 2 * maximum:
            return min(maximum, free - 2 * maximum)
        else:
            reason = "memory_or_scratch"
    except (OSError, ValueError, IndexError, KeyError, StopIteration, AttributeError):
        pass
    logging.getLogger(__name__).info("worker_sequential reason=%s", reason)
    return 0


def parallel_resource_guard(*, cgroup=Path("/sys/fs/cgroup"), scratch=None) -> bool:
    """Enable only where the actual cgroup and scratch bounds are readable."""
    try:
        quota, period = (cgroup / "cpu.max").read_text(encoding="ascii").split()
        memory = int((cgroup / "memory.max").read_text(encoding="ascii"))
        used_memory = int((cgroup / "memory.current").read_text(encoding="ascii"))
        pids = int((cgroup / "pids.max").read_text(encoding="ascii"))
        used_pids = int((cgroup / "pids.current").read_text(encoding="ascii"))
        scratch_free = shutil.disk_usage(scratch or gettempdir()).free
        return (
            int(period) > 0 and int(quota) >= 2 * int(period)
            and used_memory >= 0 and memory - used_memory >= 1024 * _MIB
            and used_pids >= 0 and pids - used_pids >= 48
            and scratch_free >= 256 * _MIB
        )
    except (OSError, ValueError):
        return False


class WorkerPipeline:
    def __init__(self, *, session_factory, stop_event, resource_guard=parallel_resource_guard,
                 readiness_check=None, tripped=None, source_budget_guard=None):
        self.session_factory = session_factory
        self.stop_event = stop_event
        self.resource_guard = resource_guard
        self.source_budget_guard = source_budget_guard
        self.readiness_check = readiness_check
        self.tripped = tripped if tripped is not None else Event()
        self.primary_done = Event()
        self.provider_gate = Lock()
        self._lock = Lock()
        self._future = None
        self._thread = None
        self._side_progress = None
        self._independent = None

    def trip(self):
        self.tripped.set()

    def can_start(self):
        if self.stop_event.is_set() or self.tripped.is_set() or self.primary_done.is_set():
            return False
        try:
            if self.readiness_check is not None and not self.readiness_check():
                return False
            if self.resource_guard():
                return True
        except Exception:
            pass
        self.trip()
        return False

    def source_budget(self, maximum):
        if not self.can_start():
            return 0
        # Tests can inject a resource policy on systems without cgroup v2.
        if self.source_budget_guard is not None:
            return min(maximum, self.source_budget_guard(maximum))
        from .db import engine
        return parallel_source_budget(maximum, pool=engine.pool)

    def progress_is_current(self):
        with self._lock:
            progress = self._side_progress
        if progress is None or progress.is_current():
            return True
        self.trip()
        return False

    def set_independent(self, action):
        if not _INDEPENDENT.get():
            self._independent = action

    def start_independent(self):
        action, self._independent = self._independent, None
        if action is None or _INDEPENDENT.get():
            return None

        def run():
            with _bind_independent():
                return action()

        return self.try_start(run)

    def try_start(self, action):
        if _INDEPENDENT.get() or not self.can_start():
            return None
        with self._lock:
            if self._future is not None or self.stop_event.is_set() or self.tripped.is_set() or self.primary_done.is_set():
                return None
            future = Future()
            progress = WorkerProgress()

            def run():
                try:
                    with bind_worker_progress(progress), bind_worker_pipeline(self):
                        future.set_result(action() if self.can_start() else None)
                except BaseException as exc:
                    self.trip()
                    future.set_exception(exc)

            thread = Thread(target=run, name="studio-worker-lookahead")
            self._future, self._thread, self._side_progress = future, thread, progress
            try:
                thread.start()
            except RuntimeError:
                self._future = self._thread = self._side_progress = None
                self.trip()
                return None
        return future

    def consume(self, future):
        with self._lock:
            if future is not self._future:
                raise ValueError("worker_pipeline_future_mismatch")
            thread = self._thread
        try:
            while True:
                try:
                    return future.result(timeout=1)
                except FutureTimeout:
                    if future.done():
                        return future.result()
                    if self.progress_is_current():
                        touch_worker_progress()
        finally:
            thread.join()
            with self._lock:
                self._future = self._thread = self._side_progress = None

    def discard(self, future, close):
        result = self.consume(future)
        close(result)

    def drain(self):
        self.primary_done.set()
        with self._lock:
            future = self._future
        if future is not None:
            return self.consume(future)
        return None


@contextmanager
def bind_worker_pipeline(pipeline):
    token = _PIPELINE.set(pipeline)
    try:
        yield
    finally:
        _PIPELINE.reset(token)


def current_pipeline():
    return _PIPELINE.get()


@contextmanager
def _bind_independent():
    token = _INDEPENDENT.set(True)
    try:
        yield
    finally:
        _INDEPENDENT.reset(token)


def is_independent_worker():
    return _INDEPENDENT.get()


def auxiliary_media_duration(duration):
    pipeline = current_pipeline()
    if pipeline is None or not _INDEPENDENT.get():
        return
    if pipeline.can_start():
        return
    _wait_for_foreground(pipeline)


def defer_independent_media_split():
    """A multipart render must not compete with the foreground scratch set."""
    pipeline = current_pipeline()
    if pipeline is not None and _INDEPENDENT.get():
        _wait_for_foreground(pipeline)


def _wait_for_foreground(pipeline):
    # The job is already leased. Wait for the foreground iteration instead of
    # rejecting a valid file or allowing expensive work to run concurrently.
    with worker_phase("parallel_resource_wait", 120):
        while not pipeline.primary_done.wait(timeout=1):
            touch_worker_progress()


@contextmanager
def provider_dispatch(db, provider):
    pipeline = current_pipeline()
    if pipeline is None or provider != "elevenlabs":
        with nullcontext():
            yield
        return
    # The earlier preparation committed its durable state. Never wait or
    # revalidate under an old snapshot while another thread owns dispatch.
    db.rollback()
    with worker_phase("provider_dispatch_wait", 120):
        while True:
            if _INDEPENDENT.get() and pipeline.tripped.is_set():
                _wait_for_foreground(pipeline)
            if pipeline.provider_gate.acquire(timeout=1):
                if not (_INDEPENDENT.get() and pipeline.tripped.is_set() and not pipeline.primary_done.is_set()):
                    break
                pipeline.provider_gate.release()
            touch_worker_progress()
    try:
        yield
    except Exception:
        pipeline.trip()
        raise
    finally:
        pipeline.provider_gate.release()
