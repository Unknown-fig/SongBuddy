"""Regression tests for operator-only auth, minimal health, and strict input validation.

Covers audit findings:
- 19: only OPERATOR_SECRET (>= 32 chars) via X-Operator-Secret may rotate cookies.
- 12: /api/health is minimal; detailed health and cookie data are operator-only.
- 9: invalid input on enabled endpoints returns JSON 400 instead of crashing/500.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

import server
from auth import auth_manager

ROOT = Path(__file__).resolve().parent.parent
OPERATOR_SECRET = "operator-secret-0123456789abcdef-0123456789"
OPERATOR_ERROR = {"error": "Operator authorization required."}

OPERATOR_ENDPOINTS = (
    ("GET", "/api/health/detailed"),
    ("GET", "/api/health/cookies"),
    ("POST", "/api/cookies/rotate"),
)

SENSITIVE_HEALTH_KEYS = {
    "timestamp",
    "uptime_seconds",
    "version",
    "environment",
    "memory",
    "cpu_percent",
    "cache_stats",
    "rate_limiter",
    "auth_storage",
    "cookie_health",
    "active_locks",
}


def _json_request(client, method: str, path: str, body=None, headers=None):
    hdrs = dict(headers or {})
    if body is not None and "Content-Type" not in hdrs:
        hdrs["Content-Type"] = "application/json"
    client.request(method, path, body=body, headers=hdrs)
    resp = client.getresponse()
    raw = resp.read()
    data = json.loads(raw.decode("utf-8")) if raw else None
    return resp.status, resp.headers, data


def _assert_json_error(status, headers, data, expected_status=400):
    assert status == expected_status
    assert headers.get("Content-Type", "").startswith("application/json")
    assert isinstance(data, dict) and "error" in data
    return data["error"]


# ---------------------------------------------------------------------------
# Operator authentication (finding 19)
# ---------------------------------------------------------------------------

@pytest.mark.integration
def test_operator_endpoints_require_operator_secret(client, monkeypatch):
    monkeypatch.setenv("OPERATOR_SECRET", OPERATOR_SECRET)
    monkeypatch.setattr(server.cookie_pool_manager, "rotate_to_next", lambda **kwargs: True)
    token = auth_manager.create_access_token(user_id="op_tester", scopes=["read", "stream"])
    jwt_headers = {"Authorization": f"Bearer {token}"}

    for method, path in OPERATOR_ENDPOINTS:
        body = "{}" if method == "POST" else None

        # Missing header.
        status, headers, data = _json_request(client, method, path, body=body)
        assert status == 403, (method, path)
        assert data == OPERATOR_ERROR
        assert headers.get("WWW-Authenticate") is None

        # Wrong secret.
        status, _, data = _json_request(
            client, method, path, body=body, headers={"X-Operator-Secret": "wrong-" + "x" * 40}
        )
        assert status == 403, (method, path)
        assert data == OPERATOR_ERROR

        # Bearer JWT must not be accepted as a fallback.
        status, headers, data = _json_request(client, method, path, body=body, headers=jwt_headers)
        assert status == 403, (method, path)
        assert data == OPERATOR_ERROR
        assert headers.get("WWW-Authenticate") is None

        # Configured secret shorter than 32 chars denies everyone, even if it matches.
        monkeypatch.setenv("OPERATOR_SECRET", "short-operator-secret")
        status, _, data = _json_request(
            client,
            method,
            path,
            body=body,
            headers={"X-Operator-Secret": "short-operator-secret"},
        )
        assert status == 403, (method, path)
        assert data == OPERATOR_ERROR

        # Unset secret denies everyone.
        monkeypatch.delenv("OPERATOR_SECRET", raising=False)
        status, _, data = _json_request(
            client,
            method,
            path,
            body=body,
            headers={"X-Operator-Secret": OPERATOR_SECRET},
        )
        assert status == 403, (method, path)
        assert data == OPERATOR_ERROR

        # Valid >= 32-char secret grants access.
        monkeypatch.setenv("OPERATOR_SECRET", OPERATOR_SECRET)
        status, _, data = _json_request(
            client, method, path, body=body, headers={"X-Operator-Secret": OPERATOR_SECRET}
        )
        assert status == 200, (method, path)
        assert data is not None


@pytest.mark.integration
def test_operator_auth_handles_non_ascii_secret(client, monkeypatch):
    secret = "\u00e9" * 32
    monkeypatch.setenv("OPERATOR_SECRET", secret)

    status, _, _ = _json_request(
        client, "GET", "/api/health/detailed", headers={"X-Operator-Secret": secret}
    )
    assert status == 200

    status, _, data = _json_request(
        client, "GET", "/api/health/detailed", headers={"X-Operator-Secret": "\u00e8" * 32}
    )
    assert status == 403
    assert data == OPERATOR_ERROR


@pytest.mark.integration
def test_operator_header_excluded_from_cors_allow_list(client, monkeypatch):
    assert "X-Operator-Secret" not in server.CORS_ALLOWED_HEADERS
    monkeypatch.setenv("OPERATOR_SECRET", OPERATOR_SECRET)

    # Preflight asking for the operator header is rejected.
    status, headers, data = _json_request(
        client,
        "OPTIONS",
        "/api/health/detailed",
        headers={
            "Origin": "http://localhost",
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Headers": "X-Operator-Secret",
        },
    )
    assert status == 403
    assert data == {"error": "Request header not allowed."}
    assert "Access-Control-Max-Age" not in headers
    assert "X-Operator-Secret" not in headers.get("Access-Control-Allow-Headers", "")

    # Normal allowed preflight stays intact and never advertises the operator header.
    status, headers, _ = _json_request(
        client,
        "OPTIONS",
        "/api/health/detailed",
        headers={
            "Origin": "http://localhost",
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Headers": "Authorization, Content-Type",
        },
    )
    assert status == 200
    allow_headers = headers.get("Access-Control-Allow-Headers", "")
    assert "Authorization" in allow_headers
    assert "Content-Type" in allow_headers
    assert "X-Operator-Secret" not in allow_headers

    # Actual response also omits the operator header from Allow-Headers.
    status, headers, _ = _json_request(
        client,
        "GET",
        "/api/health/detailed",
        headers={"Origin": "http://localhost", "X-Operator-Secret": OPERATOR_SECRET},
    )
    assert status == 200
    assert headers.get("Access-Control-Allow-Origin") == "http://localhost"
    assert "X-Operator-Secret" not in headers.get("Access-Control-Allow-Headers", "")


@pytest.mark.integration
def test_operator_routes_still_rate_limited_before_auth(client, monkeypatch):
    recorded = []

    def deny(client_id, endpoint="default", user_id=None):
        recorded.append(endpoint)
        return False, {"error": "rate_limit_exceeded", "retry_after": 7}

    monkeypatch.setattr(server.RATE_LIMITER, "is_allowed", deny)

    status, headers, _ = _json_request(client, "GET", "/api/health/detailed")
    assert status == 429
    assert headers.get("Retry-After") == "7"
    assert recorded == ["default"]

    recorded.clear()
    status, headers, _ = _json_request(client, "POST", "/api/cookies/rotate", body="{}")
    assert status == 429
    assert headers.get("Retry-After") == "7"
    assert recorded == ["default"]


# ---------------------------------------------------------------------------
# Health endpoint containment (finding 12)
# ---------------------------------------------------------------------------

@pytest.mark.integration
def test_public_health_is_minimal_and_reflects_demo_flag(client, monkeypatch):
    status, _, data = _json_request(client, "GET", "/api/health")
    assert status == 200
    assert set(data.keys()) == {"status", "demo_account_enabled"}
    assert data["status"] == "healthy"
    assert isinstance(data["demo_account_enabled"], bool)
    assert SENSITIVE_HEALTH_KEYS.isdisjoint(data.keys())

    monkeypatch.setattr(server.user_store, "is_demo_account_enabled", lambda: False)
    status, _, data = _json_request(client, "GET", "/api/health")
    assert status == 200
    assert data == {"status": "healthy", "demo_account_enabled": False}

    monkeypatch.setattr(server.user_store, "is_demo_account_enabled", lambda: True)
    status, _, data = _json_request(client, "GET", "/api/health")
    assert status == 200
    assert data == {"status": "healthy", "demo_account_enabled": True}


@pytest.mark.integration
def test_protected_health_payloads_require_operator_secret(client, monkeypatch):
    monkeypatch.setenv("OPERATOR_SECRET", OPERATOR_SECRET)

    for path in ("/api/health/detailed", "/api/health/cookies"):
        status, _, data = _json_request(client, "GET", path)
        assert status == 403, path
        assert data == OPERATOR_ERROR

    status, _, detailed = _json_request(
        client, "GET", "/api/health/detailed", headers={"X-Operator-Secret": OPERATOR_SECRET}
    )
    assert status == 200
    assert detailed["status"] == "healthy"
    for key in (
        "uptime_seconds",
        "memory",
        "cpu_percent",
        "cache_stats",
        "rate_limiter",
        "auth_storage",
        "cookie_health",
        "active_locks",
        "environment",
        "version",
    ):
        assert key in detailed, key

    status, _, cookies = _json_request(
        client, "GET", "/api/health/cookies", headers={"X-Operator-Secret": OPERATOR_SECRET}
    )
    assert status == 200
    assert "health_score" in cookies
    assert "pool_size" in cookies
    assert "status" in cookies


@pytest.mark.unit
def test_public_app_js_uses_safe_demo_flag_fallback():
    js = (ROOT / "public" / "app.js").read_text(encoding="utf-8")
    assert "data?.demo_account_enabled ?? data?.auth_storage?.demo_account_enabled" in js
    assert "demoEnabled === false" in js


# ---------------------------------------------------------------------------
# Enabled endpoint input validation (finding 9)
# ---------------------------------------------------------------------------

@pytest.mark.integration
def test_invalid_query_params_return_json_400_on_public_get_endpoints(client):
    bad_paths = [
        # /api/search
        "/api/search",
        "/api/search?q=%3C%3E",
        "/api/search?q=test&limit=abc",
        "/api/search?q=test&limit=0",
        "/api/search?q=test&limit=51",
        "/api/search?q=test&limit=",
        "/api/search?q=test&limit=-1",
        "/api/search?q=test&limit=1.5",
        "/api/search?q=test&structured=maybe",
        "/api/search?q=test&structured=",
        "/api/search?q=test&format=youtube",
        "/api/search?q=test&format=",
        # /api/recommendations
        "/api/recommendations",
        "/api/recommendations?title=Song&limit=abc",
        "/api/recommendations?title=Song&limit=0",
        "/api/recommendations?title=Song&limit=26",
        "/api/recommendations?title=Song&limit=",
        "/api/recommendations?title=%20%20",
        # lyrics / SSE / karaoke duration
        "/api/lyrics?track=Song&artist=Artist&duration=abc",
        "/api/lyrics?track=Song&artist=Artist&duration=",
        "/api/lyrics?track=Song&artist=Artist&duration=nan",
        "/api/lyrics?track=Song&artist=Artist&duration=inf",
        "/api/lyrics?track=Song&artist=Artist&duration=-1",
        "/api/lyrics?track=Song&artist=Artist&duration=7201",
        "/api/lyrics?track=Song&artist=Artist&duration=1e2",
        "/api/lyrics/sse?track=Song&artist=Artist&duration=abc",
        "/api/lyrics/sse?track=Song&artist=Artist&duration=",
        "/api/karaoke?track=Song&artist=Artist&duration=abc",
        "/api/karaoke?track=Song&artist=Artist&duration=7201",
        "/api/karaoke?track=Song",
        # stream quality / redirect
        "/api/stream?id=4NRXx6U8ABQ&quality=ultra",
        "/api/stream?id=4NRXx6U8ABQ&quality=",
        "/api/stream?id=4NRXx6U8ABQ&redirect=maybe",
        "/api/stream?id=4NRXx6U8ABQ&redirect=",
        # stream refresh GET offset
        "/api/stream/refresh?id=4NRXx6U8ABQ&offset=abc",
        "/api/stream/refresh?id=4NRXx6U8ABQ&offset=-1",
        "/api/stream/refresh?id=4NRXx6U8ABQ&offset=1.5",
        "/api/stream/refresh?id=4NRXx6U8ABQ&offset=",
        "/api/stream/refresh?id=4NRXx6U8ABQ&offset=100000000000000",
        # stream prewarm quality
        "/api/stream/prewarm?id=4NRXx6U8ABQ&quality=ultra",
        "/api/stream/prewarm?id=4NRXx6U8ABQ&quality=",
        # radio / sponsorblock video id
        "/api/radio?id=bad",
        "/api/sponsorblock?id=bad",
    ]

    for path in bad_paths:
        status, headers, data = _json_request(client, "GET", path)
        error = _assert_json_error(status, headers, data, 400)
        assert error, path


@pytest.mark.integration
def test_valid_boundary_query_params_preserve_behavior(client, monkeypatch):
    calls = []

    def fake_search(q, limit=16, structured=False, user_id=None):
        calls.append((q, limit, structured, user_id))
        return [{"id": "s1"}]

    monkeypatch.setattr(server, "search_tracks", fake_search)
    status, _, data = _json_request(client, "GET", "/api/search?q=test&limit=5&structured=TRUE")
    assert status == 200
    # Search rows carry cache-only lyrics flags (never fetched on the search path).
    assert data == [{"id": "s1", "hasSyncedLyrics": False, "lyricsStatus": None}]
    assert calls[-1][:3] == ("test", 5, True)

    status, _, _ = _json_request(client, "GET", "/api/search?q=test&format=Spotify")
    assert status == 200
    assert calls[-1][2] is True

    captured = {}

    def fake_fetch_lyrics(title, artist, duration=None):
        captured.update(title=title, artist=artist, duration=duration)
        return {"syncedLyrics": "", "plainLyrics": "", "instrumental": False}

    monkeypatch.setattr(server, "fetch_lyrics", fake_fetch_lyrics)
    status, _, _ = _json_request(
        client, "GET", "/api/lyrics?track=Song&artist=Artist&duration=200.5"
    )
    assert status == 200
    assert captured == {"title": "Song", "artist": "Artist", "duration": 200.5}


@pytest.mark.integration
def test_authenticated_daylist_query_validation(client, auth_headers, monkeypatch):
    captured = {}

    def fake_daylist(user_id, hour=None, day_name=None):
        captured.update(user_id=user_id, hour=hour, day_name=day_name)
        return {"daypart": "test"}

    monkeypatch.setattr(server.recommendation_engine, "get_daylist", fake_daylist)

    for query in (
        "hour=24",
        "hour=-1",
        "hour=abc",
        "hour=",
        "day=Funday",
        "day=",
        "day=Mon",
    ):
        status, _, data = _json_request(
            client, "GET", f"/api/recommendations/daylist?{query}", headers=auth_headers
        )
        assert status == 400, query
        assert "error" in data

    status, _, data = _json_request(
        client,
        "GET",
        "/api/recommendations/daylist?hour=0&day=SUNDAY",
        headers=auth_headers,
    )
    assert status == 200
    assert data["status"] == "success"
    assert captured == {"user_id": "conftest_user", "hour": 0, "day_name": "sunday"}


@pytest.mark.integration
def test_login_invalid_shape_returns_400_and_bad_credentials_401(client):
    invalid_payloads = [
        {},
        {"username": "user"},
        {"password": "secret"},
        {"username": "user", "password": ""},
        {"username": "user", "password": "   "},
        {"username": "user", "password": 123},
        {"username": 123, "password": "secret"},
        {"username": True, "password": "secret"},
        {"username": "bad user", "password": "secret"},
        {"username": "bad@email", "password": "secret"},
        {"username": "u" * 51, "password": "secret"},
        {"username": "user", "password": "p" * 129},
    ]
    for payload in invalid_payloads:
        status, headers, data = _json_request(
            client, "POST", "/api/auth/login", body=json.dumps(payload)
        )
        _assert_json_error(status, headers, data, 400)

    status, _, data = _json_request(
        client,
        "POST",
        "/api/auth/login",
        body=json.dumps({"username": "no_such_user", "password": "some-password"}),
    )
    assert status == 401
    assert data == {"error": "Invalid username or password."}


@pytest.mark.integration
def test_register_wrong_types_return_400(client, monkeypatch):
    monkeypatch.setattr(server, "save_users", lambda: None)
    invalid_payloads = [
        {"username": 123, "password": "ValidPass123!"},
        {"username": "valid_type_user", "password": 12345678},
        {"username": "valid_type_user", "password": "ValidPass123!", "email": 123},
        {"username": "valid_type_user", "password": "ValidPass123!", "name": 123},
    ]
    for payload in invalid_payloads:
        status, _, data = _json_request(
            client, "POST", "/api/auth/register", body=json.dumps(payload)
        )
        assert status == 400, payload
        assert "error" in data
    assert "valid_type_user" not in server.USERS_DB


@pytest.mark.integration
def test_feedback_post_validation_returns_400(client, monkeypatch):
    monkeypatch.setattr(
        server.recommendation_engine.feedback_store,
        "top_artists",
        lambda *args, **kwargs: [],
    )
    captured = {}

    def fake_record(profile_id, events):
        captured.update(profile_id=profile_id, events=events)
        return {"accepted": len(events), "profile_id": profile_id, "counts": {"like": 1}}

    monkeypatch.setattr(server.recommendation_engine, "record_feedback_events", fake_record)

    invalid_payloads = [
        {"events": []},
        {"profile_id": "", "events": []},
        {"profile_id": "bad id!", "events": []},
        {"profile_id": 123, "events": []},
        {"profile_id": "p_ok", "events": "not-a-list"},
        {"profile_id": "p_ok", "events": ["not-an-object"]},
        {"profile_id": "p_ok", "events": [{"track_id": "abc"}]},
        {"profile_id": "p_ok", "events": [{"action": "teleport", "track_id": "abc"}]},
        {"profile_id": "p_ok", "events": [{"action": "click", "facet": "bogus"}]},
        {"profile_id": "p_ok", "events": [{"action": "click", "track_id": 123}]},
        {"profile_id": "p_ok", "events": [{"action": "click", "position": True}]},
        {"profile_id": "p_ok", "events": [{"action": "click", "position": "1"}]},
        {"profile_id": "p_ok", "events": [{"action": "click", "position": -1}]},
        {"profile_id": "p_ok", "events": [{"action": "click", "position": 1001}]},
        {"profile_id": "p_ok", "events": [{"action": "play", "listen_seconds": True}]},
        {"profile_id": "p_ok", "events": [{"action": "play", "listen_seconds": "10"}]},
        {"profile_id": "p_ok", "events": [{"action": "play", "listen_seconds": -0.5}]},
        {"profile_id": "p_ok", "events": [{"action": "play", "listen_seconds": 86400.5}]},
        {"profile_id": "p_ok", "events": [{"action": "click", "track_id": "abc"}] * 51},
    ]
    for payload in invalid_payloads:
        status, _, data = _json_request(
            client, "POST", "/api/feedback", body=json.dumps(payload)
        )
        assert status == 400, payload
        assert "error" in data

    # Non-finite JSON numbers are accepted by Python's json parser, then rejected.
    for token in ("NaN", "Infinity", "-Infinity"):
        raw_body = (
            '{"profile_id": "p_ok", "events": '
            f'[{{"action": "play", "listen_seconds": {token}}}]}}'
        )
        status, _, data = _json_request(client, "POST", "/api/feedback", body=raw_body)
        assert status == 400, token
        assert "error" in data

    # Player facet and case-insensitive actions are accepted for client telemetry.
    status, _, data = _json_request(
        client,
        "POST",
        "/api/feedback",
        body=json.dumps({
            "profile_id": "p_ok",
            "events": [{
                "action": " LIKE ",
                "facet": "player",
                "track_id": "abc123",
                "artist": "Artist",
                "position": 0,
            }],
        }),
    )
    assert status == 200
    assert data["accepted"] == 1
    assert captured["profile_id"] == "p_ok"
    assert captured["events"][0]["action"] == "like"
    assert captured["events"][0]["facet"] == "player"


@pytest.mark.integration
def test_recommendations_post_validation_returns_400(client, monkeypatch):
    captured = {}

    def fake_recommend(**kwargs):
        captured.update(kwargs)
        return []

    monkeypatch.setattr(server.recommendation_engine, "recommend_for_profile", fake_recommend)

    invalid_payloads = [
        {"history_ids": "not-a-list"},
        {"history_ids": [123]},
        {"history_ids": [""]},
        {"history_ids": ["<>\x00"]},
        {"history_ids": ["x"] * 51},
        {"liked_artists": [123]},
        {"liked_artists": ["   "]},
        {"liked_artists": ["x"] * 21},
        {"recent_tracks": ["not-an-object"]},
        {"recent_tracks": [{"id": 123}]},
        {"recent_tracks": [{"title": 123}]},
        {"recent_tracks": [{"artist": 123}]},
        {"facet": "player"},
        {"facet": "bogus"},
        {"facet": 123},
        {"profile_id": "bad id!"},
        {"profile_id": ""},
        {"profile_id": 123},
    ]
    for payload in invalid_payloads:
        status, _, data = _json_request(
            client, "POST", "/api/recommendations", body=json.dumps(payload)
        )
        assert status == 400, payload
        assert "error" in data

    status, _, data = _json_request(
        client,
        "POST",
        "/api/recommendations",
        body=json.dumps({
            "history_ids": ["4NRXx6U8ABQ"],
            "liked_artists": ["The Weeknd"],
            "recent_tracks": [{
                "id": "4NRXx6U8ABQ",
                "title": "Blinding Lights",
                "artist": "The Weeknd",
            }],
            "facet": " DISCOVER ",
            "profile_id": "p_ok",
        }),
    )
    assert status == 200
    assert data == []
    assert captured["facet"] == "discover"
    assert captured["profile_id"] == "p_ok"
    assert captured["limit"] == 12


@pytest.mark.integration
def test_recommendations_feedback_endpoint_validation(client, auth_headers, monkeypatch):
    captured = {}

    def fake_record_feedback(user_id, track_id, action, listen_seconds=0):
        captured.update(
            user_id=user_id,
            track_id=track_id,
            action=action,
            listen_seconds=listen_seconds,
        )
        return {"reward_delta": 1.0}

    monkeypatch.setattr(
        server.recommendation_engine, "record_feedback", fake_record_feedback
    )

    invalid_payloads = [
        {},
        {"track_id": ""},
        {"track_id": 123},
        {"track_id": "abc", "action": ""},
        {"track_id": "abc", "action": "teleport"},
        {"track_id": "abc", "action": 123},
        {"track_id": "abc", "action": "stream", "listen_seconds": "10"},
        {"track_id": "abc", "action": "stream", "listen_seconds": True},
        {"track_id": "abc", "action": "stream", "listen_seconds": -1},
        {"track_id": "abc", "action": "stream", "listen_seconds": 86401},
        {"track_id": "abc", "action": "stream", "listen_seconds": 1.5},
        {"track_id": "abc", "action": "stream", "listen_seconds": None},
    ]
    for payload in invalid_payloads:
        status, _, data = _json_request(
            client,
            "POST",
            "/api/recommendations/feedback",
            body=json.dumps(payload),
            headers=auth_headers,
        )
        assert status == 400, payload
        assert "error" in data

    # Auth is still checked before body validation.
    status, _, _ = _json_request(
        client,
        "POST",
        "/api/recommendations/feedback",
        body=json.dumps({"track_id": "abc"}),
    )
    assert status == 401

    status, _, data = _json_request(
        client,
        "POST",
        "/api/recommendations/feedback",
        body=json.dumps({
            "track_id": " 4NRXx6U8ABQ ",
            "action": " STREAM ",
            "listen_seconds": 45,
        }),
        headers=auth_headers,
    )
    assert status == 200
    assert data["status"] == "success"
    assert captured == {
        "user_id": "conftest_user",
        "track_id": "4NRXx6U8ABQ",
        "action": "stream",
        "listen_seconds": 45,
    }

    # Omitted optional fields keep their defaults.
    status, _, _ = _json_request(
        client,
        "POST",
        "/api/recommendations/feedback",
        body=json.dumps({"track_id": "abc123"}),
        headers=auth_headers,
    )
    assert status == 200
    assert captured["action"] == "stream"
    assert captured["listen_seconds"] == 0


@pytest.mark.integration
def test_stream_refresh_post_validation(client, monkeypatch):
    monkeypatch.setattr(
        server,
        "resolve_stream_url",
        lambda vid, quality="high", **kwargs: {
            "stream_url": "https://googlevideo.com/videoplayback?expire=9999999999",
            "acodec": "opus",
            "duration": 210,
        },
    )

    invalid_payloads = [
        {"id": "4NRXx6U8ABQ", "offset": True},
        {"id": "4NRXx6U8ABQ", "offset": "10"},
        {"id": "4NRXx6U8ABQ", "offset": 1.5},
        {"id": "4NRXx6U8ABQ", "offset": -1},
        {"id": "4NRXx6U8ABQ", "offset": None},
        {"id": "4NRXx6U8ABQ", "offset": 1000000000001},
        {"offset": 0},
    ]
    for payload in invalid_payloads:
        status, _, data = _json_request(
            client, "POST", "/api/stream/refresh", body=json.dumps(payload)
        )
        assert status == 400, payload
        assert "error" in data

    status, _, data = _json_request(
        client,
        "POST",
        "/api/stream/refresh",
        body=json.dumps({"id": "4NRXx6U8ABQ"}),
    )
    assert status == 200
    assert data["status"] == "success"
    assert data["byte_offset"] == 0


@pytest.mark.integration
def test_import_playlist_invalid_url_returns_400(client, auth_headers):
    invalid_payloads = [
        {},
        {"url": ""},
        {"url": "   "},
        {"url": 123},
        {"url": ["https://example.com/playlist"]},
        {"url": "javascript:alert(1)"},
        {"url": "ftp://example.com/playlist"},
    ]
    for payload in invalid_payloads:
        status, headers, data = _json_request(
            client,
            "POST",
            "/api/import/playlist",
            body=json.dumps(payload),
            headers=auth_headers,
        )
        error = _assert_json_error(status, headers, data, 400)
        assert error, payload
