"""Unit tests for the background job queue engine and both storage backends."""

from __future__ import annotations

import threading
import time

import pytest
import requests

import job_queue
from job_queue import (
    JobPermanentError,
    JobQueue,
    JobQueueError,
    JobQueueUnavailable,
    SQLiteJobStore,
    UnknownJobTypeError,
    UpstashJobStore,
    UpstashRestClient,
    is_valid_job_id,
)


class FakeClock:
    def __init__(self, now: float = 1000.0):
        self.now = float(now)

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> float:
        self.now += float(seconds)
        return self.now


def _make_sqlite_queue(tmp_path, handlers=None, clock=None, **kwargs):
    store = SQLiteJobStore(str(tmp_path / "jobs.db"))
    clock = clock or FakeClock()
    return JobQueue(
        store,
        backend="sqlite",
        handlers=handlers if handlers is not None else {"test.echo": lambda p, c: dict(p)},
        clock=clock,
        **kwargs,
    )


# ---------------------------------------------------------------------------
# SQLite backend / JobQueue engine
# ---------------------------------------------------------------------------


def test_enqueue_process_success_and_input_validation(tmp_path):
    clock = FakeClock(2000.0)
    calls = []

    def handler(payload, context):
        calls.append((payload, context))
        return {"sum": payload["a"] + payload["b"]}

    queue = _make_sqlite_queue(tmp_path, handlers={"test.add": handler}, clock=clock)
    payload = {"a": 2, "b": 3}
    job, duplicate = queue.enqueue("test.add", payload, owner_id="user-1", dedupe_key="add:1")
    payload["a"] = 99

    assert duplicate is False
    assert is_valid_job_id(job["job_id"])
    assert job["type"] == "test.add"
    assert job["status"] == "queued"
    assert job["attempts"] == 0
    assert job["max_attempts"] == 3
    assert job["owner_id"] == "user-1"
    assert job["created_at"] == 2000.0
    assert job["next_run_at"] == 2000.0

    report = queue.process_due()
    assert report["processed"] == 1
    assert report["succeeded"] == 1
    assert report["failed"] == 0
    assert report["jobs"][0]["status"] == "completed"
    assert "outcome" not in report["jobs"][0]

    stored = queue.get(job["job_id"])
    assert stored["status"] == "completed"
    assert stored["attempts"] == 1
    assert stored["result"] == {"sum": 5}
    assert stored["finished_at"] == 2000.0
    assert stored["last_error"] is None
    assert calls == [
        (
            {"a": 2, "b": 3},
            {
                "job_id": job["job_id"],
                "type": "test.add",
                "owner_id": "user-1",
                "attempts": 1,
                "max_attempts": 3,
            },
        )
    ]
    assert queue.process_due()["processed"] == 0

    with pytest.raises(UnknownJobTypeError):
        queue.enqueue("missing.type", {})
    with pytest.raises(JobQueueError):
        queue.enqueue("test.add", ["not", "an", "object"])
    with pytest.raises(JobQueueError):
        queue.enqueue("test.add", {"bad": float("nan")})
    with pytest.raises(JobQueueError):
        queue.enqueue("test.add", {}, dedupe_key=123)
    assert queue.get("not-a-job-id") is None
    queue.close()


def test_transient_failure_retries_with_exponential_backoff(tmp_path):
    clock = FakeClock(1000.0)
    attempt_log = []

    def flaky(payload, context):
        attempt_log.append(context["attempts"])
        if context["attempts"] < 3:
            raise RuntimeError("temporary outage")
        return {"ok": True}

    queue = _make_sqlite_queue(
        tmp_path,
        handlers={"test.flaky": flaky},
        clock=clock,
        max_attempts=3,
        retry_base_seconds=30.0,
        retry_max_seconds=100.0,
    )
    job, _ = queue.enqueue("test.flaky", {})

    report = queue.process_due()
    assert report["retried"] == 1 and report["failed"] == 0
    stored = queue.get(job["job_id"])
    assert stored["status"] == "retry_wait"
    assert stored["attempts"] == 1
    assert stored["next_run_at"] == 1030.0
    assert stored["last_error"] == "RuntimeError: temporary outage"
    summary = queue.summary()
    assert summary["status"] == "active"
    assert summary["retrying"] == 1
    assert summary["active"] == 1

    clock.advance(29.0)
    assert queue.process_due()["processed"] == 0
    assert attempt_log == [1]

    clock.advance(1.0)
    report = queue.process_due()
    assert report["retried"] == 1
    stored = queue.get(job["job_id"])
    assert stored["status"] == "retry_wait"
    assert stored["attempts"] == 2
    assert stored["next_run_at"] == 1090.0

    clock.advance(59.0)
    assert queue.process_due()["processed"] == 0
    clock.advance(1.0)
    report = queue.process_due()
    assert report["succeeded"] == 1
    stored = queue.get(job["job_id"])
    assert stored["status"] == "completed"
    assert stored["attempts"] == 3
    assert stored["result"] == {"ok": True}
    assert stored["last_error"] is None
    assert attempt_log == [1, 2, 3]

    summary = queue.summary()
    assert summary["status"] == "idle"
    assert summary["completed"] == 1
    assert summary["active"] == 0
    assert queue._backoff_delay(1) == 30.0
    assert queue._backoff_delay(2) == 60.0
    assert queue._backoff_delay(10) == 100.0
    queue.close()


