"""Hosting-appropriate background job queue for SongBuddy.

The queue has two interchangeable storage backends:

* ``SQLiteJobStore`` stores jobs in a local SQLite database and is paired with
  an in-process daemon worker thread (local / Docker deployments).
* ``UpstashJobStore`` stores jobs through the Upstash / Vercel KV REST API and
  is processed by invoking the protected ``/api/jobs/process`` endpoint from a
  scheduler (Vercel serverless deployments).

Both stores implement the same small contract and rely on atomic claim/lock
operations so duplicate workers never execute the same job concurrently.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

import requests

logger = logging.getLogger("songbuddy.job_queue")

JOB_STATUSES = ("queued", "running", "retry_wait", "completed", "failed")
ACTIVE_STATUSES = frozenset({"queued", "running", "retry_wait"})
JOB_BACKENDS = ("auto", "sqlite", "upstash")
JOB_MAX_ERROR_CHARS = 1000
JOB_MAX_RESULT_BYTES = 128 * 1024
JOB_DEDUPE_TTL_SECONDS = 7 * 24 * 3600


class JobQueueError(Exception):
    """Base error for job queue operations."""


class JobQueueUnavailable(JobQueueError):
    """Raised when the configured queue backend cannot be used."""


class UnknownJobTypeError(JobQueueError):
    """Raised when enqueueing a job type that has no registered handler."""


class JobPermanentError(JobQueueError):
    """Raised by a job handler for errors that must not be retried."""


def is_valid_job_id(value: Any) -> bool:
    """Job ids are lowercase UUID4 hex strings."""
    if not isinstance(value, str) or len(value) != 32:
        return False
    return all(ch in "0123456789abcdef" for ch in value)


def _json_dumps(value: Any) -> str:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False, default=str)


def _env_int(name: str, default: int, minimum: int = 0, maximum: Optional[int] = None) -> int:
    raw = (os.getenv(name) or "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        logger.warning("Ignoring invalid %s=%r; using %s.", name, raw, default)
        return default
    if value < minimum or (maximum is not None and value > maximum):
        logger.warning("Ignoring out-of-range %s=%r; using %s.", name, raw, default)
        return default
    return value


def _env_float(name: str, default: float, minimum: float = 0.0) -> float:
    raw = (os.getenv(name) or "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        logger.warning("Ignoring invalid %s=%r; using %s.", name, raw, default)
        return default
    if value < minimum:
        logger.warning("Ignoring out-of-range %s=%r; using %s.", name, raw, default)
        return default
    return value


def _env_optional_bool(name: str) -> Optional[bool]:
    raw = (os.getenv(name) or "").strip().lower()
    if not raw:
        return None
    return raw in ("1", "true", "yes", "on")


def _normalize_job(job: Dict[str, Any]) -> Dict[str, Any]:
    """Returns a detached, JSON-normalized copy of a job record."""
    return {
        "job_id": job.get("job_id"),
        "type": job.get("type"),
        "payload": job.get("payload") if isinstance(job.get("payload"), dict) else {},
        "status": job.get("status", "queued"),
        "attempts": int(job.get("attempts") or 0),
        "max_attempts": int(job.get("max_attempts") or 1),
        "owner_id": job.get("owner_id"),
        "dedupe_hash": job.get("dedupe_hash"),
        "created_at": job.get("created_at"),
        "updated_at": job.get("updated_at"),
        "next_run_at": job.get("next_run_at"),
        "started_at": job.get("started_at"),
        "finished_at": job.get("finished_at"),
        "lease_token": job.get("lease_token"),
        "lease_expires_at": job.get("lease_expires_at"),
        "result": job.get("result"),
        "last_error": job.get("last_error"),
    }


def _decode_job(raw: Any) -> Optional[Dict[str, Any]]:
    if raw is None:
        return None
    if isinstance(raw, dict):
        data = raw
    else:
        try:
            data = json.loads(raw)
        except (TypeError, ValueError):
            return None
    if not isinstance(data, dict) or not is_valid_job_id(data.get("job_id")):
        return None
    return _normalize_job(data)


# ---------------------------------------------------------------------------
# SQLite backend (local / Docker)
# ---------------------------------------------------------------------------


class SQLiteJobStore:
    """SQLite-backed store with transactional dedupe and atomic claims."""

    backend = "sqlite"

    def __init__(self, db_path: str):
        self.db_path = str(db_path)
        self._lock = threading.RLock()
        self._closed = False
        try:
            if self.db_path != ":memory:":
                Path(self.db_path).expanduser().parent.mkdir(parents=True, exist_ok=True)
            self._conn = sqlite3.connect(
                self.db_path,
                timeout=30.0,
                isolation_level=None,
                check_same_thread=False,
            )
            self._conn.row_factory = sqlite3.Row
            self._conn.execute("PRAGMA busy_timeout = 10000")
            if self.db_path != ":memory:":
                self._conn.execute("PRAGMA journal_mode = WAL")
            self._conn.execute("PRAGMA synchronous = NORMAL")
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS jobs (
                    job_id TEXT PRIMARY KEY,
                    type TEXT NOT NULL,
                    payload TEXT NOT NULL,
                    status TEXT NOT NULL,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    max_attempts INTEGER NOT NULL,
                    owner_id TEXT,
                    dedupe_hash TEXT,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL,
                    next_run_at REAL,
                    started_at REAL,
                    finished_at REAL,
                    lease_token TEXT,
                    lease_expires_at REAL,
                    result TEXT,
                    last_error TEXT
                )
                """
            )
            self._conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_jobs_status_next ON jobs(status, next_run_at)"
            )
            self._conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_jobs_status_lease ON jobs(status, lease_expires_at)"
            )
            self._conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_jobs_dedupe ON jobs(dedupe_hash, created_at)"
            )
        except (sqlite3.Error, OSError) as exc:
            logger.error("Failed to initialize SQLite job queue at %s: %s", self.db_path, exc)
            raise JobQueueUnavailable("Job queue database is unavailable.") from exc

    def _row_to_job(self, row: sqlite3.Row) -> Dict[str, Any]:
        data = dict(row)
        try:
            data["payload"] = json.loads(data["payload"]) if data.get("payload") else {}
        except (TypeError, ValueError):
            data["payload"] = {}
        if data.get("result") is not None:
            try:
                data["result"] = json.loads(data["result"])
            except (TypeError, ValueError):
                data["result"] = None
        return _normalize_job(data)

    def _rollback(self) -> None:
        try:
            self._conn.execute("ROLLBACK")
        except sqlite3.Error:
            pass

    def enqueue(self, job: Dict[str, Any], dedupe_window_seconds: float, now: float) -> Tuple[Dict[str, Any], bool]:
        with self._lock:
            try:
                self._conn.execute("BEGIN IMMEDIATE")
                dedupe_hash = job.get("dedupe_hash")
                if dedupe_hash:
                    row = self._conn.execute(
                        """
                        SELECT * FROM jobs
                        WHERE dedupe_hash = ?
                          AND (
                            status IN ('queued', 'running', 'retry_wait')
                            OR (
                              status = 'completed'
                              AND finished_at IS NOT NULL
                              AND finished_at >= ?
                            )
                          )
                        ORDER BY created_at DESC
                        LIMIT 1
                        """,
                        (dedupe_hash, now - max(0.0, dedupe_window_seconds)),
                    ).fetchone()
                    if row is not None:
                        existing = self._row_to_job(row)
                        self._conn.execute("COMMIT")
                        return existing, True
                normalized = _normalize_job(job)
                self._conn.execute(
                    """
                    INSERT INTO jobs (
                        job_id, type, payload, status, attempts, max_attempts,
                        owner_id, dedupe_hash, created_at, updated_at, next_run_at,
                        started_at, finished_at, lease_token, lease_expires_at,
                        result, last_error
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        normalized["job_id"],
                        normalized["type"],
                        _json_dumps(normalized["payload"]),
                        normalized["status"],
                        normalized["attempts"],
                        normalized["max_attempts"],
                        normalized["owner_id"],
                        normalized["dedupe_hash"],
                        normalized["created_at"],
                        normalized["updated_at"],
                        normalized["next_run_at"],
                        normalized["started_at"],
                        normalized["finished_at"],
                        normalized["lease_token"],
                        normalized["lease_expires_at"],
                        _json_dumps(normalized["result"]) if normalized["result"] is not None else None,
                        normalized["last_error"],
                    ),
                )
                self._conn.execute("COMMIT")
                return normalized, False
            except sqlite3.Error as exc:
                self._rollback()
                logger.error("SQLite job enqueue failed: %s", exc)
                raise JobQueueUnavailable("Job queue database is unavailable.") from exc

    def claim_due(self, now: float, lease_seconds: float) -> Optional[Dict[str, Any]]:
        with self._lock:
            try:
                self._conn.execute("BEGIN IMMEDIATE")
                for _ in range(25):
                    row = self._conn.execute(
                        """
                        SELECT * FROM jobs
                        WHERE status IN ('queued', 'retry_wait')
                          AND next_run_at IS NOT NULL
                          AND next_run_at <= ?
                        ORDER BY next_run_at ASC, created_at ASC
                        LIMIT 1
                        """,
                        (now,),
                    ).fetchone()
                    stale = False
                    if row is None:
                        row = self._conn.execute(
                            """
                            SELECT * FROM jobs
                            WHERE status = 'running'
                              AND lease_expires_at IS NOT NULL
                              AND lease_expires_at <= ?
                            ORDER BY lease_expires_at ASC
                            LIMIT 1
                            """,
                            (now,),
                        ).fetchone()
                        stale = True
                    if row is None:
                        self._conn.execute("COMMIT")
                        return None

                    job = self._row_to_job(row)
                    if job["attempts"] >= job["max_attempts"]:
                        error = (
                            "Worker lease expired before completion."
                            if stale
                            else "Maximum attempts reached before execution."
                        )
                        self._conn.execute(
                            """
                            UPDATE jobs
                            SET status = 'failed', finished_at = ?, updated_at = ?,
                                next_run_at = NULL, lease_token = NULL,
                                lease_expires_at = NULL, last_error = ?
                            WHERE job_id = ?
                            """,
                            (now, now, error, job["job_id"]),
                        )
                        continue

                    lease_token = uuid.uuid4().hex
                    attempts = job["attempts"] + 1
                    lease_expires_at = now + lease_seconds
                    self._conn.execute(
                        """
                        UPDATE jobs
                        SET status = 'running', attempts = ?, lease_token = ?,
                            lease_expires_at = ?, started_at = ?, updated_at = ?,
                            next_run_at = NULL
                        WHERE job_id = ?
                        """,
                        (attempts, lease_token, lease_expires_at, now, now, job["job_id"]),
                    )
                    job.update(
                        status="running",
                        attempts=attempts,
                        lease_token=lease_token,
                        lease_expires_at=lease_expires_at,
                        started_at=now,
                        updated_at=now,
                        next_run_at=None,
                    )
                    self._conn.execute("COMMIT")
                    return job
                self._conn.execute("COMMIT")
                return None
            except sqlite3.Error as exc:
                self._rollback()
                logger.error("SQLite job claim failed: %s", exc)
                raise JobQueueUnavailable("Job queue database is unavailable.") from exc

    def complete(self, job_id: str, lease_token: Optional[str], result: Any, now: float) -> Optional[Dict[str, Any]]:
        with self._lock:
            try:
                self._conn.execute("BEGIN IMMEDIATE")
                row = self._conn.execute("SELECT * FROM jobs WHERE job_id = ?", (job_id,)).fetchone()
                if row is None:
                    self._conn.execute("COMMIT")
                    return None
                job = self._row_to_job(row)
                if job["status"] != "running" or job["lease_token"] != lease_token:
                    self._conn.execute("COMMIT")
                    return None
                self._conn.execute(
                    """
                    UPDATE jobs
                    SET status = 'completed', result = ?, finished_at = ?,
                        updated_at = ?, next_run_at = NULL, lease_token = NULL,
                        lease_expires_at = NULL, last_error = NULL
                    WHERE job_id = ?
                    """,
                    (_json_dumps(result), now, now, job_id),
                )
                self._conn.execute("COMMIT")
                job.update(
                    status="completed",
                    result=result,
                    finished_at=now,
                    updated_at=now,
                    next_run_at=None,
                    lease_token=None,
                    lease_expires_at=None,
                    last_error=None,
                )
                return job
            except sqlite3.Error as exc:
                self._rollback()
                logger.error("SQLite job completion failed: %s", exc)
                raise JobQueueUnavailable("Job queue database is unavailable.") from exc

    def fail(
        self,
        job_id: str,
        lease_token: Optional[str],
        error: str,
        now: float,
        retry_delay_seconds: Optional[float] = None,
    ) -> Optional[Dict[str, Any]]:
        with self._lock:
            try:
                self._conn.execute("BEGIN IMMEDIATE")
                row = self._conn.execute("SELECT * FROM jobs WHERE job_id = ?", (job_id,)).fetchone()
                if row is None:
                    self._conn.execute("COMMIT")
                    return None
                job = self._row_to_job(row)
                if job["status"] != "running" or job["lease_token"] != lease_token:
                    self._conn.execute("COMMIT")
                    return None
                if retry_delay_seconds is not None:
                    next_run_at = now + max(0.0, float(retry_delay_seconds))
                    self._conn.execute(
                        """
                        UPDATE jobs
                        SET status = 'retry_wait', next_run_at = ?, updated_at = ?,
                            last_error = ?, lease_token = NULL,
                            lease_expires_at = NULL, finished_at = NULL
                        WHERE job_id = ?
                        """,
                        (next_run_at, now, error, job_id),
                    )
                    job.update(
                        status="retry_wait",
                        next_run_at=next_run_at,
                        updated_at=now,
                        last_error=error,
                        lease_token=None,
                        lease_expires_at=None,
                        finished_at=None,
                    )
                else:
                    self._conn.execute(
                        """
                        UPDATE jobs
                        SET status = 'failed', finished_at = ?, updated_at = ?,
                            next_run_at = NULL, lease_token = NULL,
                            lease_expires_at = NULL, last_error = ?
                        WHERE job_id = ?
                        """,
                        (now, now, error, job_id),
                    )
                    job.update(
                        status="failed",
                        finished_at=now,
                        updated_at=now,
                        next_run_at=None,
                        lease_token=None,
                        lease_expires_at=None,
                        last_error=error,
                    )
                self._conn.execute("COMMIT")
                return job
            except sqlite3.Error as exc:
                self._rollback()
                logger.error("SQLite job failure update failed: %s", exc)
                raise JobQueueUnavailable("Job queue database is unavailable.") from exc

    def get(self, job_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            try:
                row = self._conn.execute("SELECT * FROM jobs WHERE job_id = ?", (job_id,)).fetchone()
            except sqlite3.Error as exc:
                logger.error("SQLite job lookup failed: %s", exc)
                raise JobQueueUnavailable("Job queue database is unavailable.") from exc
            return self._row_to_job(row) if row is not None else None

    def summary(self, now: float) -> Dict[str, Any]:
        counts = {status: 0 for status in JOB_STATUSES}
        updated_at: Optional[float] = None
        with self._lock:
            try:
                rows = self._conn.execute(
                    "SELECT status, COUNT(*) AS total, MAX(updated_at) AS max_updated FROM jobs GROUP BY status"
                ).fetchall()
            except sqlite3.Error as exc:
                logger.error("SQLite job summary failed: %s", exc)
                raise JobQueueUnavailable("Job queue database is unavailable.") from exc
            for row in rows:
                status = row["status"]
                if status in counts:
                    counts[status] = int(row["total"] or 0)
                max_updated = row["max_updated"]
                if isinstance(max_updated, (int, float)):
                    updated_at = max_updated if updated_at is None else max(updated_at, max_updated)
        return {
            "queued": counts["queued"],
            "running": counts["running"],
            "retrying": counts["retry_wait"],
            "completed": counts["completed"],
            "failed": counts["failed"],
            "updated_at": updated_at if updated_at is not None else now,
        }

    def list_failed(self, limit: int) -> List[Dict[str, Any]]:
        with self._lock:
            try:
                rows = self._conn.execute(
                    """
                    SELECT * FROM jobs
                    WHERE status = 'failed'
                    ORDER BY finished_at DESC, updated_at DESC
                    LIMIT ?
                    """,
                    (int(limit),),
                ).fetchall()
            except sqlite3.Error as exc:
                logger.error("SQLite failed-job listing failed: %s", exc)
                raise JobQueueUnavailable("Job queue database is unavailable.") from exc
            return [self._row_to_job(row) for row in rows]

    def prune(self, completed_before: Optional[float], failed_before: Optional[float]) -> int:
        clauses = []
        params: List[float] = []
        if completed_before is not None:
            clauses.append("(status = 'completed' AND finished_at IS NOT NULL AND finished_at < ?)")
            params.append(completed_before)
        if failed_before is not None:
            clauses.append("(status = 'failed' AND finished_at IS NOT NULL AND finished_at < ?)")
            params.append(failed_before)
        if not clauses:
            return 0
        with self._lock:
            if self._closed:
                return 0
            try:
                cursor = self._conn.execute(
                    "DELETE FROM jobs WHERE " + " OR ".join(clauses),
                    tuple(params),
                )
                return int(cursor.rowcount or 0)
            except sqlite3.Error as exc:
                logger.debug("SQLite job prune skipped: %s", exc)
                return 0

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            try:
                self._conn.close()
            except sqlite3.Error:
                pass


# ---------------------------------------------------------------------------
# Upstash / Vercel KV REST backend
# ---------------------------------------------------------------------------


class UpstashRestClient:
    """Minimal Upstash Redis REST client using JSON command bodies."""

    def __init__(
        self,
        url: str,
        token: str,
        timeout: Tuple[float, float] = (2.0, 5.0),
        session: Any = None,
    ):
        self.url = url.rstrip("/")
        self.token = token
        self.timeout = timeout
        self._session = session

    def _post(self, target_url: str, payload: Any) -> Any:
        headers = {
            "Authorization": f"Bearer {self.token}",
            "Content-Type": "application/json",
        }
        try:
            if self._session is not None:
                response = self._session.post(target_url, json=payload, headers=headers, timeout=self.timeout)
            else:
                response = requests.post(target_url, json=payload, headers=headers, timeout=self.timeout)
        except requests.RequestException as exc:
            raise JobQueueUnavailable("Job queue backend request failed.") from exc
        except Exception as exc:
            raise JobQueueUnavailable("Job queue backend request failed.") from exc
        if response.status_code >= 400:
            raise JobQueueUnavailable(f"Job queue backend returned HTTP {response.status_code}.")
        try:
            return response.json()
        except ValueError as exc:
            raise JobQueueUnavailable("Job queue backend returned invalid JSON.") from exc

    def command(self, *args: Any) -> Any:
        data = self._post(self.url, list(args))
        if isinstance(data, dict):
            if data.get("error"):
                raise JobQueueUnavailable(f"Job queue backend error: {data['error']}")
            return data.get("result")
        return data

    def pipeline(self, commands: List[List[Any]]) -> List[Any]:
        if not commands:
            return []
        data = self._post(self.url + "/pipeline", commands)
        if isinstance(data, dict) and data.get("error"):
            raise JobQueueUnavailable(f"Job queue backend error: {data['error']}")
        if not isinstance(data, list):
            raise JobQueueUnavailable("Job queue backend returned an invalid pipeline response.")
        results: List[Any] = []
        for item in data:
            if isinstance(item, dict):
                if item.get("error"):
                    raise JobQueueUnavailable(f"Job queue backend error: {item['error']}")
                results.append(item.get("result"))
            else:
                results.append(item)
        return results


class UpstashJobStore:
    """Upstash/Vercel KV store for serverless deployments.

    Job records live in individual JSON string keys. Sorted sets indexed by
    status drive atomic claim (ZREM race winner), ordering, and O(1) summary
    counts. Dedupe uses a NX-guarded mapping key with a TTL.
    """

    backend = "upstash"
    KEY_PREFIX = "songbuddy:jobs"

    def __init__(
        self,
        url: str,
        token: str,
        timeout: Tuple[float, float] = (2.0, 5.0),
        dedupe_ttl_seconds: int = JOB_DEDUPE_TTL_SECONDS,
        session: Any = None,
    ):
        self._client = UpstashRestClient(url, token, timeout=timeout, session=session)
        self.dedupe_ttl_seconds = max(60, int(dedupe_ttl_seconds))

    # -- key helpers --------------------------------------------------------

    def _job_key(self, job_id: str) -> str:
        return f"{self.KEY_PREFIX}:job:{job_id}"

    def _dedupe_key(self, dedupe_hash: str) -> str:
        return f"{self.KEY_PREFIX}:dedupe:{dedupe_hash}"

    def _index_key(self, name: str) -> str:
        return f"{self.KEY_PREFIX}:idx:{name}"

    @property
    def _queued_key(self) -> str:
        return self._index_key("queued")

    @property
    def _retrying_key(self) -> str:
        return self._index_key("retrying")

    @property
    def _running_key(self) -> str:
        return self._index_key("running")

    @property
    def _completed_key(self) -> str:
        return self._index_key("completed")

    @property
    def _failed_key(self) -> str:
        return self._index_key("failed")

    def _index_for_set_name(self, name: str) -> str:
        return self._index_key(name)

    def _get(self, job_id: Any) -> Optional[Dict[str, Any]]:
        if not is_valid_job_id(job_id):
            return None
        raw = self._client.command("GET", self._job_key(job_id))
        job = _decode_job(raw)
        if job is None or job.get("job_id") != job_id:
            return None
        return job

    @staticmethod
    def _blocks_dedupe(existing: Dict[str, Any], now: float, dedupe_window_seconds: float) -> bool:
        status = existing.get("status")
        if status in ACTIVE_STATUSES:
            return True
        if status == "completed":
            finished_at = existing.get("finished_at")
            if isinstance(finished_at, (int, float)):
                return finished_at >= now - max(0.0, dedupe_window_seconds)
        return False

    def enqueue(self, job: Dict[str, Any], dedupe_window_seconds: float, now: float) -> Tuple[Dict[str, Any], bool]:
        normalized = _normalize_job(job)
        dedupe_hash = normalized.get("dedupe_hash")
        if dedupe_hash:
            dedupe_key = self._dedupe_key(dedupe_hash)
            claimed_mapping = False
            for _ in range(3):
                existing_id = self._client.command("GET", dedupe_key)
                if existing_id:
                    existing = self._get(existing_id)
                    if existing and self._blocks_dedupe(existing, now, dedupe_window_seconds):
                        return existing, True
                    # Failed, old completed, or dangling mapping: replace it.
                    self._client.command(
                        "SET", dedupe_key, normalized["job_id"], "EX", self.dedupe_ttl_seconds
                    )
                    claimed_mapping = True
                    break
                set_result = self._client.command(
                    "SET", dedupe_key, normalized["job_id"], "NX", "EX", self.dedupe_ttl_seconds
                )
                if set_result:
                    claimed_mapping = True
                    break
            if not claimed_mapping:
                existing_id = self._client.command("GET", dedupe_key)
                existing = self._get(existing_id)
                if existing and self._blocks_dedupe(existing, now, dedupe_window_seconds):
                    return existing, True
                self._client.command(
                    "SET", dedupe_key, normalized["job_id"], "EX", self.dedupe_ttl_seconds
                )

        self._client.pipeline(
            [
                ["SET", self._job_key(normalized["job_id"]), _json_dumps(normalized)],
                [
                    "ZADD",
                    self._queued_key,
                    float(normalized["next_run_at"] if normalized["next_run_at"] is not None else now),
                    normalized["job_id"],
                ],
            ]
        )
        return normalized, False

    def _mark_failed_after_claim(self, job: Dict[str, Any], error: str, now: float) -> Dict[str, Any]:
        updated = dict(job)
        updated.update(
            status="failed",
            finished_at=now,
            updated_at=now,
            next_run_at=None,
            lease_token=None,
            lease_expires_at=None,
            last_error=error,
        )
        self._client.pipeline(
            [
                ["SET", self._job_key(updated["job_id"]), _json_dumps(updated)],
                ["ZADD", self._failed_key, float(now), updated["job_id"]],
            ]
        )
        return updated

    def claim_due(self, now: float, lease_seconds: float) -> Optional[Dict[str, Any]]:
        for _ in range(10):
            candidates = self._client.pipeline(
                [
                    ["ZRANGEBYSCORE", self._queued_key, "-inf", now, "LIMIT", 0, 1],
                    ["ZRANGEBYSCORE", self._retrying_key, "-inf", now, "LIMIT", 0, 1],
                    ["ZRANGEBYSCORE", self._running_key, "-inf", now, "LIMIT", 0, 1],
                ]
            )
            picked: Optional[Tuple[str, str]] = None
            for index, name in enumerate(("queued", "retrying", "running")):
                items = candidates[index] if index < len(candidates) else None
                if items:
                    picked = (name, str(items[0]))
                    break
            if picked is None:
                return None

            set_name, job_id = picked
            index_key = self._index_for_set_name(set_name)
            removed = self._client.command("ZREM", index_key, job_id)
            try:
                removed_count = int(removed or 0)
            except (TypeError, ValueError):
                removed_count = 0
            if removed_count <= 0:
                continue

            job = self._get(job_id)
            if job is None:
                continue
            expected_status = "running" if set_name == "running" else ("retry_wait" if set_name == "retrying" else "queued")
            if job.get("status") != expected_status:
                continue

            stale = set_name == "running"
            if job["attempts"] >= job["max_attempts"]:
                error = (
                    "Worker lease expired before completion."
                    if stale
                    else "Maximum attempts reached before execution."
                )
                self._mark_failed_after_claim(job, error, now)
                continue

            lease_token = uuid.uuid4().hex
            attempts = job["attempts"] + 1
            lease_expires_at = now + lease_seconds
            updated = dict(job)
            updated.update(
                status="running",
                attempts=attempts,
                lease_token=lease_token,
                lease_expires_at=lease_expires_at,
                started_at=now,
                updated_at=now,
                next_run_at=None,
            )
            self._client.pipeline(
                [
                    ["SET", self._job_key(job_id), _json_dumps(updated)],
                    ["ZADD", self._running_key, float(lease_expires_at), job_id],
                ]
            )
            return updated
        return None

    def complete(self, job_id: str, lease_token: Optional[str], result: Any, now: float) -> Optional[Dict[str, Any]]:
        job = self._get(job_id)
        if job is None or job.get("status") != "running" or job.get("lease_token") != lease_token:
            return None
        updated = dict(job)
        updated.update(
            status="completed",
            result=result,
            finished_at=now,
            updated_at=now,
            next_run_at=None,
            lease_token=None,
            lease_expires_at=None,
            last_error=None,
        )
        self._client.pipeline(
            [
                ["SET", self._job_key(job_id), _json_dumps(updated)],
                ["ZREM", self._running_key, job_id],
                ["ZADD", self._completed_key, float(now), job_id],
            ]
        )
        return updated

    def fail(
        self,
        job_id: str,
        lease_token: Optional[str],
        error: str,
        now: float,
        retry_delay_seconds: Optional[float] = None,
    ) -> Optional[Dict[str, Any]]:
        job = self._get(job_id)
        if job is None or job.get("status") != "running" or job.get("lease_token") != lease_token:
            return None
        updated = dict(job)
        if retry_delay_seconds is not None:
            next_run_at = now + max(0.0, float(retry_delay_seconds))
            updated.update(
                status="retry_wait",
                next_run_at=next_run_at,
                updated_at=now,
                last_error=error,
                lease_token=None,
                lease_expires_at=None,
                finished_at=None,
            )
            self._client.pipeline(
                [
                    ["SET", self._job_key(job_id), _json_dumps(updated)],
                    ["ZREM", self._running_key, job_id],
                    ["ZADD", self._retrying_key, float(next_run_at), job_id],
                ]
            )
        else:
            updated.update(
                status="failed",
                finished_at=now,
                updated_at=now,
                next_run_at=None,
                lease_token=None,
                lease_expires_at=None,
                last_error=error,
            )
            self._client.pipeline(
                [
                    ["SET", self._job_key(job_id), _json_dumps(updated)],
                    ["ZREM", self._running_key, job_id],
                    ["ZADD", self._failed_key, float(now), job_id],
                ]
            )
        return updated

    def get(self, job_id: str) -> Optional[Dict[str, Any]]:
        return self._get(job_id)

    def summary(self, now: float) -> Dict[str, Any]:
        results = self._client.pipeline(
            [
                ["ZCARD", self._queued_key],
                ["ZCARD", self._retrying_key],
                ["ZCARD", self._running_key],
                ["ZCARD", self._completed_key],
                ["ZCARD", self._failed_key],
            ]
        )
        values = []
        for item in results[:5]:
            try:
                values.append(int(item or 0))
            except (TypeError, ValueError):
                values.append(0)
        while len(values) < 5:
            values.append(0)
        return {
            "queued": values[0],
            "retrying": values[1],
            "running": values[2],
            "completed": values[3],
            "failed": values[4],
            "updated_at": now,
        }

    def list_failed(self, limit: int) -> List[Dict[str, Any]]:
        count = max(1, int(limit))
        ids = self._client.command("ZREVRANGE", self._failed_key, 0, count - 1) or []
        if not isinstance(ids, list) or not ids:
            return []
        valid_ids = [str(job_id) for job_id in ids if is_valid_job_id(str(job_id))]
        if not valid_ids:
            return []
        keys = [self._job_key(job_id) for job_id in valid_ids]
        raws = self._client.command("MGET", *keys)
        if not isinstance(raws, list):
            return []
        jobs: List[Dict[str, Any]] = []
        for raw in raws:
            job = _decode_job(raw)
            if job is not None:
                jobs.append(job)
        return jobs

    def prune(self, completed_before: Optional[float], failed_before: Optional[float]) -> int:
        total_removed = 0
        targets = []
        if completed_before is not None:
            targets.append(("completed", completed_before))
        if failed_before is not None:
            targets.append(("failed", failed_before))
        for name, cutoff in targets:
            index_key = self._index_key(name)
            ids = self._client.command("ZRANGEBYSCORE", index_key, "-inf", cutoff, "LIMIT", 0, 100) or []
            if not isinstance(ids, list) or not ids:
                continue
            commands: List[List[Any]] = []
            for job_id in ids:
                commands.append(["DEL", self._job_key(str(job_id))])
                commands.append(["ZREM", index_key, str(job_id)])
            if commands:
                self._client.pipeline(commands)
                total_removed += len(ids)
        return total_removed

    def close(self) -> None:
        session = getattr(self._client, "_session", None)
        if session is not None and hasattr(session, "close"):
            try:
                session.close()
            except Exception:
                pass


# ---------------------------------------------------------------------------
# Queue engine
# ---------------------------------------------------------------------------


class JobQueue:
    """Retry/backoff, lease-based duplicate-run protection, and worker loop."""

    def __init__(
        self,
        store: Any,
        *,
        backend: str,
        handlers: Optional[Dict[str, Callable[[Dict[str, Any], Dict[str, Any]], Any]]] = None,
        max_attempts: int = 3,
        retry_base_seconds: float = 30.0,
        retry_max_seconds: float = 3600.0,
        lease_seconds: float = 300.0,
        dedupe_window_seconds: float = 600.0,
        completed_retention_seconds: float = 24 * 3600.0,
        failed_retention_seconds: float = 30 * 24 * 3600.0,
        prune_interval_seconds: float = 300.0,
        process_batch: int = 5,
        worker_batch: int = 5,
        worker_poll_seconds: float = 2.0,
        max_result_bytes: int = JOB_MAX_RESULT_BYTES,
        max_error_chars: int = JOB_MAX_ERROR_CHARS,
        local_worker: Optional[bool] = None,
        clock: Optional[Callable[[], float]] = None,
    ):
        self._store = store
        self.backend = backend
        self._handlers: Dict[str, Callable[[Dict[str, Any], Dict[str, Any]], Any]] = dict(handlers or {})
        self.max_attempts = max(1, int(max_attempts))
        self.retry_base_seconds = max(0.0, float(retry_base_seconds))
        self.retry_max_seconds = max(self.retry_base_seconds, float(retry_max_seconds))
        self.lease_seconds = max(1.0, float(lease_seconds))
        self.dedupe_window_seconds = max(0.0, float(dedupe_window_seconds))
        self.completed_retention_seconds = max(0.0, float(completed_retention_seconds))
        self.failed_retention_seconds = max(0.0, float(failed_retention_seconds))
        self.prune_interval_seconds = max(0.0, float(prune_interval_seconds))
        self.process_batch = min(20, max(1, int(process_batch)))
        self.worker_batch = min(20, max(1, int(worker_batch)))
        self.worker_poll_seconds = max(0.05, float(worker_poll_seconds))
        self.max_result_bytes = max(256, int(max_result_bytes))
        self.max_error_chars = max(64, int(max_error_chars))
        self.local_worker = local_worker
        self._clock = clock or time.time
        self._prune_lock = threading.Lock()
        self._last_prune_at: Optional[float] = None
        self._worker_lock = threading.Lock()
        self._worker_thread: Optional[threading.Thread] = None
        self._worker_stop = threading.Event()
        self._closed = False

    # -- setup --------------------------------------------------------------

    def register_handler(self, job_type: str, handler: Callable[[Dict[str, Any], Dict[str, Any]], Any]) -> None:
        if not isinstance(job_type, str) or not job_type.strip():
            raise ValueError("Job type must be a non-empty string.")
        if not callable(handler):
            raise TypeError("Job handler must be callable.")
        self._handlers[job_type] = handler

    @property
    def handler_types(self) -> Tuple[str, ...]:
        return tuple(sorted(self._handlers))

    def _now(self) -> float:
        return float(self._clock())

    # -- public operations --------------------------------------------------

    def enqueue(
        self,
        job_type: str,
        payload: Dict[str, Any],
        *,
        owner_id: Optional[str] = None,
        dedupe_key: Optional[str] = None,
        max_attempts: Optional[int] = None,
    ) -> Tuple[Dict[str, Any], bool]:
        if not isinstance(job_type, str) or job_type not in self._handlers:
            raise UnknownJobTypeError(f"Unknown job type: {job_type}")
        if not isinstance(payload, dict):
            raise JobQueueError("Job payload must be a JSON object.")
        try:
            payload_copy = json.loads(json.dumps(payload, allow_nan=False))
        except (TypeError, ValueError) as exc:
            raise JobQueueError("Job payload must be JSON serializable.") from exc
        if dedupe_key is not None and not isinstance(dedupe_key, str):
            raise JobQueueError("Dedupe key must be a string.")
        dedupe_hash = hashlib.sha256(dedupe_key.encode("utf-8")).hexdigest() if dedupe_key else None
        attempts_limit = self.max_attempts if max_attempts is None else max(1, int(max_attempts))
        now = self._now()
        job = {
            "job_id": uuid.uuid4().hex,
            "type": job_type,
            "payload": payload_copy,
            "status": "queued",
            "attempts": 0,
            "max_attempts": attempts_limit,
            "owner_id": owner_id if isinstance(owner_id, str) and owner_id else None,
            "dedupe_hash": dedupe_hash,
            "created_at": now,
            "updated_at": now,
            "next_run_at": now,
            "started_at": None,
            "finished_at": None,
            "lease_token": None,
            "lease_expires_at": None,
            "result": None,
            "last_error": None,
        }
        stored, duplicate = self._store.enqueue(job, self.dedupe_window_seconds, now)
        if not duplicate:
            self._maybe_prune(now)
        return _normalize_job(stored), duplicate

    def get(self, job_id: str) -> Optional[Dict[str, Any]]:
        if not is_valid_job_id(job_id):
            return None
        job = self._store.get(job_id)
        return _normalize_job(job) if job is not None else None

    def summary(self) -> Dict[str, Any]:
        now = self._now()
        raw = self._store.summary(now)
        queued = int(raw.get("queued") or 0)
        running = int(raw.get("running") or 0)
        retrying = int(raw.get("retrying") or 0)
        completed = int(raw.get("completed") or 0)
        failed = int(raw.get("failed") or 0)
        active = queued + running + retrying
        updated_at = raw.get("updated_at")
        if not isinstance(updated_at, (int, float)):
            updated_at = now
        return {
            "status": "active" if active > 0 else "idle",
            "backend": self.backend,
            "queued": queued,
            "running": running,
            "retrying": retrying,
            "completed": completed,
            "failed": failed,
            "active": active,
            "updated_at": updated_at,
        }

    def list_failed(self, limit: int = 50) -> List[Dict[str, Any]]:
        capped = min(200, max(1, int(limit)))
        jobs = self._store.list_failed(capped)
        return [failed_job_view(job) for job in jobs]

    def process_due(self, limit: Optional[int] = None) -> Dict[str, Any]:
        batch = self.process_batch if limit is None else min(20, max(1, int(limit)))
        report: Dict[str, Any] = {
            "processed": 0,
            "succeeded": 0,
            "retried": 0,
            "failed": 0,
            "lease_lost": 0,
            "jobs": [],
        }
        for _ in range(batch):
            claimed = self._store.claim_due(self._now(), self.lease_seconds)
            if claimed is None:
                break
            outcome = self._execute_claimed(claimed)
            report["processed"] += 1
            category = outcome.pop("outcome", "failed")
            report[category] = int(report.get(category, 0)) + 1
            report["jobs"].append(outcome)
        return report

    # -- execution helpers --------------------------------------------------

    def _execute_claimed(self, claimed: Dict[str, Any]) -> Dict[str, Any]:
        job_id = claimed.get("job_id")
        job_type = claimed.get("type")
        attempts = int(claimed.get("attempts") or 1)
        max_attempts = int(claimed.get("max_attempts") or 1)
        base = {"job_id": job_id, "type": job_type, "attempts": attempts, "max_attempts": max_attempts}
        handler = self._handlers.get(job_type)
        if handler is None:
            return self._record_failure(
                claimed,
                f"No handler registered for job type '{job_type}'.",
                permanent=True,
            )
        payload = claimed.get("payload") if isinstance(claimed.get("payload"), dict) else {}
        context = {
            "job_id": job_id,
            "type": job_type,
            "owner_id": claimed.get("owner_id"),
            "attempts": attempts,
            "max_attempts": max_attempts,
        }
        try:
            result = handler(payload, context)
        except JobPermanentError as exc:
            logger.warning("Job %s (%s) permanently failed: %s", job_id, job_type, exc)
            return self._record_failure(claimed, self._format_error(exc, permanent=True), permanent=True)
        except Exception as exc:
            logger.warning("Job %s (%s) attempt %s failed: %s", job_id, job_type, attempts, exc)
            return self._record_failure(claimed, self._format_error(exc), permanent=False)

        now = self._now()
        stored_result = self._normalize_result(result)
        completed = self._store.complete(job_id, claimed.get("lease_token"), stored_result, now)
        if completed is None:
            logger.warning("Job %s completion rejected because its lease was lost.", job_id)
            return {**base, "status": "lease_lost", "outcome": "lease_lost"}
        self._maybe_prune(now)
        return {**base, "status": "completed", "outcome": "succeeded"}

    def _record_failure(self, claimed: Dict[str, Any], error: str, *, permanent: bool) -> Dict[str, Any]:
        attempts = int(claimed.get("attempts") or 1)
        max_attempts = int(claimed.get("max_attempts") or 1)
        base = {
            "job_id": claimed.get("job_id"),
            "type": claimed.get("type"),
            "attempts": attempts,
            "max_attempts": max_attempts,
        }
        can_retry = (not permanent) and attempts < max_attempts
        retry_delay = self._backoff_delay(attempts) if can_retry else None
        now = self._now()
        updated = self._store.fail(
            claimed.get("job_id"),
            claimed.get("lease_token"),
            error,
            now,
            retry_delay_seconds=retry_delay,
        )
        if updated is None:
            logger.warning("Job %s failure update rejected because its lease was lost.", claimed.get("job_id"))
            return {**base, "status": "lease_lost", "outcome": "lease_lost"}
        if can_retry:
            return {**base, "status": "retry_wait", "error": error, "outcome": "retried"}
        return {**base, "status": "failed", "error": error, "outcome": "failed"}

    def _backoff_delay(self, attempts: int) -> float:
        exponent = min(max(0, attempts - 1), 20)
        try:
            delay = self.retry_base_seconds * (2 ** exponent)
        except OverflowError:
            delay = self.retry_max_seconds
        return min(delay, self.retry_max_seconds)

    def _format_error(self, exc: Exception, *, permanent: bool = False) -> str:
        message = str(exc).strip()
        if permanent:
            text = message or exc.__class__.__name__
        else:
            text = f"{exc.__class__.__name__}: {message}" if message else exc.__class__.__name__
        return text[: self.max_error_chars]

    def _normalize_result(self, result: Any) -> Dict[str, Any]:
        if result is None:
            normalized: Any = {}
        elif isinstance(result, dict):
            normalized = result
        else:
            normalized = {"result": result}
        try:
            encoded = json.dumps(normalized, allow_nan=False, ensure_ascii=False, default=str)
            decoded = json.loads(encoded)
        except (TypeError, ValueError):
            normalized = {"result": str(result)}
            encoded = _json_dumps(normalized)
            decoded = json.loads(encoded)
        if len(encoded.encode("utf-8")) > self.max_result_bytes:
            return {"truncated": True, "message": "Job result exceeded the storage limit."}
        return decoded if isinstance(decoded, dict) else {"result": decoded}

    def _maybe_prune(self, now: float) -> None:
        if self.completed_retention_seconds <= 0 and self.failed_retention_seconds <= 0:
            return
        with self._prune_lock:
            if self._last_prune_at is not None and now - self._last_prune_at < self.prune_interval_seconds:
                return
            self._last_prune_at = now
        completed_before = (
            now - self.completed_retention_seconds if self.completed_retention_seconds > 0 else None
        )
        failed_before = now - self.failed_retention_seconds if self.failed_retention_seconds > 0 else None
        try:
            self._store.prune(completed_before, failed_before)
        except Exception as exc:
            logger.debug("Job queue prune failed: %s", exc)

    # -- local worker -------------------------------------------------------

    def should_start_local_worker(self) -> bool:
        if self.local_worker is not None:
            return bool(self.local_worker)
        return self.backend == "sqlite"

    def worker_running(self) -> bool:
        thread = self._worker_thread
        return bool(thread is not None and thread.is_alive())

    def start_worker(self, poll_interval: Optional[float] = None, batch: Optional[int] = None) -> bool:
        with self._worker_lock:
            if self._worker_thread is not None and self._worker_thread.is_alive():
                return False
            interval = self.worker_poll_seconds if poll_interval is None else max(0.05, float(poll_interval))
            batch_size = self.worker_batch if batch is None else min(20, max(1, int(batch)))
            self._worker_stop = threading.Event()
            stop_event = self._worker_stop

            def _loop() -> None:
                while not stop_event.is_set():
                    processed = 0
                    try:
                        report = self.process_due(limit=batch_size)
                        processed = int(report.get("processed") or 0)
                    except Exception as exc:
                        logger.warning("Background job worker iteration failed: %s", exc)
                    if processed >= batch_size and not stop_event.is_set():
                        continue
                    stop_event.wait(interval)

            thread = threading.Thread(target=_loop, name="songbuddy-job-worker", daemon=True)
            self._worker_thread = thread
            thread.start()
            return True

    def stop_worker(self, timeout: float = 5.0) -> None:
        with self._worker_lock:
            thread = self._worker_thread
            self._worker_stop.set()
            self._worker_thread = None
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=timeout)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self.stop_worker()
        close = getattr(self._store, "close", None)
        if callable(close):
            try:
                close()
            except Exception:
                pass


# ---------------------------------------------------------------------------
# Views (strip payloads and internal fields from API responses)
# ---------------------------------------------------------------------------


def job_status_view(job: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "job_id": job.get("job_id"),
        "type": job.get("type"),
        "status": job.get("status"),
        "attempts": int(job.get("attempts") or 0),
        "max_attempts": int(job.get("max_attempts") or 1),
        "created_at": job.get("created_at"),
        "updated_at": job.get("updated_at"),
        "started_at": job.get("started_at"),
        "finished_at": job.get("finished_at"),
        "next_run_at": job.get("next_run_at"),
        "result": job.get("result"),
        "last_error": job.get("last_error"),
    }


def failed_job_view(job: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "job_id": job.get("job_id"),
        "type": job.get("type"),
        "status": job.get("status"),
        "attempts": int(job.get("attempts") or 0),
        "max_attempts": int(job.get("max_attempts") or 1),
        "created_at": job.get("created_at"),
        "updated_at": job.get("updated_at"),
        "finished_at": job.get("finished_at"),
        "last_error": job.get("last_error"),
    }


# ---------------------------------------------------------------------------
# Environment-configured singleton
# ---------------------------------------------------------------------------

_queue_lock = threading.Lock()
_queue_singleton: Optional[JobQueue] = None
_queue_signature: Optional[Tuple[Any, ...]] = None


def _resolve_upstash_config() -> Tuple[Optional[str], Optional[str]]:
    url = (os.getenv("KV_REST_API_URL") or os.getenv("UPSTASH_REDIS_REST_URL") or "").strip()
    token = (os.getenv("KV_REST_API_TOKEN") or os.getenv("UPSTASH_REDIS_REST_TOKEN") or "").strip()
    if not url or not token:
        return None, None
    return url.rstrip("/"), token


def _load_queue_settings() -> Dict[str, Any]:
    """Reads queue configuration from the environment and resolves the backend."""
    raw_backend = (os.getenv("JOB_QUEUE_BACKEND") or "auto").strip().lower() or "auto"
    if raw_backend not in JOB_BACKENDS:
        raise JobQueueUnavailable(f"Unsupported JOB_QUEUE_BACKEND value: {raw_backend!r}.")
    if raw_backend == "auto":
        is_vercel = (os.getenv("VERCEL") or "").strip().lower() not in ("", "0", "false", "no", "off")
        backend = "upstash" if is_vercel else "sqlite"
    else:
        backend = raw_backend

    settings: Dict[str, Any] = {
        "backend": backend,
        "max_attempts": _env_int("JOB_MAX_ATTEMPTS", 3, minimum=1, maximum=20),
        "retry_base_seconds": _env_float("JOB_RETRY_BASE_SECONDS", 30.0, minimum=0.0),
        "retry_max_seconds": _env_float("JOB_RETRY_MAX_SECONDS", 3600.0, minimum=0.0),
        "lease_seconds": _env_float("JOB_LEASE_SECONDS", 300.0, minimum=1.0),
        "dedupe_window_seconds": _env_float("JOB_DEDUPE_WINDOW_SECONDS", 600.0, minimum=0.0),
        "completed_retention_seconds": _env_float("JOB_COMPLETED_RETENTION_SECONDS", 24 * 3600.0, minimum=0.0),
        "failed_retention_seconds": _env_float("JOB_FAILED_RETENTION_SECONDS", 30 * 24 * 3600.0, minimum=0.0),
        "process_batch": _env_int("JOB_PROCESS_BATCH", 5, minimum=1, maximum=20),
        "worker_batch": _env_int("JOB_WORKER_BATCH", 5, minimum=1, maximum=20),
        "worker_poll_seconds": _env_float("JOB_WORKER_POLL_SECONDS", 2.0, minimum=0.05),
        "local_worker": _env_optional_bool("JOB_LOCAL_WORKER"),
    }

    if backend == "sqlite":
        db_path = (os.getenv("JOB_QUEUE_DB_PATH") or "").strip()
        if not db_path:
            db_path = str(Path(__file__).resolve().parent / "job_queue.db")
        settings["db_path"] = db_path
    else:
        url, token = _resolve_upstash_config()
        if not url or not token:
            raise JobQueueUnavailable(
                "Upstash/Vercel KV is not configured for the job queue "
                "(set KV_REST_API_URL and KV_REST_API_TOKEN)."
            )
        settings["upstash_url"] = url
        settings["upstash_token"] = token
    return settings


def _queue_signature_for(settings: Dict[str, Any]) -> Tuple[Any, ...]:
    parts: List[Any] = [
        settings["backend"],
        settings["max_attempts"],
        settings["retry_base_seconds"],
        settings["retry_max_seconds"],
        settings["lease_seconds"],
        settings["dedupe_window_seconds"],
        settings["completed_retention_seconds"],
        settings["failed_retention_seconds"],
        settings["process_batch"],
        settings["worker_batch"],
        settings["worker_poll_seconds"],
        settings["local_worker"],
    ]
    if settings["backend"] == "sqlite":
        parts.extend(["sqlite", settings["db_path"]])
    else:
        token = settings["upstash_token"]
        parts.extend(["upstash", settings["upstash_url"], hashlib.sha256(token.encode("utf-8")).hexdigest()])
    return tuple(parts)


def _build_queue(settings: Dict[str, Any]) -> JobQueue:
    if settings["backend"] == "sqlite":
        store: Any = SQLiteJobStore(settings["db_path"])
    else:
        store = UpstashJobStore(
            settings["upstash_url"],
            settings["upstash_token"],
            dedupe_ttl_seconds=JOB_DEDUPE_TTL_SECONDS,
        )
    from job_handlers import get_builtin_handlers

    return JobQueue(
        store,
        backend=settings["backend"],
        handlers=get_builtin_handlers(),
        max_attempts=settings["max_attempts"],
        retry_base_seconds=settings["retry_base_seconds"],
        retry_max_seconds=settings["retry_max_seconds"],
        lease_seconds=settings["lease_seconds"],
        dedupe_window_seconds=settings["dedupe_window_seconds"],
        completed_retention_seconds=settings["completed_retention_seconds"],
        failed_retention_seconds=settings["failed_retention_seconds"],
        process_batch=settings["process_batch"],
        worker_batch=settings["worker_batch"],
        worker_poll_seconds=settings["worker_poll_seconds"],
        local_worker=settings["local_worker"],
    )


def get_job_queue() -> JobQueue:
    """Returns the env-configured JobQueue singleton, rebuilding if config changed."""
    global _queue_singleton, _queue_signature
    with _queue_lock:
        settings = _load_queue_settings()
        signature = _queue_signature_for(settings)
        if _queue_singleton is not None and signature == _queue_signature:
            return _queue_singleton
        old_queue = _queue_singleton
        _queue_singleton = None
        _queue_signature = None
        try:
            queue = _build_queue(settings)
        finally:
            if old_queue is not None:
                old_queue.close()
        _queue_singleton = queue
        _queue_signature = signature
        return queue


def reset_job_queue() -> None:
    """Closes and clears the singleton (used by tests)."""
    global _queue_singleton, _queue_signature
    with _queue_lock:
        old_queue = _queue_singleton
        _queue_singleton = None
        _queue_signature = None
    if old_queue is not None:
        old_queue.close()
