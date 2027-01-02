"""Regression tests for the SongBuddy security hardening pass.

Covers request-body limits, reverse-proxy trust, production auth enforcement,
CORS allow-listing, browser security headers/CSP, sanitized error responses,
QR/registration input validation, URL policy helpers, and release-version
normalization.
"""
from __future__ import annotations

import email.message
import json
import os
import re
from http.client import HTTPConnection
from pathlib import Path

import pytest
from pydantic import ValidationError

import server
from auth import auth_manager
from release.contracts import expected_package_version
from validators import UserCredentialsValidator

ROOT = Path(__file__).resolve().parent.parent
HOST = "127.0.0.1"
PORT = 8000


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _request(client, method: str, path: str, body=None, headers=None):
    hdrs = dict(headers or {})
    if body is not None and "Content-Type" not in hdrs:
        hdrs["Content-Type"] = "application/json"
    client.request(method, path, body=body, headers=hdrs)
    resp = client.getresponse()
    raw = resp.read()
    return resp.status, resp.headers, raw


def _json_request(client, method: str, path: str, body=None, headers=None):
    status, headers, raw = _request(client, method, path, body=body, headers=headers)
    data = json.loads(raw.decode("utf-8")) if raw else None
    return status, headers, data


def _raw_request(method: str, path: str, headers=None):
    """Send a request with full control over headers (no auto Content-Length)."""
    conn = HTTPConnection(HOST, PORT, timeout=10)
    try:
        conn.putrequest(method, path, skip_accept_encoding=True)
        for key, value in (headers or {}).items():
            conn.putheader(key, value)
        conn.endheaders()
        resp = conn.getresponse()
        raw = resp.read()
        return resp.status, resp.headers, raw
    finally:
        conn.close()


def _enable_production(monkeypatch) -> None:
    """Switches the process env to production for route-gating tests."""
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.delenv("VERCEL", raising=False)


class _FakeClientHandler:
    """Minimal stand-in to exercise SongBuddyHandler IP-resolution methods."""

    _trusts_proxy_headers = server.SongBuddyHandler._trusts_proxy_headers
    get_client_ip = server.SongBuddyHandler.get_client_ip

    def __init__(self, headers=None, client_address=("203.0.113.9", 12345)):
        self.headers = email.message.Message()
        for key, value in (headers or {}).items():
            self.headers[key] = value
        self.client_address = client_address


# ---------------------------------------------------------------------------
# Request body limits (411 missing length, 400 invalid, 413 oversized)
# ---------------------------------------------------------------------------

@pytest.mark.integration
def test_post_without_content_length_rejected_411():
    status, _, raw = _raw_request("POST", "/api/feedback", {"Content-Type": "application/json"})
    assert status == 411
    assert "Content-Length" in json.loads(raw.decode("utf-8"))["error"]


@pytest.mark.integration
def test_delete_without_content_length_rejected_411():
    status, _, raw = _raw_request("DELETE", "/api/jukebox/queue")
    assert status == 411
    assert json.loads(raw.decode("utf-8"))["error"]


@pytest.mark.integration
def test_malformed_and_negative_content_length_rejected_400():
    for bad_length in ("abc", "-5", "12.5", "10 20"):
        status, _, raw = _raw_request(
            "POST",
            "/api/feedback",
            {"Content-Type": "application/json", "Content-Length": bad_length},
        )
        assert status == 400, bad_length
        assert "Content-Length" in json.loads(raw.decode("utf-8"))["error"]


@pytest.mark.integration
def test_transfer_encoding_rejected_400():
    status, _, raw = _raw_request(
        "POST",
        "/api/feedback",
        {"Content-Type": "application/json", "Transfer-Encoding": "chunked"},
    )
    assert status == 400
    assert "Transfer-Encoding" in json.loads(raw.decode("utf-8"))["error"]