def test_exhausted_retries_move_to_failed_log(tmp_path):
    clock = FakeClock(500.0)
    calls = []

    def always_fails(payload, context):
        calls.append(context["attempts"])
        raise ValueError("still broken")

    queue = _make_sqlite_queue(
        tmp_path,
        handlers={"test.fail": always_fails},
        clock=clock,
        max_attempts=2,
        retry_base_seconds=10.0,
    )
    job, _ = queue.enqueue("test.fail", {"private": "payload"}, owner_id="owner-1")

    assert queue.process_due()["retried"] == 1
    clock.advance(10.0)
    report = queue.process_due()
    assert report["failed"] == 1
    stored = queue.get(job["job_id"])
    assert stored["status"] == "failed"
    assert stored["attempts"] == 2
    assert stored["finished_at"] == 510.0
    assert stored["last_error"] == "ValueError: still broken"

    failed = queue.list_failed()
    assert len(failed) == 1
    assert failed[0] == {
        "job_id": job["job_id"],
        "type": "test.fail",
        "status": "failed",
        "attempts": 2,
        "max_attempts": 2,
        "created_at": 500.0,
        "updated_at": 510.0,
        "finished_at": 510.0,
        "last_error": "ValueError: still broken",
    }
    assert "payload" not in failed[0] and "owner_id" not in failed[0]
    assert queue.process_due()["processed"] == 0
    assert calls == [1, 2]
    queue.close()


def test_permanent_error_fails_fast_and_can_be_resubmitted(tmp_path):
    clock = FakeClock(700.0)
    calls = []

    def permanent(payload, context):
        calls.append(context["attempts"])
        raise JobPermanentError("bad input")

    queue = _make_sqlite_queue(
        tmp_path,
        handlers={"test.perm": permanent},
        clock=clock,
        max_attempts=5,
        retry_base_seconds=30.0,
    )
    job, _ = queue.enqueue(
        "test.perm", {"value": "x"}, owner_id="owner-1", dedupe_key="perm:key"
    )

    report = queue.process_due()
    assert report["failed"] == 1
    assert report["retried"] == 0
    stored = queue.get(job["job_id"])
    assert stored["status"] == "failed"
    assert stored["attempts"] == 1
    assert stored["last_error"] == "bad input"
    assert stored["finished_at"] == 700.0
    assert calls == [1]

    failed = queue.list_failed()
    assert [entry["job_id"] for entry in failed] == [job["job_id"]]
    assert "payload" not in failed[0]
    assert "owner_id" not in failed[0]

    # Failed jobs do not block the dedupe key; a resubmission is accepted immediately.
    retry_job, duplicate = queue.enqueue(
        "test.perm", {"value": "x"}, owner_id="owner-1", dedupe_key="perm:key"
    )
    assert duplicate is False
    assert retry_job["job_id"] != job["job_id"]
    assert retry_job["status"] == "queued"
    queue.close()


