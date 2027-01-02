"""Integration tests for background job queue API routes and UI contract."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

import server
from auth import auth_manager
from job_queue import JobPermanentError, JobQueueUnavailable

ROOT = Path(__file__).resolve().parent.parent
PUBLIC = ROOT / "public"
OPERATOR_SECRET = "operator-secret-0123456789abcdef-0123456789"
CRON_SECRET = "cron-secret-fedcba9876543210-fedcba9876543210"
OPERATOR_ERROR = {"error": "Operator authorization required."}
SUMMARY_KEYS = {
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
JOB_STATUS_KEYS = {
    "job_id",
    "type",
    "status",
    "attempts",
    "max_attempts",
    "created_at",
    "updated_at",
    "started_at",
    "finished_at",
    "next_run_at",
    "result",
    "last_error",
}
FAILED_JOB_KEYS = {
    "job_id",
    "type",
    "status",
    "attempts",
    "max_attempts",
    "created_at",
    "updated_at",
    "finished_at",
    "last_error",
}


def _json_request(client, method, path, body=None, headers=None):
    hdrs = dict(headers or {})
    if body is not None and "Content-Type" not in hdrs:
        hdrs["Content-Type"] = "application/json"
    client.request(method, path, body=body, headers=hdrs)
    resp = client.getresponse()
    raw = resp.read()
    data = json.loads(raw.decode("utf-8")) if raw else None
    return resp.status, resp.headers, data


def _jwt_headers(user_id: str) -> dict:
    token = auth_manager.create_access_token(user_id=user_id, scopes=["read", "stream"])
    return {"Authorization": f"Bearer {token}"}


def _assert_operator_denied(status, headers, data):
    assert status == 403
    assert data == OPERATOR_ERROR
    assert headers.get("WWW-Authenticate") is None
    assert headers.get("Content-Type", "").startswith("application/json")


# ---------------------------------------------------------------------------
# Processor authentication and validation
# ---------------------------------------------------------------------------


@pytest.mark.integration
def test_jobs_process_requires_operator_or_cron_secret(client, monkeypatch):
    monkeypatch.setenv("OPERATOR_SECRET", OPERATOR_SECRET)
    monkeypatch.setenv("CRON_SECRET", CRON_SECRET)
    jwt_headers = _jwt_headers("jwt-user")
    operator_headers = {"X-Operator-Secret": OPERATOR_SECRET}
    cron_headers = {"Authorization": f"Bearer {CRON_SECRET}"}

    unauthorized = [
        ("GET", None, None),
        ("POST", "{}", None),
        ("GET", None, {"X-Operator-Secret": "wrong-" + "x" * 40}),
        ("POST", "{}", {"X-Operator-Secret": CRON_SECRET}),
        ("GET", None, {"Authorization": f"Bearer {OPERATOR_SECRET}"}),
        ("GET", None, {"Authorization": f"Bearer {CRON_SECRET}x"}),
        ("GET", None, {"Authorization": "Bearer not-a-jwt"}),
        ("GET", None, jwt_headers),
        ("POST", "{}", jwt_headers),
    ]
    for method, body, headers in unauthorized:
        status, resp_headers, data = _json_request(
            client, method, "/api/jobs/process", body=body, headers=headers
        )
        _assert_operator_denied(status, resp_headers, data)

    # Configured secrets shorter than 32 characters are rejected even when they match.
    monkeypatch.setenv("OPERATOR_SECRET", "short-operator-secret")
    status, headers, data = _json_request(
        client,
        "GET",
        "/api/jobs/process",
        headers={"X-Operator-Secret": "short-operator-secret"},
    )
    _assert_operator_denied(status, headers, data)
    monkeypatch.setenv("OPERATOR_SECRET", OPERATOR_SECRET)

    monkeypatch.setenv("CRON_SECRET", "short-cron-secret")
    status, headers, data = _json_request(
        client,
        "GET",
        "/api/jobs/process",
        headers={"Authorization": "Bearer short-cron-secret"},
    )
    _assert_operator_denied(status, headers, data)
    monkeypatch.setenv("CRON_SECRET", CRON_SECRET)

    # Valid operator secret and valid cron bearer both authenticate GET and POST.
    for method, body, headers in (
        ("GET", None, operator_headers),
        ("POST", "{}", operator_headers),
        ("GET", None, cron_headers),
        ("POST", json.dumps({"limit": 1}), cron_headers),
    ):
        status, _, data = _json_request(
            client, method, "/api/jobs/process", body=body, headers=headers
        )
        assert status == 200, (method, headers)
        assert set(data) == {
            "processed",
            "succeeded",
            "retried",
            "failed",
            "lease_lost",
            "jobs",
            "summary",
        }
        assert data["processed"] == 0
        assert set(data["summary"]) == SUMMARY_KEYS
        assert data["summary"]["backend"] == "sqlite"

    # Strict limit validation on query strings and JSON bodies.
    for path in (
        "/api/jobs/process?limit=0",
        "/api/jobs/process?limit=21",
        "/api/jobs/process?limit=-1",
        "/api/jobs/process?limit=abc",
        "/api/jobs/process?limit=",
    ):
        status, _, data = _json_request(client, "GET", path, headers=operator_headers)
        assert status == 400, path
        assert "limit" in data["error"]

    for body in (
        {"limit": 0},
        {"limit": 21},
        {"limit": "5"},
        {"limit": True},
        {"limit": 1.5},
        {"limit": None},
    ):
        status, _, data = _json_request(
            client,
            "POST",
            "/api/jobs/process",
            body=json.dumps(body),
            headers=operator_headers,
        )
        assert status == 400, body
        assert "limit" in data["error"]

    status, _, data = _json_request(
        client, "GET", "/api/jobs/process?limit=1", headers=cron_headers
    )
    assert status == 200 and data["summary"]["status"] == "idle"


@pytest.mark.integration
def test_unset_processor_secrets_deny_access(client, monkeypatch):
    monkeypatch.delenv("OPERATOR_SECRET", raising=False)
    monkeypatch.delenv("CRON_SECRET", raising=False)
    for headers in (
        None,
        {"X-Operator-Secret": OPERATOR_SECRET},
        {"Authorization": f"Bearer {CRON_SECRET}"},
        _jwt_headers("another-user"),
    ):
        status, resp_headers, data = _json_request(
            client, "GET", "/api/jobs/process", headers=headers
        )
        _assert_operator_denied(status, resp_headers, data)


# ---------------------------------------------------------------------------
# Public summary and operator failed-job log
# ---------------------------------------------------------------------------


@pytest.mark.integration
def test_public_job_summary_shape_without_auth(client):
    status, headers, data = _json_request(client, "GET", "/api/jobs/summary")
    assert status == 200
    assert headers.get("Content-Type", "").startswith("application/json")
    assert set(data) == SUMMARY_KEYS
    assert data["status"] == "idle"
    assert data["backend"] == "sqlite"
    for key in ("queued", "running", "retrying", "completed", "failed", "active"):
        assert data[key] == 0, key
    assert isinstance(data["updated_at"], (int, float))


@pytest.mark.integration
def test_failed_jobs_endpoint_requires_operator_secret(client, monkeypatch):
    monkeypatch.setenv("OPERATOR_SECRET", OPERATOR_SECRET)
    jwt_headers = _jwt_headers("not-an-operator")

    for headers in (
        None,
        jwt_headers,
        {"X-Operator-Secret": "wrong-" + "y" * 40},
    ):
        status, resp_headers, data = _json_request(
            client, "GET", "/api/jobs/failed", headers=headers
        )
        _assert_operator_denied(status, resp_headers, data)

    status, headers, data = _json_request(
        client, "GET", "/api/jobs/failed", headers={"X-Operator-Secret": OPERATOR_SECRET}
    )
    assert status == 200
    assert data == {"jobs": [], "count": 0, "limit": 50, "backend": "sqlite"}

    for limit in ("0", "201", "-1", "abc", ""):
        status, _, data = _json_request(
            client,
            "GET",
            f"/api/jobs/failed?limit={limit}",
            headers={"X-Operator-Secret": OPERATOR_SECRET},
        )
        assert status == 400, limit
        assert "limit" in data["error"]

    # A too-short configured operator secret denies even an exact match.
    monkeypatch.setenv("OPERATOR_SECRET", "short-operator-secret")
    status, resp_headers, data = _json_request(
        client,
        "GET",
        "/api/jobs/failed",
        headers={"X-Operator-Secret": "short-operator-secret"},
    )
    _assert_operator_denied(status, resp_headers, data)


# ---------------------------------------------------------------------------
# Async playlist import and job status polling
# ---------------------------------------------------------------------------


@pytest.mark.integration
def test_playlist_import_enqueues_deduplicates_and_completes(client, monkeypatch):
    import importer

    imported_result = {
        "source": "spotify",
        "title": "Async Queue Mix",
        "total_tracks": 1,
        "tracks": [{"id": "track-1", "title": "Queued Song"}],
    }
    importer_calls = []

    def fake_import(url):
        importer_calls.append(url)
        return imported_result

    monkeypatch.setattr(importer, "import_playlist_by_url", fake_import)
    monkeypatch.setenv("OPERATOR_SECRET", OPERATOR_SECRET)
    user_a = _jwt_headers("playlist-user-a")
    user_b = _jwt_headers("playlist-user-b")
    normalized_url = "https://open.spotify.com/playlist/AbC?si=xyz"
    raw_url = "  HTTPS://OPEN.SPOTIFY.COM:443/playlist/AbC?si=xyz#frag  "

    status, _, data = _json_request(
        client,
        "POST",
        "/api/import/playlist",
        body=json.dumps({"url": raw_url}),
        headers=user_a,
    )
    assert status == 202
    assert set(data) == {
        "job_id",
        "type",
        "status",
        "duplicate",
        "attempts",
        "max_attempts",
        "created_at",
        "status_url",
        "summary_url",
    }
    assert re.fullmatch(r"[0-9a-f]{32}", data["job_id"])
    assert data["type"] == "playlist.import"
    assert data["status"] == "queued"
    assert data["duplicate"] is False
    assert data["attempts"] == 0
    assert data["max_attempts"] == 3
    assert data["status_url"] == f"/api/jobs/{data['job_id']}"
    assert data["summary_url"] == "/api/jobs/summary"
    assert "result" not in data
    job_id = data["job_id"]
    assert importer_calls == [], "playlist import must happen asynchronously"

    # Equivalent URL (canonicalized host/port + dropped fragment) dedupes to the same job.
    status, _, duplicate = _json_request(
        client,
        "POST",
        "/api/import/playlist",
        body=json.dumps({"url": normalized_url}),
        headers=user_a,
    )
    assert status == 202
    assert duplicate["job_id"] == job_id
    assert duplicate["duplicate"] is True
    assert duplicate["status"] == "queued"
    assert importer_calls == []

    status, _, summary = _json_request(client, "GET", "/api/jobs/summary")
    assert status == 200
    assert summary["status"] == "active"
    assert summary["queued"] == 1
    assert summary["active"] == 1
    assert summary["completed"] == 0

    # Owner can inspect the queued job; other users and anonymous callers cannot.
    status, _, job_data = _json_request(client, "GET", f"/api/jobs/{job_id}", headers=user_a)
    assert status == 200
    assert set(job_data) == JOB_STATUS_KEYS
    assert job_data["job_id"] == job_id
    assert job_data["type"] == "playlist.import"
    assert job_data["status"] == "queued"
    assert job_data["attempts"] == 0
    assert job_data["result"] is None
    assert job_data["last_error"] is None
    assert "payload" not in job_data
    assert "owner_id" not in job_data
    assert "dedupe_hash" not in job_data
    assert "lease_token" not in job_data

    status, _, other_data = _json_request(client, "GET", f"/api/jobs/{job_id}", headers=user_b)
    assert status == 404 and other_data == {"error": "Job not found."}

    status, auth_headers, anon_data = _json_request(client, "GET", f"/api/jobs/{job_id}")
    assert status == 401 and anon_data["error"] == "unauthorized"
    assert auth_headers.get("WWW-Authenticate", "").startswith("Bearer")

    # The protected processor executes the queued job.
    status, _, report = _json_request(
        client,
        "GET",
        "/api/jobs/process?limit=1",
        headers={"X-Operator-Secret": OPERATOR_SECRET},
    )
    assert status == 200
    assert report["processed"] == 1
    assert report["succeeded"] == 1
    assert report["failed"] == 0
    assert report["summary"]["status"] == "idle"
    assert report["summary"]["completed"] == 1
    assert report["summary"]["active"] == 0
    assert importer_calls == [normalized_url]

    status, _, completed = _json_request(client, "GET", f"/api/jobs/{job_id}", headers=user_a)
    assert status == 200
    assert completed["status"] == "completed"
    assert completed["attempts"] == 1
    assert completed["max_attempts"] == 3
    assert completed["result"] == imported_result
    assert completed["last_error"] is None
    assert completed["finished_at"] is not None

    # Resubmitting within the dedupe window returns the completed job with its result.
    status, _, duplicate = _json_request(
        client,
        "POST",
        "/api/import/playlist",
        body=json.dumps({"url": normalized_url}),
        headers=user_a,
    )
    assert status == 202
    assert duplicate["job_id"] == job_id
    assert duplicate["duplicate"] is True
    assert duplicate["status"] == "completed"
    assert duplicate["result"] == imported_result
    assert importer_calls == [normalized_url]

    # Dedupe keys are scoped per owner: another user can enqueue the same playlist URL.
    status, _, other_user = _json_request(
        client,
        "POST",
        "/api/import/playlist",
        body=json.dumps({"url": normalized_url}),
        headers=user_b,
    )
    assert status == 202
    assert other_user["duplicate"] is False
    assert other_user["job_id"] != job_id
    status, _, summary = _json_request(client, "GET", "/api/jobs/summary")
    assert status == 200
    assert summary["queued"] == 1
    assert summary["completed"] == 1
    assert summary["active"] == 1


@pytest.mark.integration
def test_playlist_import_rejects_unsafe_or_unsupported_urls(client):
    headers = _jwt_headers("unsafe-url-user")
    unsupported_urls = (
        "https://example.com/playlist/abc",
        "https://evilspotify.com/playlist/abc",
        "https://open.spotify.com.evil.example/playlist/abc",
        "https://localhost/playlist/abc",
        "http://127.0.0.1/playlist/abc",
        "http://169.254.169.254/latest/meta-data",
    )
    for url in unsupported_urls:
        status, _, data = _json_request(
            client,
            "POST",
            "/api/import/playlist",
            body=json.dumps({"url": url}),
            headers=headers,
        )
        assert status == 400, url
        assert data == {"error": "Unsupported playlist URL."}

    status, _, summary = _json_request(client, "GET", "/api/jobs/summary")
    assert status == 200
    assert summary["queued"] == 0


@pytest.mark.integration
def test_job_status_owner_scoping_and_id_validation(client):
    owner = _jwt_headers("owner-a")
    other = _jwt_headers("owner-b")
    status, _, created = _json_request(
        client,
        "POST",
        "/api/import/playlist",
        body=json.dumps({"url": "https://open.spotify.com/playlist/owner-check"}),
        headers=owner,
    )
    assert status == 202
    job_id = created["job_id"]

    status, _, data = _json_request(client, "GET", f"/api/jobs/{job_id}", headers=owner)
    assert status == 200 and data["job_id"] == job_id
    status, _, data = _json_request(client, "GET", f"/api/jobs/{job_id}", headers=other)
    assert status == 404 and data == {"error": "Job not found."}

    for invalid_id in (
        "not-a-job-id",
        "A" * 32,
        "0" * 31,
        "0" * 33,
        "g" * 32,
        "summary/extra",
    ):
        status, _, data = _json_request(
            client, "GET", f"/api/jobs/{invalid_id}", headers=owner
        )
        assert status == 400, invalid_id
        assert data == {"error": "Invalid job ID."}

    status, _, data = _json_request(client, "GET", "/api/jobs/", headers=owner)
    assert status == 400 and data == {"error": "Invalid job ID."}

    status, _, data = _json_request(client, "GET", f"/api/jobs/{'f' * 32}", headers=owner)
    assert status == 404 and data == {"error": "Job not found."}

    # Jobs without an owner are never visible through the owner-scoped route.
    queue = server.get_job_queue()
    ownerless, _ = queue.enqueue(
        "playlist.import", {"url": "https://open.spotify.com/playlist/ownerless"}
    )
    status, _, data = _json_request(
        client, "GET", f"/api/jobs/{ownerless['job_id']}", headers=owner
    )
    assert status == 404 and data == {"error": "Job not found."}


@pytest.mark.integration
def test_failed_jobs_log_exposes_only_operator_safe_fields(client, monkeypatch):
    monkeypatch.setenv("OPERATOR_SECRET", OPERATOR_SECRET)
    queue = server.get_job_queue()

    def fail_permanently(payload, context):
        raise JobPermanentError("boom permanent")

    queue.register_handler("test.fail", fail_permanently)
    queued, _ = queue.enqueue(
        "test.fail",
        {"secret": "super-secret-payload"},
        owner_id="secret-owner-id",
        dedupe_key="test:fail:1",
    )

    status, _, report = _json_request(
        client,
        "POST",
        "/api/jobs/process",
        body=json.dumps({"limit": 5}),
        headers={"X-Operator-Secret": OPERATOR_SECRET},
    )
    assert status == 200
    assert report["processed"] == 1
    assert report["failed"] == 1
    assert report["summary"]["failed"] == 1
    assert report["summary"]["active"] == 0

    status, _, data = _json_request(
        client, "GET", "/api/jobs/failed", headers={"X-Operator-Secret": OPERATOR_SECRET}
    )
    assert status == 200
    assert data["count"] == 1
    assert data["limit"] == 50
    assert data["backend"] == "sqlite"
    assert len(data["jobs"]) == 1
    entry = data["jobs"][0]
    assert set(entry) == FAILED_JOB_KEYS
    assert entry["job_id"] == queued["job_id"]
    assert entry["type"] == "test.fail"
    assert entry["status"] == "failed"
    assert entry["attempts"] == 1
    assert entry["max_attempts"] == 3
    assert entry["last_error"] == "boom permanent"
    assert entry["finished_at"] is not None
    serialized = json.dumps(data)
    assert "super-secret-payload" not in serialized
    assert "secret-owner-id" not in serialized
    assert "payload" not in serialized
    assert "owner_id" not in serialized

    status, _, limited = _json_request(
        client,
        "GET",
        "/api/jobs/failed?limit=1",
        headers={"X-Operator-Secret": OPERATOR_SECRET},
    )
    assert status == 200 and limited["limit"] == 1 and limited["count"] == 1

    status, _, summary = _json_request(client, "GET", "/api/jobs/summary")
    assert status == 200
    assert summary["status"] == "idle"
    assert summary["failed"] == 1
    assert summary["active"] == 0


@pytest.mark.integration
def test_queue_routes_return_503_when_backend_unavailable(client, monkeypatch):
    def unavailable():
        raise JobQueueUnavailable("backend down")

    monkeypatch.setattr(server, "get_job_queue", unavailable)
    monkeypatch.setenv("OPERATOR_SECRET", OPERATOR_SECRET)
    monkeypatch.setenv("CRON_SECRET", CRON_SECRET)
    user_headers = _jwt_headers("queue-down-user")
    operator_headers = {"X-Operator-Secret": OPERATOR_SECRET}
    cron_headers = {"Authorization": f"Bearer {CRON_SECRET}"}
    valid_import = json.dumps({"url": "https://open.spotify.com/playlist/abc"})

    cases = [
        ("GET", "/api/jobs/summary", None, None),
        ("GET", "/api/jobs/failed", None, operator_headers),
        ("GET", "/api/jobs/process?limit=1", None, operator_headers),
        ("POST", "/api/jobs/process", json.dumps({"limit": 1}), cron_headers),
        ("POST", "/api/import/playlist", valid_import, user_headers),
        ("GET", f"/api/jobs/{'a' * 32}", None, user_headers),
    ]
    for method, path, body, headers in cases:
        status, _, data = _json_request(client, method, path, body=body, headers=headers)
        assert status == 503, (method, path)
        assert data == {"error": "Job queue unavailable."}


@pytest.mark.unit
def test_playlist_import_url_normalization_unit():
    normalize = server._normalize_playlist_import_url
    assert (
        normalize("  HTTPS://OPEN.SPOTIFY.COM:443/playlist/AbC?si=xyz#frag  ")
        == "https://open.spotify.com/playlist/AbC?si=xyz"
    )
    assert (
        normalize("HTTP://Music.YouTube.com:80/playlist?list=PL1#top")
        == "http://music.youtube.com/playlist?list=PL1"
    )
    assert (
        normalize("https://open.spotify.com:8443/playlist/AbC")
        == "https://open.spotify.com:8443/playlist/AbC"
    )
    assert normalize("https://open.spotify.com/playlist/AbC") == (
        "https://open.spotify.com/playlist/AbC"
    )
    assert normalize("https://user:pass@open.spotify.com/playlist/AbC") == (
        "https://user:pass@open.spotify.com/playlist/AbC"
    )
    assert normalize("https://open.spotify.com:notaport/playlist") == (
        "https://open.spotify.com:notaport/playlist"
    )


# ---------------------------------------------------------------------------
# UI and asset version contract
# ---------------------------------------------------------------------------


def test_queue_status_indicator_ui_contract():
    index_html = (PUBLIC / "index.html").read_text(encoding="utf-8")
    app_js = (PUBLIC / "app.js").read_text(encoding="utf-8")
    styles_css = (PUBLIC / "styles.css").read_text(encoding="utf-8")
    sw_js = (PUBLIC / "sw.js").read_text(encoding="utf-8")

    for element_id in (
        "queue-status-pill",
        "queue-status-label",
        "queue-status-detail",
    ):
        assert f'id="{element_id}"' in index_html
    assert 'class="queue-status-dot"' in index_html
    assert 'data-state="idle"' in index_html
    assert 'role="status" aria-live="polite"' in index_html
    for asset in ("styles.css?v=90", "api-config.js?v=86", "secondary-playback.js?v=1", "app.js?v=94"):
        assert asset in index_html

    for token in (
        "const QUEUE_STATUS_POLL_MS = 15000;",
        "async function refreshQueueStatusIndicator()",
        "function renderQueueStatusIndicator(state, summary = null)",
        "function initQueueStatusIndicator()",
        "apiUrl('/api/jobs/summary')",
        "cache: 'no-store'",
        "Queue idle",
        "Queue active",
        "Queue failed",
        "Queue offline",
        "document.addEventListener('visibilitychange'",
        "setInterval(() => {",
        "initQueueStatusIndicator();",
    ):
        assert token in app_js, token

    for selector in (
        ".queue-status-pill",
        ".queue-status-dot",
        ".queue-status-label",
        ".queue-status-detail",
        '.queue-status-pill[data-state="active"] .queue-status-dot',
        '.queue-status-pill[data-state="failed"] .queue-status-dot',
        '.queue-status-pill[data-state="offline"] .queue-status-dot',
        "@keyframes queueStatusPulse",
        "prefers-reduced-motion: reduce",
    ):
        assert selector in styles_css, selector

    assert "CACHE_NAME = 'songbuddy-app-v43'" in sw_js
    for asset in (
        "/styles.css?v=90",
        "/api-config.js?v=86",
        "/direct-stream.js?v=1",
        "/secondary-playback.js?v=1",
        "/app.js?v=94",
    ):
        assert f"'{asset}'" in sw_js