@pytest.mark.integration
def test_oversized_body_rejected_413_on_post_and_delete():
    too_large = str(server.MAX_JSON_BODY_BYTES + 1)
    for method, path in (("POST", "/api/feedback"), ("DELETE", "/api/jukebox/queue")):
        status, _, raw = _raw_request(
            method,
            path,
            {"Content-Type": "application/json", "Content-Length": too_large},
        )
        assert status == 413, method
        assert "too large" in json.loads(raw.decode("utf-8"))["error"].lower()


@pytest.mark.integration
def test_non_object_json_rejected_400(client):
    status, _, data = _json_request(client, "POST", "/api/auth/login", body="[]")
    assert status == 400
    assert "object" in data["error"].lower()

    status, _, data = _json_request(client, "POST", "/api/auth/login", body="{not json")
    assert status == 400
    assert "invalid json" in data["error"].lower()


@pytest.mark.integration
def test_opensubsonic_post_body_policy(client):
    too_large = str(server.MAX_JSON_BODY_BYTES + 1)

    status, _, _ = _raw_request("POST", "/rest/createPlaylist.view?f=json")
    assert status == 411

    status, _, _ = _raw_request(
        "POST",
        "/rest/createPlaylist.view?f=json",
        {"Content-Type": "application/json", "Content-Length": too_large},
    )
    assert status == 413

    # Malformed JSON must yield an OpenSubsonic error (code 10), not a 500.
    conn = HTTPConnection(HOST, PORT, timeout=10)
    try:
        conn.request(
            "POST",
            "/rest/createPlaylist.view?f=json",
            body=b"[1,2]",
            headers={"Content-Type": "application/json"},
        )
        resp = conn.getresponse()
        payload = json.loads(resp.read().decode("utf-8"))
    finally:
        conn.close()
    assert payload["subsonic-response"]["status"] == "failed"
    assert payload["subsonic-response"]["error"]["code"] == 10


@pytest.mark.integration
def test_opensubsonic_media_id_validation(client, monkeypatch):
    # getCoverArt stays unauthenticated and validates the media id.
    status, _, data = _json_request(client, "GET", "/rest/getCoverArt.view?id=bad&f=json")
    assert data["subsonic-response"]["status"] == "failed"
    assert data["subsonic-response"]["error"]["code"] == 10

    # Stream requires explicit gateway credentials before media-id validation.
    monkeypatch.setenv("SUBSONIC_USER", "media_tester")
    monkeypatch.setenv("SUBSONIC_PASSWORD", "media-test-password")
    status, _, data = _json_request(
        client,
        "GET",
        "/rest/stream.view?id=bad&u=media_tester&p=media-test-password&f=json",
    )
    assert data["subsonic-response"]["status"] == "failed"
    assert data["subsonic-response"]["error"]["code"] == 10

    status, headers, _ = _request(client, "GET", "/rest/getCoverArt.view?id=4NRXx6U8ABQ")
    assert status == 307
    assert headers.get("Location") == "https://i.ytimg.com/vi/4NRXx6U8ABQ/hqdefault.jpg"
    assert headers.get("Access-Control-Allow-Origin") in (None, "")
    assert "Access-Control-Allow-Origin" not in headers


# ---------------------------------------------------------------------------
# Proxy header trust
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_proxy_headers_ignored_without_trust(monkeypatch):
    monkeypatch.delenv("VERCEL", raising=False)
    monkeypatch.setenv("TRUST_PROXY", "false")
    handler = _FakeClientHandler({"X-Forwarded-For": "198.51.100.7", "X-Real-IP": "198.51.100.8"})
    assert handler.get_client_ip() == "203.0.113.9"