def test_dedupe_blocks_active_and_recently_completed_jobs(tmp_path):
    clock = FakeClock(1000.0)
    calls = []

    def handler(payload, context):
        calls.append(payload["n"])
        return {"ok": True}

    queue = _make_sqlite_queue(
        tmp_path,
        handlers={"test.ok": handler},
        clock=clock,
        dedupe_window_seconds=60.0,
    )
    job1, dup1 = queue.enqueue("test.ok", {"n": 1}, dedupe_key="playlist:key")
    job2, dup2 = queue.enqueue("test.ok", {"n": 1}, dedupe_key="playlist:key")
    other, dup3 = queue.enqueue("test.ok", {"n": 3}, dedupe_key="playlist:other")

    assert dup1 is False and dup2 is True and dup3 is False
    assert job2["job_id"] == job1["job_id"]
    assert job2["status"] == "queued"
    assert other["job_id"] != job1["job_id"]

    # Complete 100 seconds after creation; the dedupe window is measured from finish time.
    clock.advance(100.0)
    report = queue.process_due(limit=5)
    assert report["succeeded"] == 2
    assert sorted(calls) == [1, 3]

    clock.advance(59.0)
    duplicate, is_dup = queue.enqueue("test.ok", {"n": 1}, dedupe_key="playlist:key")
    assert is_dup is True
    assert duplicate["job_id"] == job1["job_id"]
    assert duplicate["status"] == "completed"
    assert duplicate["result"] == {"ok": True}

    # Exactly at the window boundary is still considered recent.
    clock.advance(1.0)
    _, is_dup = queue.enqueue("test.ok", {"n": 1}, dedupe_key="playlist:key")
    assert is_dup is True

    clock.advance(1.0)
    fresh, is_dup = queue.enqueue("test.ok", {"n": 1}, dedupe_key="playlist:key")
    assert is_dup is False
    assert fresh["job_id"] != job1["job_id"]
    assert fresh["status"] == "queued"
    queue.close()


def test_stale_lease_recovery_and_late_completion_rejection(tmp_path):
    clock = FakeClock(1000.0)
    contexts = []

    def work(payload, context):
        contexts.append(context)
        return {"attempt": context["attempts"]}

    store = SQLiteJobStore(str(tmp_path / "lease.db"))
    queue = JobQueue(
        store,
        backend="sqlite",
        handlers={"test.work": work},
        clock=clock,
        lease_seconds=30.0,
        max_attempts=3,
    )
    job, _ = queue.enqueue("test.work", {"x": 1})

    # First worker claims the job and then "crashes" without completing it.
    claimed = store.claim_due(clock.now, 30.0)
    assert claimed["status"] == "running"
    assert claimed["attempts"] == 1
    assert claimed["lease_token"]
    # While the lease is live no second worker can claim the job.
    assert store.claim_due(clock.now + 29.0, 30.0) is None

    clock.advance(30.0)
    report = queue.process_due()
    assert report["succeeded"] == 1
    assert len(contexts) == 1
    assert contexts[0]["attempts"] == 2
    stored = queue.get(job["job_id"])
    assert stored["status"] == "completed"
    assert stored["attempts"] == 2
    assert stored["result"] == {"attempt": 2}

    # The original worker cannot overwrite the newer result after losing its lease.
    assert store.complete(job["job_id"], claimed["lease_token"], {"stale": True}, clock.now + 1) is None
    assert store.fail(job["job_id"], claimed["lease_token"], "late failure", clock.now + 1) is None
    stored = queue.get(job["job_id"])
    assert stored["status"] == "completed"
    assert stored["result"] == {"attempt": 2}
    queue.close()


def test_expired_lease_on_final_attempt_marks_failed(tmp_path):
    clock = FakeClock(1000.0)
    calls = []

    def work(payload, context):
        calls.append(context)
        return {"ok": True}

    store = SQLiteJobStore(str(tmp_path / "lease_exhausted.db"))
    queue = JobQueue(
        store,
        backend="sqlite",
        handlers={"test.work": work},
        clock=clock,
        lease_seconds=30.0,
        max_attempts=1,
    )
    job, _ = queue.enqueue("test.work", {})
    claimed = store.claim_due(clock.now, 30.0)
    assert claimed["attempts"] == 1

    clock.advance(31.0)
    report = queue.process_due()
    assert report["processed"] == 0
    assert calls == []
    stored = queue.get(job["job_id"])
    assert stored["status"] == "failed"
    assert stored["attempts"] == 1
    assert stored["last_error"] == "Worker lease expired before completion."
    assert stored["finished_at"] == 1031.0
    assert queue.summary()["failed"] == 1
    assert queue.list_failed()[0]["job_id"] == job["job_id"]
    queue.close()


