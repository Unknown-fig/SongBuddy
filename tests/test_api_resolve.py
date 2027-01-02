"""Tests for GET /api/resolve — JSON-only direct stream resolution.

Covers route wiring (anonymous access, rate-limit bucket, Vercel rewrite),
input validation (id / quality), the success payload shape, and 502 error
handling. The underlying resolver is always monkeypatched — no live network.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

import server

ROOT = Path(__file__).resolve().parent.parent

EXPECTED_FIELDS = {
    "id",
    "stream_url",
    "title",
    "artist",
    "duration",
    "ext",
    "acodec",
    "abr",
    "itag",
    "content_length",
    "source",
    "expires_at",
    "quality",
}
VIDEO_ID = "4NRXx6U8ABQ"


def _json_request(client, method: str, path: str, body=None, headers=None):
    hdrs = dict(headers or {})
    if body is not None and "Content-Type" not in hdrs:
        hdrs["Content-Type"] = "application/json"
    client.request(method, path, body=body, headers=hdrs)
    resp = client.getresponse()
    raw = resp.read()
    data = json.loads(raw.decode("utf-8")) if raw else None
    return resp.status, resp.headers, data


def _enable_production(monkeypatch) -> None:
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.delenv("VERCEL", raising=False)


def _sample_stream_info(video_id: str = VIDEO_ID) -> dict:
    return {
        "stream_url": (
            f"https://rr1---sn-test.googlevideo.com/videoplayback?id={video_id}"
            "&expire=9999999999"
        ),
        "title": "Test Song",
        "artist": "Test Artist",
        "duration": 201,
        "acodec": "opus",
        "abr": 144,
        "ext": "webm",
        "itag": 251,
        "content_length": 3347570,
        "source": "innertube_visionos",
        "expires_at": 9999999999,
        "range_capable": True,
    }


def _install_fake_resolver(monkeypatch, result=None, error: Exception | None = None):
    calls = []

    def fake_resolve(video_id, quality="high", force_refresh=False):
        calls.append((video_id, quality))
        if error is not None:
            raise error
        return result

    monkeypatch.setattr(server, "resolve_stream_url", fake_resolve)
    return calls


# ---------------------------------------------------------------------------
# Route wiring
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_resolve_rate_limit_bucket_is_api_stream():
    assert server.resolve_rate_limit_key("GET", "/api/resolve") == "api_stream"
    assert server.RATE_LIMIT_ROUTE_KEYS["/api/resolve"] == "api_stream"


@pytest.mark.unit
def test_vercel_entrypoint_forwards_api_resolve_without_changes():
    config = json.loads((ROOT / "vercel.json").read_text(encoding="utf-8"))
    assert any(
        r.get("source") == "/api/(.*)"
        and r.get("destination") == "/api/index.py?__path__=/api/$1"
        for r in config["rewrites"]
    )
    source = (ROOT / "api" / "index.py").read_text(encoding="utf-8")
    assert "from server import SongBuddyHandler" in source
    assert "class handler(SongBuddyHandler)" in source
    # The Vercel handler must stay a thin subclass: no per-route allowlist and
    # no do_GET override that could drop /api/resolve.
    assert "def do_GET" not in source
    assert "/api/stream" not in source


# ---------------------------------------------------------------------------
# Success payload
# ---------------------------------------------------------------------------

@pytest.mark.integration
def test_resolve_anonymous_success_payload_shape(client, monkeypatch):
    _enable_production(monkeypatch)
    calls = _install_fake_resolver(monkeypatch, result=_sample_stream_info())

    status, headers, data = _json_request(
        client, "GET", f"/api/resolve?id={VIDEO_ID}"
    )

    assert status == 200
    assert headers.get("Content-Type", "").startswith("application/json")
    assert set(data.keys()) == EXPECTED_FIELDS
    assert "range_capable" not in data
    assert data == {
        "id": VIDEO_ID,
        "stream_url": _sample_stream_info()["stream_url"],
        "title": "Test Song",
        "artist": "Test Artist",
        "duration": 201,
        "ext": "webm",
        "acodec": "opus",
        "abr": 144,
        "itag": 251,
        "content_length": 3347570,
        "source": "innertube_visionos",
        "expires_at": 9999999999,
        "quality": "high",
    }
    # Positional video id + keyword quality, exactly one resolver call, no refresh.
    assert calls == [(VIDEO_ID, "high")]


@pytest.mark.integration
@pytest.mark.parametrize(
    "query_quality,expected_quality",
    [
        (None, "high"),
        ("high", "high"),
        ("low", "low"),
        ("auto", "auto"),
        ("LOW", "low"),
        ("Auto", "auto"),
    ],
)
def test_resolve_quality_is_validated_forwarded_and_echoed(
    client, monkeypatch, query_quality, expected_quality
):
    _enable_production(monkeypatch)
    calls = _install_fake_resolver(monkeypatch, result=_sample_stream_info())

    path = f"/api/resolve?id={VIDEO_ID}"
    if query_quality is not None:
        path += f"&quality={query_quality}"
    status, _, data = _json_request(client, "GET", path)

    assert status == 200
    assert data["quality"] == expected_quality
    assert calls == [(VIDEO_ID, expected_quality)]


@pytest.mark.integration
def test_resolve_derives_expires_at_for_fallback_sources(client, monkeypatch):
    _enable_production(monkeypatch)
    fallback_info = {
        "stream_url": "https://piped.example/streams/abc?expire=1893456000&host=cdn",
        "title": "Fallback Song",
        "artist": "Fallback Artist",
        "duration": None,
        "acodec": "opus",
        "abr": 128,
        "ext": "webm",
        "content_length": None,
        "source": "piped_fallback",
    }
    _install_fake_resolver(monkeypatch, result=fallback_info)

    status, _, data = _json_request(
        client, "GET", f"/api/resolve?id={VIDEO_ID}&quality=high"
    )

    assert status == 200
    assert set(data.keys()) == EXPECTED_FIELDS
    assert data["expires_at"] == 1893456000
    assert data["itag"] is None
    assert data["content_length"] is None
    assert data["duration"] is None
    assert data["source"] == "piped_fallback"


@pytest.mark.integration
def test_resolve_missing_expires_at_stays_null_when_url_has_none(client, monkeypatch):
    _enable_production(monkeypatch)
    _install_fake_resolver(
        monkeypatch,
        result={
            "stream_url": "https://cdn.example/audio.webm",
            "source": "piped_fallback",
        },
    )

    status, _, data = _json_request(client, "GET", f"/api/resolve?id={VIDEO_ID}")

    assert status == 200
    assert set(data.keys()) == EXPECTED_FIELDS
    assert data["expires_at"] is None
    assert data["title"] is None
    assert data["artist"] is None
    assert data["ext"] is None
    assert data["acodec"] is None
    assert data["abr"] is None
    assert data["itag"] is None
    assert data["content_length"] is None


# ---------------------------------------------------------------------------
# Input validation
# ---------------------------------------------------------------------------

@pytest.mark.integration
@pytest.mark.parametrize(
    "path",
    [
        "/api/resolve",
        "/api/resolve?",
        "/api/resolve?id=",
        "/api/resolve?id=bad",
        "/api/resolve?id=4NRXx6U8AB",
        "/api/resolve?id=4NRXx6U8ABQX",
        "/api/resolve?id=4NRXx6U8ABQ%20",
        "/api/resolve?id=../../etc/passwd",
        "/api/resolve?id=%3Cscript%3Ealert(1)%3C/script%3E",
        "/api/resolve?id=4NRXx6U8ABQ&id=bad",
    ],
)
def test_resolve_invalid_or_missing_id_returns_json_400(client, monkeypatch, path):
    _enable_production(monkeypatch)
    calls = _install_fake_resolver(monkeypatch, result=_sample_stream_info())

    status, headers, data = _json_request(client, "GET", path)

    assert status == 400, path
    assert headers.get("Content-Type", "").startswith("application/json")
    assert data == {"error": "Invalid YouTube video ID parameter."}
    assert calls == []


@pytest.mark.integration
@pytest.mark.parametrize(
    "quality_value,expected_error",
    [
        ("ultra", "Invalid 'quality' parameter. Allowed values: auto, high, low."),
        ("128", "Invalid 'quality' parameter. Allowed values: auto, high, low."),
        ("medium", "Invalid 'quality' parameter. Allowed values: auto, high, low."),
        ("low,high", "Invalid 'quality' parameter. Allowed values: auto, high, low."),
        ("null", "Invalid 'quality' parameter. Allowed values: auto, high, low."),
        ("", "Invalid 'quality' parameter."),
        ("high%20", "Invalid 'quality' parameter."),
    ],
)
def test_resolve_invalid_quality_returns_json_400(
    client, monkeypatch, quality_value, expected_error
):
    _enable_production(monkeypatch)
    calls = _install_fake_resolver(monkeypatch, result=_sample_stream_info())

    status, headers, data = _json_request(
        client, "GET", f"/api/resolve?id={VIDEO_ID}&quality={quality_value}"
    )

    assert status == 400, quality_value
    assert headers.get("Content-Type", "").startswith("application/json")
    assert data == {"error": expected_error}
    assert calls == []


# ---------------------------------------------------------------------------
# Upstream failures → 502 JSON error (same style as /api/stream)
# ---------------------------------------------------------------------------

@pytest.mark.integration
def test_resolve_upstream_exception_returns_sanitized_502(client, monkeypatch):
    _enable_production(monkeypatch)
    marker = "SECRET_UPSTREAM_MARKER_7c1e"
    _install_fake_resolver(monkeypatch, error=RuntimeError(f"boom {marker}"))

    status, headers, data = _json_request(client, "GET", f"/api/resolve?id={VIDEO_ID}")

    assert status == 502
    assert headers.get("Content-Type", "").startswith("application/json")
    assert data == {"error": "Audio stream extraction failed."}
    assert marker not in json.dumps(data)


@pytest.mark.integration
@pytest.mark.parametrize(
    "resolver_result",
    [
        None,
        {},
        "not-a-dict",
        {"stream_url": None, "title": "No URL"},
        {"stream_url": "", "title": "Empty URL"},
        {"stream_url": 12345},
        {"stream_url": "javascript:alert(1)"},
        {"stream_url": "data:audio/webm;base64,AAAA"},
        {"stream_url": "ftp://cdn.example/audio.webm"},
        {"stream_url": "//cdn.example/audio.webm"},
        {"stream_url": "https://user:pass@cdn.example/audio.webm"},
    ],
)
def test_resolve_invalid_resolver_results_return_502(client, monkeypatch, resolver_result):
    _enable_production(monkeypatch)
    _install_fake_resolver(monkeypatch, result=resolver_result)

    status, headers, data = _json_request(client, "GET", f"/api/resolve?id={VIDEO_ID}")

    assert status == 502
    assert headers.get("Content-Type", "").startswith("application/json")
    assert data == {"error": "Audio stream extraction failed."}


# ---------------------------------------------------------------------------
# Rate limiting
# ---------------------------------------------------------------------------

@pytest.mark.integration
def test_resolve_uses_api_stream_rate_limit_bucket(client, monkeypatch):
    _enable_production(monkeypatch)
    calls = _install_fake_resolver(monkeypatch, result=_sample_stream_info())
    recorded = []

    def deny(client_id, endpoint="default", user_id=None):
        recorded.append(endpoint)
        return False, {"error": "rate_limit_exceeded", "retry_after": 7}

    monkeypatch.setattr(server.RATE_LIMITER, "is_allowed", deny)

    status, headers, _ = _json_request(client, "GET", f"/api/resolve?id={VIDEO_ID}")

    assert status == 429
    assert headers.get("Retry-After") == "7"
    assert recorded == ["api_stream"]
    assert calls == []