@pytest.mark.unit
def test_proxy_headers_honoured_with_trust_and_validated(monkeypatch):
    monkeypatch.delenv("VERCEL", raising=False)
    monkeypatch.setenv("TRUST_PROXY", "true")

    handler = _FakeClientHandler({"X-Forwarded-For": "198.51.100.7, 10.0.0.1"})
    assert handler.get_client_ip() == "198.51.100.7"

    v6 = _FakeClientHandler({"X-Forwarded-For": "2001:db8::1"})
    assert v6.get_client_ip() == "2001:db8::1"

    # Malformed X-Forwarded-For is skipped; next valid header is used.
    fallback_ok = _FakeClientHandler({"X-Forwarded-For": "not-an-ip", "X-Real-IP": "198.51.100.8"})
    assert fallback_ok.get_client_ip() == "198.51.100.8"

    # All malformed headers fall back to the socket peer.
    all_bad = _FakeClientHandler({"X-Forwarded-For": "evil", "X-Real-IP": "also evil"})
    assert all_bad.get_client_ip() == "203.0.113.9"


@pytest.mark.unit
def test_vercel_trusts_proxy_headers(monkeypatch):
    monkeypatch.setenv("VERCEL", "1")
    monkeypatch.setenv("TRUST_PROXY", "false")
    handler = _FakeClientHandler({"X-Forwarded-For": "198.51.100.9"})
    assert handler.get_client_ip() == "198.51.100.9"


# ---------------------------------------------------------------------------
# Production authentication enforcement
# ---------------------------------------------------------------------------

@pytest.mark.integration
def test_production_requires_auth_on_private_get_routes(client, monkeypatch):
    _enable_production(monkeypatch)
    paths = [
        "/api/social/buddy-feed",
        "/api/social/buddy-feed/stream",
        "/api/social/privacy",
        "/api/recommendations/daily-mixes",
        "/api/recommendations/discover-weekly",
        "/api/recommendations/daylist",
        "/api/recommendations/context",
    ]
    for path in paths:
        status, headers, data = _json_request(client, "GET", path)
        assert status == 401, path
        assert data["error"] == "unauthorized"
        assert headers.get("WWW-Authenticate", "").startswith("Bearer")


@pytest.mark.integration
def test_production_requires_auth_on_private_write_routes(client, monkeypatch):
    _enable_production(monkeypatch)
    routes = [
        ("POST", "/api/import/playlist", "{}"),
        ("POST", "/api/jukebox/room", "{}"),
        ("POST", "/api/share/mint", "{}"),
        ("POST", "/api/social/activity", "{}"),
        ("POST", "/api/social/friends/follow", "{}"),
        ("POST", "/api/social/friends/unfollow", "{}"),
        ("POST", "/api/social/privacy", "{}"),
        ("POST", "/api/recommendations/feedback", "{}"),
    ]
    for method, path, body in routes:
        status, headers, data = _json_request(client, method, path, body=body)
        assert status == 401, f"{method} {path}"
        assert data["error"] == "unauthorized"
        assert headers.get("WWW-Authenticate", "").startswith("Bearer")


@pytest.mark.integration
def test_production_public_routes_stay_anonymous(client, monkeypatch):
    _enable_production(monkeypatch)
    status, _, health = _json_request(client, "GET", "/api/health")
    assert status == 200 and health["status"] == "healthy"

    status, _, trending = _json_request(client, "GET", "/api/trending")
    assert status == 200 and isinstance(trending, list) and trending

    status, headers, _ = _request(client, "GET", "/api/jukebox/qr?code=PARTY1")
    assert status == 200
    assert "image/svg+xml" in headers.get("Content-Type", "")

    status, _, recs = _json_request(
        client,
        "POST",
        "/api/recommendations",
        body=json.dumps({"history_ids": [], "liked_artists": [], "facet": "home", "profile_id": "sec-check"}),
    )
    assert status == 200
    assert isinstance(recs, list)

    status, _, feedback = _json_request(
        client,
        "POST",
        "/api/feedback",
        body=json.dumps({"profile_id": "sec-check", "events": []}),
    )
    assert status == 200
    assert feedback["accepted"] == 0

    monkeypatch.setattr(
        server,
        "resolve_stream_url",
        lambda vid, quality="high", **kwargs: {
            "stream_url": "https://googlevideo.com/videoplayback?expire=9999999999",
            "acodec": "opus",
            "duration": 210,
        },
    )
    status, _, refreshed = _json_request(
        client,
        "POST",
        "/api/stream/refresh",
        body=json.dumps({"id": "4NRXx6U8ABQ", "offset": 0}),
    )
    assert status == 200
    assert refreshed["status"] == "success"