def test_sqlite_queue_persists_across_reopen(tmp_path):
    clock = FakeClock(3000.0)
    db_path = tmp_path / "persist.db"
    store1 = SQLiteJobStore(str(db_path))
    queue1 = JobQueue(
        store1,
        backend="sqlite",
        handlers={"test.echo": lambda p, c: {"echo": p["message"]}},
        clock=clock,
    )
    job, _ = queue1.enqueue("test.echo", {"message": "hello"}, owner_id="user-1")
    queue1.close()
    assert db_path.exists()

    store2 = SQLiteJobStore(str(db_path))
    queue2 = JobQueue(
        store2,
        backend="sqlite",
        handlers={"test.echo": lambda p, c: {"echo": p["message"]}},
        clock=clock,
    )
    loaded = queue2.get(job["job_id"])
    assert loaded["payload"] == {"message": "hello"}
    assert loaded["owner_id"] == "user-1"
    assert loaded["status"] == "queued"
    assert queue2.process_due()["succeeded"] == 1
    assert queue2.get(job["job_id"])["result"] == {"echo": "hello"}
    queue2.close()


def test_completed_retention_prunes_old_jobs(tmp_path):
    clock = FakeClock(1000.0)

    def handler(payload, context):
        if payload.get("fail"):
            raise JobPermanentError("permanent")
        return {"ok": True}

    queue = _make_sqlite_queue(
        tmp_path,
        handlers={"test.retain": handler},
        clock=clock,
        completed_retention_seconds=10.0,
        failed_retention_seconds=10.0,
        prune_interval_seconds=0.0,
    )
    completed, _ = queue.enqueue("test.retain", {})
    failed, _ = queue.enqueue("test.retain", {"fail": True})
    queue.process_due()
    assert queue.get(completed["job_id"])["status"] == "completed"
    assert queue.get(failed["job_id"])["status"] == "failed"

    clock.advance(9.0)
    queue.enqueue("test.retain", {})
    assert queue.get(completed["job_id"]) is not None
    assert queue.get(failed["job_id"]) is not None

    clock.advance(2.0)
    queue.enqueue("test.retain", {})
    assert queue.get(completed["job_id"]) is None
    assert queue.get(failed["job_id"]) is None
    queue.close()


def test_summary_shape_and_worker_start_policy(tmp_path):
    clock = FakeClock(123.0)
    queue = _make_sqlite_queue(tmp_path, clock=clock)
    empty = queue.summary()
    assert set(empty) == {
        "status",
        "backend",
        "queued",
        "running",
        "retrying",
        "completed",
        "failed",
        "active",
        "updated_at",
    }
    assert empty == {
        "status": "idle",
        "backend": "sqlite",
        "queued": 0,
        "running": 0,
        "retrying": 0,
        "completed": 0,
        "failed": 0,
        "active": 0,
        "updated_at": 123.0,
    }
    assert queue.should_start_local_worker() is True

    disabled = JobQueue(
        SQLiteJobStore(str(tmp_path / "disabled.db")),
        backend="sqlite",
        handlers={},
        local_worker=False,
        clock=clock,
    )
    assert disabled.should_start_local_worker() is False
    disabled.close()

    enabled = JobQueue(
        SQLiteJobStore(str(tmp_path / "enabled.db")),
        backend="sqlite",
        handlers={},
        local_worker=True,
        clock=clock,
    )
    assert enabled.should_start_local_worker() is True
    enabled.close()

    serverless = JobQueue(
        SQLiteJobStore(str(tmp_path / "serverless.db")),
        backend="upstash",
        handlers={},
        clock=clock,
    )
    assert serverless.should_start_local_worker() is False
    serverless.close()
    queue.close()


def test_local_worker_processes_jobs_in_background(tmp_path):
    done = threading.Event()
    calls = []

    def handler(payload, context):
        calls.append(payload)
        done.set()
        return {"ok": True}

    queue = JobQueue(
        SQLiteJobStore(str(tmp_path / "worker.db")),
        backend="sqlite",
        handlers={"test.work": handler},
        worker_poll_seconds=0.05,
        worker_batch=1,
    )
    try:
        job, _ = queue.enqueue("test.work", {"value": 7})
        assert queue.start_worker(poll_interval=0.05, batch=1) is True
        assert queue.start_worker() is False
        assert done.wait(3.0), "background worker did not execute the queued job"
        deadline = time.time() + 3.0
        while time.time() < deadline:
            if queue.get(job["job_id"])["status"] == "completed":
                break
            time.sleep(0.01)
        stored = queue.get(job["job_id"])
        assert stored["status"] == "completed"
        assert stored["result"] == {"ok": True}
        assert calls == [{"value": 7}]
    finally:
        queue.stop_worker(timeout=3.0)
        assert queue.worker_running() is False
        queue.close()


# ---------------------------------------------------------------------------
# Fake Upstash REST backend
# ---------------------------------------------------------------------------


class FakeUpstashResponse:
    def __init__(self, data=None, status_code=200, text=""):
        self._data = data
        self.status_code = status_code
        self.text = text

    def json(self):
        if isinstance(self._data, Exception):
            raise self._data
        return self._data


class FakeUpstashSession:
    """In-memory emulation of the subset of Redis commands used by the store."""

    def __init__(self):
        self.kv = {}
        self.zsets = {}
        self.calls = []
        self.closed = False

    def close(self):
        self.closed = True

    def post(self, url, json=None, headers=None, timeout=None):
        self.calls.append((url, json, dict(headers or {})))
        if url.endswith("/pipeline"):
            return FakeUpstashResponse(
                [{"result": self._execute(command)} for command in (json or [])]
            )
        return FakeUpstashResponse({"result": self._execute(json)})

    @staticmethod
    def _score_bound(value):
        text = str(value).lower()
        if text in ("-inf", "+inf", "inf"):
            return None
        return float(value)

    def _execute(self, command):
        name = str(command[0]).upper()
        args = list(command[1:])
        if name == "GET":
            return self.kv.get(args[0])
        if name == "SET":
            key, value = args[0], args[1]
            flags = [str(item).upper() for item in args[2:]]
            if "NX" in flags and key in self.kv:
                return None
            self.kv[key] = value
            return True
        if name == "DEL":
            removed = 0
            for key in args:
                if key in self.kv:
                    del self.kv[key]
                    removed += 1
                if key in self.zsets:
                    del self.zsets[key]
                    removed += 1
            return removed
        if name == "ZADD":
            key, score, member = args[0], float(args[1]), str(args[2])
            zset = self.zsets.setdefault(key, {})
            added = 0 if member in zset else 1
            zset[member] = score
            return added
        if name == "ZREM":
            key = args[0]
            zset = self.zsets.get(key, {})
            removed = 0
            for member in args[1:]:
                member = str(member)
                if member in zset:
                    del zset[member]
                    removed += 1
            return removed
        if name == "ZCARD":
            return len(self.zsets.get(args[0], {}))
        if name == "ZRANGEBYSCORE":
            key = args[0]
            low = self._score_bound(args[1])
            high = self._score_bound(args[2])
            items = sorted(
                (
                    (score, member)
                    for member, score in self.zsets.get(key, {}).items()
                    if (low is None or score >= low) and (high is None or score <= high)
                ),
                key=lambda pair: (pair[0], pair[1]),
            )
            if len(args) >= 6 and str(args[3]).upper() == "LIMIT":
                offset, count = int(args[4]), int(args[5])
                items = items[offset:offset + max(0, count)]
            return [member for _, member in items]
        if name == "ZREVRANGE":
            key, start, stop = args[0], int(args[1]), int(args[2])
            items = sorted(
                ((score, member) for member, score in self.zsets.get(key, {}).items()),
                key=lambda pair: (pair[0], pair[1]),
                reverse=True,
            )
            selected = items[start:stop + 1] if stop >= 0 else items[start:]
            return [member for _, member in selected]
        if name == "MGET":
            return [self.kv.get(key) for key in args]
        raise AssertionError(f"Unexpected fake Redis command: {command!r}")


def _make_upstash_queue(handlers, clock, **kwargs):
    session = FakeUpstashSession()
    store = UpstashJobStore(
        "https://fake-upstash.example",
        "fake-token",
        session=session,
    )
    queue = JobQueue(
        store,
        backend="upstash",
        handlers=handlers,
        clock=clock,
        **kwargs,
    )
    return queue, session