@pytest.mark.integration
def test_production_bearer_token_grants_access(client, monkeypatch):
    _enable_production(monkeypatch)
    token = auth_manager.create_access_token(user_id="sec_tester", scopes=["read", "stream"])
    headers = {"Authorization": f"Bearer {token}"}

    for path in ("/api/social/privacy", "/api/recommendations/daily-mixes"):
        status, _, data = _json_request(client, "GET", path, headers=headers)
        assert status == 200, path
        assert data is not None

    status, _, data = _json_request(
        client,
        "POST",
        "/api/social/privacy",
        body=json.dumps({"private_session": False}),
        headers=headers,
    )
    assert status == 200
    assert data is not None


@pytest.mark.integration
def test_test_mode_requires_auth_on_private_routes(client, monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "test")
    # A stale REQUIRE_AUTH value must not re-open any auth bypass.
    monkeypatch.setenv("REQUIRE_AUTH", "false")
    for path in (
        "/api/social/buddy-feed",
        "/api/recommendations/daily-mixes",
    ):
        status, headers, data = _json_request(client, "GET", path)
        assert status == 401, path
        assert data["error"] == "unauthorized"
        assert headers.get("WWW-Authenticate", "").startswith("Bearer")

    # OpenSubsonic without configured credentials fails auth cleanly even in test mode.
    monkeypatch.delenv("SUBSONIC_USER", raising=False)
    monkeypatch.delenv("SUBSONIC_PASSWORD", raising=False)
    monkeypatch.delenv("SUBSONIC_API_KEY", raising=False)
    status, _, ping = _json_request(client, "GET", "/rest/ping.view?f=json")
    assert status == 200
    assert ping["subsonic-response"]["status"] == "failed"
    assert ping["subsonic-response"]["error"]["code"] == 40
    assert ping["subsonic-response"]["error"]["message"] == "OpenSubsonic authentication is not configured"

    status, _, data = _json_request(
        client,
        "POST",
        "/api/social/privacy",
        body=json.dumps({"private_session": True}),
    )
    assert status == 401
    assert data["error"] == "unauthorized"


@pytest.mark.integration
def test_retired_user_routes_return_404_for_all_methods(client, monkeypatch):
    _enable_production(monkeypatch)
    token = auth_manager.create_access_token(user_id="sec_tester", scopes=["read", "stream"])
    auth_headers = {"Authorization": f"Bearer {token}"}
    paths = (
        "/api/user",
        "/api/user/playlists",
        "/api/user/playlists/delete",
        "/api/user/playlists/toggle-taste-exclusion",
        "/api/user/favorites",
        "/api/user/history",
        "/api/user/smart-playlists",
    )
    methods = ("GET", "HEAD", "POST", "DELETE", "OPTIONS")
    for path in paths:
        for method in methods:
            body = "{}" if method == "POST" else None
            for headers in (None, auth_headers):
                status, _, raw = _request(client, method, path, body=body, headers=headers)
                assert status == 404, f"{method} {path} auth={bool(headers)}"
                if method != "HEAD":
                    assert b"Endpoint not found" in raw, f"{method} {path}"
    # The retired namespace is rejected before auth, body parsing, or rate limiting.
    assert len(server.RATE_LIMITER._requests) == 0


@pytest.mark.integration
def test_rate_limiting_is_enforced_in_test_environment(client, monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "test")

    def deny(client_id, endpoint="default", user_id=None):
        return False, {"error": "rate_limit_exceeded", "retry_after": 37}

    monkeypatch.setattr(server.RATE_LIMITER, "is_allowed", deny)

    for method, path, body in (
        ("GET", "/api/search?q=test", None),
        ("POST", "/api/feedback", json.dumps({"profile_id": "rl-check", "events": []})),
        ("GET", "/rest/ping.view?f=json", None),
    ):
        status, headers, _ = _request(client, method, path, body=body)
        assert status == 429, f"{method} {path}"
        assert headers.get("Retry-After") == "37"


# ---------------------------------------------------------------------------
# CORS allow-list and preflight
# ---------------------------------------------------------------------------

@pytest.mark.integration
def test_cors_preflight_allows_capacitor_origin(client):
    status, headers, _ = _request(
        client,
        "OPTIONS",
        "/api/trending",
        headers={
            "Origin": "http://localhost",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "Authorization, Content-Type",
        },
    )
    assert status == 200
    assert headers.get("Access-Control-Allow-Origin") == "http://localhost"
    assert "POST" in headers.get("Access-Control-Allow-Methods", "")
    assert "Authorization" in headers.get("Access-Control-Allow-Headers", "")
    assert "Content-Type" in headers.get("Access-Control-Allow-Headers", "")
    assert headers.get("Vary") == "Origin"

    for origin in ("https://localhost", "capacitor://localhost"):
        status, headers, _ = _request(
            client,
            "OPTIONS",
            "/api/trending",
            headers={"Origin": origin, "Access-Control-Request-Method": "GET"},
        )
        assert status == 200, origin
        assert headers.get("Access-Control-Allow-Origin") == origin


@pytest.mark.integration
def test_cors_preflight_rejects_unknown_origin_method_and_header(client):
    status, headers, _ = _request(
        client,
        "OPTIONS",
        "/api/trending",
        headers={"Origin": "https://evil.example", "Access-Control-Request-Method": "POST"},
    )
    assert status == 403
    assert "Access-Control-Allow-Origin" not in headers

    status, headers, _ = _request(
        client,
        "OPTIONS",
        "/api/trending",
        headers={"Origin": "http://localhost", "Access-Control-Request-Method": "TRACE"},
    )
    assert status == 403
    assert "Access-Control-Max-Age" not in headers

    status, headers, _ = _request(
        client,
        "OPTIONS",
        "/api/trending",
        headers={
            "Origin": "http://localhost",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "X-Evil-Header",
        },
    )
    assert status == 403
    assert "Access-Control-Max-Age" not in headers


@pytest.mark.integration
def test_cors_configured_origins_are_allow_listed_strictly(client, monkeypatch):
    monkeypatch.setenv(
        "CORS_ORIGIN",
        "https://app.example.com, http://localhost:5173, *, https://bad.example/path, ftp://nope",
    )

    status, headers, _ = _request(client, "GET", "/api/health", headers={"Origin": "https://app.example.com"})
    assert status == 200
    assert headers.get("Access-Control-Allow-Origin") == "https://app.example.com"
    assert headers.get("Vary") == "Origin"

    status, headers, _ = _request(client, "GET", "/api/health", headers={"Origin": "http://localhost:5173"})
    assert status == 200
    assert headers.get("Access-Control-Allow-Origin") == "http://localhost:5173"

    for origin in ("https://evil.example", "null", "https://bad.example", "http://localhost:9999"):
        status, headers, raw = _request(client, "GET", "/api/health", headers={"Origin": origin})
        assert status == 200, origin
        assert "Access-Control-Allow-Origin" not in headers, origin
        assert b"Access-Control-Allow-Origin" not in raw
        assert headers.get("Vary") == "Origin"


@pytest.mark.unit
def test_cors_origin_helpers(monkeypatch):
    monkeypatch.delenv("CORS_ORIGIN", raising=False)
    defaults = server.get_allowed_cors_origins()
    assert {"http://localhost", "https://localhost", "capacitor://localhost"} <= defaults

    monkeypatch.setenv("CORS_ORIGIN", "*,https://Example.COM,http://localhost:5173,https://x.example/a,http://u:p@host")
    allowed = server.get_allowed_cors_origins()
    assert "*" not in allowed
    assert "https://example.com" in allowed
    assert "http://localhost:5173" in allowed
    assert "http://u:p@host" not in allowed

    assert server._normalize_origin("https://Example.COM:443") == "https://example.com:443"
    assert server._normalize_origin("https://example.com/") == "https://example.com"
    assert server._normalize_origin("https://example.com/path") == ""
    assert server._normalize_origin("https://example.com?x=1") == ""
    assert server._normalize_origin("javascript:alert(1)") == ""
    assert server._normalize_origin("*") == ""
    assert server._normalize_origin("") == ""