def test_upstash_backend_enqueue_process_dedupe_and_prune():
    clock = FakeClock(5000.0)
    calls = []

    def handler(payload, context):
        calls.append(payload["n"])
        return {"echo": payload["n"]}

    queue, session = _make_upstash_queue(
        {"test.ok": handler},
        clock,
        dedupe_window_seconds=60.0,
        completed_retention_seconds=20.0,
        failed_retention_seconds=0.0,
        prune_interval_seconds=0.0,
    )
    job1, dup1 = queue.enqueue("test.ok", {"n": 1}, dedupe_key="upstash:key")
    job2, dup2 = queue.enqueue("test.ok", {"n": 1}, dedupe_key="upstash:key")
    assert dup1 is False and dup2 is True
    assert job2["job_id"] == job1["job_id"]

    summary = queue.summary()
    assert summary["status"] == "active"
    assert summary["backend"] == "upstash"
    assert (summary["queued"], summary["running"], summary["retrying"]) == (1, 0, 0)
    assert summary["active"] == 1

    report = queue.process_due()
    assert report["succeeded"] == 1
    assert calls == [1]
    stored = queue.get(job1["job_id"])
    assert stored["status"] == "completed"
    assert stored["result"] == {"echo": 1}
    assert stored["attempts"] == 1
    assert stored["lease_token"] is None
    summary = queue.summary()
    assert summary["status"] == "idle"
    assert (summary["queued"], summary["completed"]) == (0, 1)

    clock.advance(59.0)
    duplicate, is_dup = queue.enqueue("test.ok", {"n": 1}, dedupe_key="upstash:key")
    assert is_dup is True
    assert duplicate["job_id"] == job1["job_id"]
    assert duplicate["result"] == {"echo": 1}
    clock.advance(1.0)
    _, is_dup = queue.enqueue("test.ok", {"n": 1}, dedupe_key="upstash:key")
    assert is_dup is True

    # Past the dedupe window a new job is created, and old completed jobs are pruned.
    clock.advance(1.0)
    job3, is_dup = queue.enqueue("test.ok", {"n": 3}, dedupe_key="upstash:key")
    assert is_dup is False
    assert job3["job_id"] != job1["job_id"]
    assert queue.get(job1["job_id"]) is None
    assert queue.get(job3["job_id"])["status"] == "queued"

    assert queue.process_due()["succeeded"] == 1
    assert queue.get(job3["job_id"])["result"] == {"echo": 3}
    assert any(call[0].endswith("/pipeline") for call in session.calls)
    queue.close()
    assert session.closed is True


def test_upstash_backend_retries_and_exhausts_failures():
    clock = FakeClock(1000.0)
    attempts = []

    def flaky(payload, context):
        attempts.append(context["attempts"])
        if context["attempts"] == 1:
            raise RuntimeError("temporary")
        return {"ok": True}

    queue, _ = _make_upstash_queue(
        {"test.flaky": flaky},
        clock,
        max_attempts=2,
        retry_base_seconds=10.0,
    )
    job, _ = queue.enqueue("test.flaky", {})

    assert queue.process_due()["retried"] == 1
    stored = queue.get(job["job_id"])
    assert stored["status"] == "retry_wait"
    assert stored["attempts"] == 1
    assert stored["next_run_at"] == 1010.0
    assert stored["last_error"] == "RuntimeError: temporary"
    summary = queue.summary()
    assert summary["status"] == "active"
    assert summary["retrying"] == 1
    assert summary["queued"] == 0 and summary["running"] == 0

    clock.advance(9.0)
    assert queue.process_due()["processed"] == 0
    clock.advance(1.0)
    assert queue.process_due()["succeeded"] == 1
    stored = queue.get(job["job_id"])
    assert stored["status"] == "completed"
    assert stored["attempts"] == 2
    assert stored["result"] == {"ok": True}
    assert attempts == [1, 2]

    def always_fail(payload, context):
        raise RuntimeError("nope")

    fail_queue, _ = _make_upstash_queue(
        {"test.always": always_fail},
        clock,
        max_attempts=1,
    )
    failed_job, _ = fail_queue.enqueue("test.always", {})
    assert fail_queue.process_due()["failed"] == 1
    failed = fail_queue.list_failed()
    assert [entry["job_id"] for entry in failed] == [failed_job["job_id"]]
    assert failed[0]["last_error"] == "RuntimeError: nope"
    summary = fail_queue.summary()
    assert summary["failed"] == 1
    assert summary["active"] == 0
    queue.close()
    fail_queue.close()


def test_upstash_backend_permanent_failure_resubmission_and_failed_log():
    clock = FakeClock(1000.0)

    def permanent(payload, context):
        raise JobPermanentError("bad payload")

    queue, _ = _make_upstash_queue({"test.perm": permanent}, clock, max_attempts=4)
    job, _ = queue.enqueue(
        "test.perm",
        {"secret": "do-not-leak"},
        owner_id="owner-secret",
        dedupe_key="perm:key",
    )
    report = queue.process_due()
    assert report["failed"] == 1

    failed = queue.list_failed(limit=10)
    assert len(failed) == 1
    assert failed[0]["job_id"] == job["job_id"]
    assert failed[0]["last_error"] == "bad payload"
    assert "payload" not in failed[0] and "owner_id" not in failed[0]

    fresh, duplicate = queue.enqueue(
        "test.perm",
        {"secret": "do-not-leak"},
        owner_id="owner-secret",
        dedupe_key="perm:key",
    )
    assert duplicate is False
    assert fresh["job_id"] != job["job_id"]
    assert queue.get(fresh["job_id"])["status"] == "queued"
    summary = queue.summary()
    assert summary["failed"] == 1
    assert summary["queued"] == 1
    queue.close()


def test_upstash_backend_stale_lease_and_late_completion():
    clock = FakeClock(1000.0)
    contexts = []

    def handler(payload, context):
        contexts.append(context)
        return {"attempt": context["attempts"]}

    queue, _ = _make_upstash_queue(
        {"test.work": handler},
        clock,
        lease_seconds=30.0,
        max_attempts=3,
    )
    job, _ = queue.enqueue("test.work", {})
    store = queue._store

    claimed = store.claim_due(clock.now, 30.0)
    assert claimed["status"] == "running"
    assert claimed["attempts"] == 1
    assert store.claim_due(clock.now + 29.0, 30.0) is None

    clock.advance(30.0)
    report = queue.process_due()
    assert report["succeeded"] == 1
    assert [ctx["attempts"] for ctx in contexts] == [2]
    stored = queue.get(job["job_id"])
    assert stored["status"] == "completed"
    assert stored["result"] == {"attempt": 2}
    assert store.complete(job["job_id"], claimed["lease_token"], {"stale": True}, clock.now + 1) is None
    assert store.fail(job["job_id"], claimed["lease_token"], "late", clock.now + 1) is None
    assert queue.get(job["job_id"])["result"] == {"attempt": 2}
    assert store.claim_due(clock.now + 5.0, 30.0) is None
    queue.close()


def test_upstash_backend_expired_final_lease_marks_failed():
    clock = FakeClock(1000.0)
    calls = []

    def handler(payload, context):
        calls.append(context)
        return {"ok": True}

    queue, _ = _make_upstash_queue(
        {"test.work": handler},
        clock,
        lease_seconds=30.0,
        max_attempts=1,
    )
    job, _ = queue.enqueue("test.work", {})
    claimed = queue._store.claim_due(clock.now, 30.0)
    assert claimed["attempts"] == 1

    clock.advance(31.0)
    report = queue.process_due()
    assert report["processed"] == 0
    assert calls == []
    stored = queue.get(job["job_id"])
    assert stored["status"] == "failed"
    assert stored["last_error"] == "Worker lease expired before completion."
    assert queue.summary()["failed"] == 1
    assert queue.summary()["running"] == 0
    assert queue.list_failed()[0]["job_id"] == job["job_id"]
    queue.close()


def test_upstash_rest_client_commands_pipeline_and_errors():
    class Session:
        def __init__(self, responses):
            self.responses = list(responses)
            self.requests = []

        def post(self, url, json=None, headers=None, timeout=None):
            self.requests.append((url, json, headers, timeout))
            response = self.responses.pop(0)
            if isinstance(response, Exception):
                raise response
            return response

    session = Session([
        FakeUpstashResponse({"result": "PONG"}),
        FakeUpstashResponse([{"result": "OK"}, {"result": 2}]),
        FakeUpstashResponse({"error": "ERR boom"}),
        FakeUpstashResponse(None, status_code=503),
        FakeUpstashResponse({"result": None}, status_code=200),
        FakeUpstashResponse(ValueError("not json")),
        requests.ConnectionError("offline"),
    ])
    client = UpstashRestClient("https://kv.example/", "secret-token", timeout=(1.0, 2.0), session=session)

    assert client.command("PING") == "PONG"
    assert session.requests[0][0] == "https://kv.example"
    assert session.requests[0][2]["Authorization"] == "Bearer secret-token"
    assert client.pipeline([["SET", "a", "1"], ["ZCARD", "z"]]) == ["OK", 2]
    assert session.requests[1][0] == "https://kv.example/pipeline"

    with pytest.raises(JobQueueUnavailable):
        client.command("BAD")
    with pytest.raises(JobQueueUnavailable):
        client.command("PING")
    # A pipeline response that is not a list is rejected.
    with pytest.raises(JobQueueUnavailable):
        client.pipeline([["GET", "x"]])
    with pytest.raises(JobQueueUnavailable):
        client.command("PING")
    with pytest.raises(JobQueueUnavailable):
        client.command("PING")