# ---------------------------------------------------------------------------
# Security headers / CSP
# ---------------------------------------------------------------------------

@pytest.mark.integration
def test_security_headers_on_api_and_html(client):
    for path in ("/api/health", "/"):
        status, headers, _ = _request(client, "GET", path)
        assert status == 200, path
        assert headers.get("X-Content-Type-Options") == "nosniff"
        assert headers.get("X-Frame-Options") == "DENY"
        assert headers.get("X-XSS-Protection") == "0"
        assert headers.get("Referrer-Policy") == "strict-origin-when-cross-origin"
        assert "geolocation=()" in headers.get("Permissions-Policy", "")
        assert headers.get("Strict-Transport-Security") == "max-age=31536000; includeSubDomains"
        assert headers.get("Cross-Origin-Opener-Policy") == "same-origin-allow-popups"
        assert headers.get("Vary") == "Origin"
        csp = headers.get("Content-Security-Policy", "")
        assert "default-src 'self'" in csp
        assert "frame-ancestors 'none'" in csp
        assert "object-src 'none'" in csp
        assert "base-uri 'self'" in csp
        assert "'unsafe-eval'" not in csp
        script_src = next((part for part in csp.split(";") if part.strip().startswith("script-src")), "")
        assert script_src and "'unsafe-inline'" not in script_src


@pytest.mark.unit
def test_index_html_csp_meta_and_no_inline_handlers():
    html = (ROOT / "public" / "index.html").read_text(encoding="utf-8")
    meta_match = re.search(
        r'<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"',
        html,
    )
    assert meta_match, "index.html must include a CSP meta tag for WebView"
    meta_csp = meta_match.group(1)
    assert meta_csp == server.CSP_META_POLICY
    assert "frame-ancestors" not in meta_csp
    assert "'unsafe-eval'" not in meta_csp

    # Inline event handlers are blocked once a CSP without 'unsafe-inline' scripts applies.
    handler_attr = re.compile(
        r"\son(?:click|error|load|submit|change|input|keydown|keyup|focus|blur|"
        r"mouseover|mouseout|mousedown|mouseup|touchstart|touchend)\s*=",
        re.IGNORECASE,
    )
    assert not handler_attr.search(html), "index.html still contains inline event handlers"
    assert 'data-fallback-src="/assets/avatar-guest.svg"' in html


@pytest.mark.unit
def test_vercel_headers_match_server_csp():
    config = json.loads((ROOT / "vercel.json").read_text(encoding="utf-8"))
    global_headers = None
    for entry in config["headers"]:
        if entry["source"] == "/(.*)":
            global_headers = {h["key"]: h["value"] for h in entry["headers"]}
    assert global_headers is not None
    assert global_headers["Content-Security-Policy"] == server.CSP_POLICY
    assert global_headers["X-XSS-Protection"] == "0"
    assert global_headers["Strict-Transport-Security"] == server.HSTS_HEADER_VALUE
    assert global_headers["Cross-Origin-Opener-Policy"] == server.COOP_HEADER_VALUE
    assert global_headers["X-Frame-Options"] == "DENY"
    assert global_headers["X-Content-Type-Options"] == "nosniff"


# ---------------------------------------------------------------------------
# Sanitized error responses
# ---------------------------------------------------------------------------

@pytest.mark.integration
def test_internal_errors_are_not_reflected(client, monkeypatch, auth_headers):
    marker = "SECRET_INTERNAL_MARKER_9f3a"

    def boom(*args, **kwargs):
        raise RuntimeError(f"database password {marker}")

    monkeypatch.setattr(server.recommendation_engine, "get_daily_mixes", boom)
    status, _, raw = _request(client, "GET", "/api/recommendations/daily-mixes", headers=auth_headers)
    assert status == 500
    assert marker not in raw.decode("utf-8")
    assert json.loads(raw.decode("utf-8")) == {"error": "Failed to generate daily mixes."}

    monkeypatch.setattr(server, "analyze_karaoke_profile", boom)
    status, _, raw = _request(client, "GET", "/api/karaoke?track=Song&artist=Artist")
    assert status == 500
    assert marker not in raw.decode("utf-8")
    assert json.loads(raw.decode("utf-8")) == {"error": "Karaoke profile generation failed."}


@pytest.mark.integration
def test_stream_redirect_rejects_unsafe_resolved_url(client, monkeypatch):
    monkeypatch.setenv("VERCEL", "1")
    try:
        # A warmed audio disk cache short-circuits /api/stream before the resolver;
        # force the redirect path this test is about.
        monkeypatch.setattr(server.audio_disk_cache, "find_cached_file", lambda *a, **k: None)
        monkeypatch.setattr(
            server,
            "resolve_stream_url",
            lambda vid, quality="high": {"stream_url": "javascript:alert(1)"},
        )
        status, headers, data = _json_request(client, "GET", "/api/stream?id=4NRXx6U8ABQ")
        assert status == 502
        assert "Location" not in headers
        assert data["error"] == "Audio stream extraction failed."
    finally:
        pass


# ---------------------------------------------------------------------------
# QR code validation
# ---------------------------------------------------------------------------

@pytest.mark.integration
def test_jukebox_qr_validation(client):
    for bad_code in ("../etc", "BAD CODE", "<script>", "a" * 33, "PARTY;DROP"):
        status, _, data = _json_request(
            client,
            "GET",
            "/api/jukebox/qr?code=" + server.urllib.parse.quote(bad_code),
        )
        assert status == 400, bad_code
        assert data["error"] == "Invalid room code."

    for bad_url in (
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "https://user:pass@example.com/party",
        "ftp://example.com/file",
        "//evil.example/path",
    ):
        status, _, data = _json_request(
            client,
            "GET",
            "/api/jukebox/qr?code=PARTY1&url=" + server.urllib.parse.quote(bad_url, safe=""),
        )
        assert status == 400, bad_url
        assert data["error"] == "Invalid QR target URL."

    status, headers, raw = _request(client, "GET", "/api/jukebox/qr?code=PARTY1")
    assert status == 200
    assert "image/svg+xml" in headers.get("Content-Type", "")
    assert b"<svg" in raw

    status, _, raw = _request(
        client,
        "GET",
        "/api/jukebox/qr?code=PARTY1&url="
        + server.urllib.parse.quote("https://songbuddy-swart.vercel.app/#party=PARTY1", safe=""),
    )
    assert status == 200
    assert b"<svg" in raw


# ---------------------------------------------------------------------------
# Registration validation
# ---------------------------------------------------------------------------

@pytest.mark.integration
def test_register_rejects_invalid_name_and_email(client, monkeypatch):
    monkeypatch.setattr(server, "save_users", lambda: None)
    invalid_payloads = [
        {"username": "sec_bad_email", "password": "ValidPass123!", "email": "not-an-email"},
        {"username": "sec_bad_email2", "password": "ValidPass123!", "email": "a@b"},
        {"username": "sec_bad_email3", "password": "ValidPass123!", "email": "user@example.com\r\nBcc: x@y.com"},
        {"username": "sec_long_name", "password": "ValidPass123!", "name": "A" * 101},
        {"username": "ab", "password": "ValidPass123!"},
        {"username": "sec_<xss>", "password": "ValidPass123!"},
    ]
    for payload in invalid_payloads:
        status, _, data = _json_request(client, "POST", "/api/auth/register", body=json.dumps(payload))
        assert status == 400, payload
        assert "error" in data
        assert payload["username"] not in server.USERS_DB