def test_upstash_rest_client_pipeline_with_error_item():
    class Session:
        def post(self, url, json=None, headers=None, timeout=None):
            return FakeUpstashResponse([{"result": "OK"}, {"error": "bad command"}])

    client = UpstashRestClient(
        "https://kv.example", "token", session=Session()
    )
    with pytest.raises(JobQueueUnavailable):
        client.pipeline([["PING"], ["BAD"]])
    assert client.pipeline([]) == []


# ---------------------------------------------------------------------------
# Environment-configured singleton
# ---------------------------------------------------------------------------


def test_env_backend_selection_and_singleton_reuse(monkeypatch, tmp_path):
    for name in (
        "VERCEL",
        "KV_REST_API_URL",
        "KV_REST_API_TOKEN",
        "UPSTASH_REDIS_REST_URL",
        "UPSTASH_REDIS_REST_TOKEN",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("JOB_QUEUE_BACKEND", "auto")
    monkeypatch.setenv("JOB_QUEUE_DB_PATH", str(tmp_path / "auto.db"))
    job_queue.reset_job_queue()

    queue = job_queue.get_job_queue()
    assert queue.backend == "sqlite"
    assert isinstance(queue._store, SQLiteJobStore)
    assert queue.handler_types == (
        "ai.generate",
        "email.send",
        "pdf.parse",
        "playlist.import",
    )
    assert job_queue.get_job_queue() is queue

    # Vercel auto-selection without KV credentials is unavailable.
    job_queue.reset_job_queue()
    monkeypatch.setenv("VERCEL", "1")
    with pytest.raises(JobQueueUnavailable):
        job_queue.get_job_queue()

    # With REST credentials it selects the Upstash store and does not start a local worker.
    monkeypatch.setenv("KV_REST_API_URL", "https://example.upstash.io")
    monkeypatch.setenv("KV_REST_API_TOKEN", "upstash-token")
    queue = job_queue.get_job_queue()
    assert queue.backend == "upstash"
    assert isinstance(queue._store, UpstashJobStore)
    assert queue.should_start_local_worker() is False

    # Explicitly configured SQLite still wins over Vercel auto-selection.
    job_queue.reset_job_queue()
    monkeypatch.setenv("JOB_QUEUE_BACKEND", "sqlite")
    monkeypatch.setenv("JOB_QUEUE_DB_PATH", str(tmp_path / "explicit.db"))
    queue = job_queue.get_job_queue()
    assert queue.backend == "sqlite"
    assert isinstance(queue._store, SQLiteJobStore)

    # Invalid backend values fail closed instead of silently falling back.
    job_queue.reset_job_queue()
    monkeypatch.setenv("JOB_QUEUE_BACKEND", "invalid-backend")
    with pytest.raises(JobQueueUnavailable):
        job_queue.get_job_queue()
    job_queue.reset_job_queue()


def test_invalid_queue_env_values_fall_back_to_defaults(monkeypatch, tmp_path):
    monkeypatch.setenv("JOB_QUEUE_BACKEND", "sqlite")
    monkeypatch.setenv("JOB_QUEUE_DB_PATH", str(tmp_path / "defaults.db"))
    monkeypatch.setenv("JOB_MAX_ATTEMPTS", "not-a-number")
    monkeypatch.setenv("JOB_RETRY_BASE_SECONDS", "-5")
    monkeypatch.setenv("JOB_LEASE_SECONDS", "2")
    monkeypatch.setenv("JOB_PROCESS_BATCH", "999")
    job_queue.reset_job_queue()
    queue = job_queue.get_job_queue()
    assert queue.max_attempts == 3
    assert queue.retry_base_seconds == 30.0
    assert queue.lease_seconds == 2.0
    assert queue.process_batch == 5
    job_queue.reset_job_queue()