@pytest.mark.integration
def test_register_sanitizes_name_and_email(client, monkeypatch):
    username = "sec_hardening_user"
    monkeypatch.setattr(server, "save_users", lambda: None)
    server.USERS_DB.pop(username, None)
    try:
        status, _, data = _json_request(
            client,
            "POST",
            "/api/auth/register",
            body=json.dumps({
                "username": username,
                "password": "ValidPass123!",
                "name": "  Alice <b>Admin</b>\x00  ",
                "email": "  Alice@Example.COM ",
            }),
        )
        assert status == 201
        assert data["username"] == username
        stored = server.USERS_DB[username]
        assert "<" not in stored["name"] and ">" not in stored["name"] and "\x00" not in stored["name"]
        assert stored["name"] == "Alice bAdmin/b"
        assert stored["email"] == "alice@example.com"

        # Duplicate registration is rejected with 409.
        status, _, data = _json_request(
            client,
            "POST",
            "/api/auth/register",
            body=json.dumps({"username": username, "password": "ValidPass123!"}),
        )
        assert status == 409
    finally:
        server.USERS_DB.pop(username, None)


@pytest.mark.unit
def test_credentials_validator_optional_fields():
    base = {"username": "valid_user", "password": "ValidPass123!"}
    v = UserCredentialsValidator(**base)
    assert v.name is None and v.email is None

    blank = UserCredentialsValidator(**base, name=" \x00\t ", email="  ")
    assert blank.name is None and blank.email is None

    cleaned = UserCredentialsValidator(**base, name='  Bob "The Builder" <script>  ', email="Bob+Tag@Example.COM")
    assert cleaned.name == "Bob The Builder script"
    assert cleaned.email == "bob+tag@example.com"

    for bad_email in ("plainaddress", "a@b", "@example.com", "a@.com", "a b@example.com"):
        with pytest.raises(ValidationError):
            UserCredentialsValidator(**base, email=bad_email)


# ---------------------------------------------------------------------------
# URL policy + version helpers
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_allowed_http_url_policy():
    assert server._is_allowed_http_url("https://songbuddy-swart.vercel.app")
    assert server._is_allowed_http_url("http://192.168.1.10:8000/api")
    assert server._is_allowed_http_url("https://example.com/path?x=1#frag")

    for bad in (
        None,
        123,
        "",
        "   ",
        "javascript:alert(1)",
        "data:text/html,<b>x</b>",
        "ftp://example.com/file",
        "file:///etc/passwd",
        "https://user:pass@example.com",
        "https://user@example.com",
        "https://exa\nmple.com",
        "/relative/path",
        "https://" + "a" * 2100 + ".com",
    ):
        assert server._is_allowed_http_url(bad) is False, bad


@pytest.mark.unit
def test_expected_package_version_normalization():
    assert expected_package_version("1.4") == "1.4.0"
    assert expected_package_version("1.4.1") == "1.4.1"
    assert expected_package_version("2") == "2"
    assert expected_package_version("") == ""
    assert expected_package_version(None) == ""


@pytest.mark.unit
def test_android_backup_and_file_provider_hardening():
    manifest = (ROOT / "mobile/android/app/src/main/AndroidManifest.xml").read_text(encoding="utf-8")
    assert 'android:allowBackup="false"' in manifest
    assert 'android:fullBackupContent="@xml/backup_rules"' in manifest
    assert 'android:dataExtractionRules="@xml/data_extraction_rules"' in manifest
    assert (ROOT / "mobile/android/app/src/main/res/xml/backup_rules.xml").is_file()
    assert (ROOT / "mobile/android/app/src/main/res/xml/data_extraction_rules.xml").is_file()

    file_paths = (ROOT / "mobile/android/app/src/main/res/xml/file_paths.xml").read_text(encoding="utf-8")
    assert "Pictures" in file_paths
    assert "external-path" not in file_paths

    network_config = (
        ROOT / "mobile/android/app/src/main/res/xml/network_security_config.xml"
    ).read_text(encoding="utf-8")
    assert "<base-config" in network_config
    assert "<trust-anchors>" in network_config
