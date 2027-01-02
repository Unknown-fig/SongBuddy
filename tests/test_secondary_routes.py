"""Tests for the opt-in /api/secondary/* endpoints.

All resolver/proxy work is monkeypatched — no live YouTube or CDN traffic.
Feature-off behavior (404 for every method) is covered by test_feature_flags.py
against a real subprocess started with ENABLE_SECONDARY_PLAYBACK=false.
"""
from __future__ import annotations

import json

import pytest

import server

VIDEO_ID = "4NRXx6U8ABQ"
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


def _sample_secondary_info(video_id: str = VIDEO_ID) -> dict:
    return {
        "stream_url": (
            f"https://rr1---sn-test.googlevideo.com/videoplayback?id={video_id}"
            "&itag=251&expire=9999999999&sig=abc"
        ),
        "title": "Secondary Song",
        "artist": "Secondary Artist",
        "duration": 205,
        "acodec": "opus",
        "abr": 141,
        "ext": "webm",
        "itag": 251,
        "content_length": 3347570,
        "source": "secondary_innertube_visionos",
        "expires_at": 9999999999,
        "range_capable": True,
        "client": "VISIONOS",
        "clients_tried": ["WEB_REMIX:UNPLAYABLE", "VISIONOS:ok"],
    }


def _install_fake_secondary_resolver(monkeypatch, result=None, error: Exception | None = None):
    calls = []

    def fake_resolve(video_id, quality="high", force_refresh=False):
        calls.append((video_id, quality, force_refresh))
        if error is not None:
            raise error
        return result

    monkeypatch.setattr(server, "_resolve_secondary_stream", fake_resolve)
    return calls


# ---------------------------------------------------------------------------
# Route wiring and feature gating metadata
# ---------------------------------------------------------------------------


@pytest.mark.unit
def test_secondary_routes_share_api_stream_rate_limit_bucket():
    for path in ("/api/secondary/status", "/api/secondary/resolve", "/api/secondary/stream"):
        assert server.RATE_LIMIT_ROUTE_KEYS[path] == "api_stream"
        assert server.resolve_rate_limit_key("GET", path) == "api_stream"


@pytest.mark.unit
def test_secondary_feature_prefix_is_registered():
    entries = dict(server.FEATURE_ROUTES)
    assert "/api/secondary" in entries
    # conftest enables the flag for the test process.
    assert entries["/api/secondary"] is True
    assert server._is_disabled_feature_path("/api/secondary/resolve") is False


@pytest.mark.unit
def test_health_payload_keys_are_unchanged(client, monkeypatch):
    _enable_production(monkeypatch)
    status, _, data = _json_request(client, "GET", "/api/health")
    assert status == 200
    assert set(data.keys()) == {"status", "demo_account_enabled"}


@pytest.mark.integration
def test_secondary_status_route_is_public_and_reports_enabled(client, monkeypatch):
    _enable_production(monkeypatch)
    status, headers, data = _json_request(client, "GET", "/api/secondary/status")
    assert status == 200
    assert headers.get("Content-Type", "").startswith("application/json")
    assert data == {"enabled": True, "version": 1}


@pytest.mark.integration
def test_secondary_routes_use_api_stream_rate_limit_bucket(client, monkeypatch):
    _enable_production(monkeypatch)
    calls = _install_fake_secondary_resolver(monkeypatch, result=_sample_secondary_info())
    recorded = []

    def deny(client_id, endpoint="default", user_id=None):
        recorded.append(endpoint)
        return False, {"error": "rate_limit_exceeded", "retry_after": 9}

    monkeypatch.setattr(server.RATE_LIMITER, "is_allowed", deny)

    status, headers, _ = _json_request(client, "GET", f"/api/secondary/resolve?id={VIDEO_ID}")

    assert status == 429
    assert headers.get("Retry-After") == "9"
    assert recorded == ["api_stream"]
    assert calls == []


# ---------------------------------------------------------------------------
# /api/secondary/resolve
# ---------------------------------------------------------------------------


@pytest.mark.integration
def test_secondary_resolve_success_payload_shape(client, monkeypatch):
    _enable_production(monkeypatch)
    calls = _install_fake_secondary_resolver(monkeypatch, result=_sample_secondary_info())

    status, headers, data = _json_request(
        client, "GET", f"/api/secondary/resolve?id={VIDEO_ID}"
    )

    assert status == 200
    assert headers.get("Content-Type", "").startswith("application/json")
    assert set(data.keys()) == EXPECTED_FIELDS
    assert data == {
        "id": VIDEO_ID,
        "stream_url": _sample_secondary_info()["stream_url"],
        "title": "Secondary Song",
        "artist": "Secondary Artist",
        "duration": 205,
        "ext": "webm",
        "acodec": "opus",
        "abr": 141,
        "itag": 251,
        "content_length": 3347570,
        "source": "secondary_innertube_visionos",
        "expires_at": 9999999999,
        "quality": "high",
    }
    assert "range_capable" not in data
    assert "clients_tried" not in data
    assert calls == [(VIDEO_ID, "high", False)]


@pytest.mark.integration
@pytest.mark.parametrize(
    "query,expected_quality",
    [
        ("", "high"),
        ("&quality=high", "high"),
        ("&quality=low", "low"),
        ("&quality=auto", "auto"),
        ("&quality=LOW", "low"),
        ("&quality=Auto", "auto"),
    ],
)
def test_secondary_resolve_quality_validation_and_echo(client, monkeypatch, query, expected_quality):
    _enable_production(monkeypatch)
    calls = _install_fake_secondary_resolver(monkeypatch, result=_sample_secondary_info())

    status, _, data = _json_request(
        client, "GET", f"/api/secondary/resolve?id={VIDEO_ID}{query}"
    )

    assert status == 200
    assert data["quality"] == expected_quality
    assert calls == [(VIDEO_ID, expected_quality, False)]


@pytest.mark.integration
@pytest.mark.parametrize("quality", ["medium", "med", "ultra", "", "HIGHEST", "low;drop"])
def test_secondary_resolve_rejects_invalid_quality(client, monkeypatch, quality):
    _enable_production(monkeypatch)
    calls = _install_fake_secondary_resolver(monkeypatch, result=_sample_secondary_info())

    status, _, data = _json_request(
        client, "GET", f"/api/secondary/resolve?id={VIDEO_ID}&quality={quality}"
    )

    assert status == 400
    assert "error" in data
    assert calls == []


@pytest.mark.integration
@pytest.mark.parametrize(
    "query",
    [
        "",
        "id=",
        "id=bad",
        "id=4NRXx6U8AB",
        "id=4NRXx6U8ABQX",
        "id=4NRXx6U8ABQ%20",
        "id=../../etc/passwd",
        "id=%3Cscript%3Ealert(1)%3C/script%3E",
        f"id={VIDEO_ID}&id=bad",
    ],
)
def test_secondary_resolve_rejects_invalid_or_duplicate_id(client, monkeypatch, query):
    _enable_production(monkeypatch)
    calls = _install_fake_secondary_resolver(monkeypatch, result=_sample_secondary_info())
    path = "/api/secondary/resolve" + ("?" + query if query else "")

    status, _, data = _json_request(client, "GET", path)

    assert status == 400
    assert "error" in data
    assert calls == []


@pytest.mark.integration
def test_secondary_resolve_derives_expires_at_from_url_when_missing(client, monkeypatch):
    _enable_production(monkeypatch)
    info = _sample_secondary_info()
    info.pop("expires_at")
    _install_fake_secondary_resolver(monkeypatch, result=info)

    status, _, data = _json_request(client, "GET", f"/api/secondary/resolve?id={VIDEO_ID}")

    assert status == 200
    assert data["expires_at"] == 9999999999


@pytest.mark.integration
def test_secondary_resolve_upstream_exception_returns_sanitized_502(client, monkeypatch):
    _enable_production(monkeypatch)
    marker = "SECRET_SECONDARY_MARKER_9f2a"
    _install_fake_secondary_resolver(monkeypatch, error=RuntimeError(f"boom {marker}"))

    status, headers, data = _json_request(
        client, "GET", f"/api/secondary/resolve?id={VIDEO_ID}"
    )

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
        {"stream_url": None},
        {"stream_url": ""},
        {"stream_url": 12345},
        {"stream_url": "javascript:alert(1)"},
        {"stream_url": "data:audio/webm;base64,AAAA"},
        {"stream_url": "ftp://cdn.example/audio.webm"},
        {"stream_url": "//cdn.example/audio.webm"},
        {"stream_url": "https://user:pass@cdn.example/audio.webm"},
    ],
)
def test_secondary_resolve_invalid_results_return_sanitized_502(client, monkeypatch, resolver_result):
    _enable_production(monkeypatch)
    _install_fake_secondary_resolver(monkeypatch, result=resolver_result)

    status, _, data = _json_request(client, "GET", f"/api/secondary/resolve?id={VIDEO_ID}")

    assert status == 502
    assert data == {"error": "Audio stream extraction failed."}


# ---------------------------------------------------------------------------
# /api/secondary/stream
# ---------------------------------------------------------------------------


@pytest.mark.integration
def test_secondary_stream_proxies_resolved_info(client, monkeypatch):
    _enable_production(monkeypatch)
    info = _sample_secondary_info()
    calls = _install_fake_secondary_resolver(monkeypatch, result=info)
    proxied = []

    def fake_proxy(handler, video_id, quality, stream_info):
        proxied.append((video_id, quality, stream_info))
        handler.send_json_response({"proxied": True, "id": video_id, "quality": quality})

    monkeypatch.setattr(server, "_proxy_secondary_audio_stream", fake_proxy)

    status, _, data = _json_request(
        client, "GET", f"/api/secondary/stream?id={VIDEO_ID}&quality=low&attempt=2"
    )

    assert status == 200
    assert data == {"proxied": True, "id": VIDEO_ID, "quality": "low"}
    assert calls == [(VIDEO_ID, "low", False)]
    assert len(proxied) == 1
    assert proxied[0][0] == VIDEO_ID
    assert proxied[0][1] == "low"
    assert proxied[0][2] is info


@pytest.mark.integration
@pytest.mark.parametrize(
    "query",
    [
        "",
        "id=bad",
        f"id={VIDEO_ID}&id={VIDEO_ID}",
        f"id={VIDEO_ID}&quality=bogus",
        f"id={VIDEO_ID}&quality=",
    ],
)
def test_secondary_stream_validates_id_and_quality(client, monkeypatch, query):
    _enable_production(monkeypatch)
    calls = _install_fake_secondary_resolver(monkeypatch, result=_sample_secondary_info())
    proxied = []
    monkeypatch.setattr(
        server, "_proxy_secondary_audio_stream",
        lambda *args: proxied.append(args),
    )
    path = "/api/secondary/stream" + ("?" + query if query else "")

    status, _, _ = _json_request(client, "GET", path)

    assert status == 400
    assert calls == []
    assert proxied == []


@pytest.mark.integration
def test_secondary_stream_resolver_failure_returns_sanitized_502(client, monkeypatch):
    _enable_production(monkeypatch)
    marker = "SECRET_STREAM_MARKER_3b7c"
    _install_fake_secondary_resolver(monkeypatch, error=RuntimeError(f"boom {marker}"))
    proxied = []
    monkeypatch.setattr(server, "_proxy_secondary_audio_stream", lambda *args: proxied.append(args))

    status, _, data = _json_request(
        client, "GET", f"/api/secondary/stream?id={VIDEO_ID}&quality=high"
    )

    assert status == 502
    assert data == {"error": "Audio stream extraction failed."}
    assert marker not in json.dumps(data)
    assert proxied == []


@pytest.mark.integration
def test_secondary_stream_null_resolution_returns_502_without_proxy(client, monkeypatch):
    _enable_production(monkeypatch)
    _install_fake_secondary_resolver(monkeypatch, result=None)
    proxied = []
    monkeypatch.setattr(server, "_proxy_secondary_audio_stream", lambda *args: proxied.append(args))

    status, _, data = _json_request(client, "GET", f"/api/secondary/stream?id={VIDEO_ID}")

    assert status == 502
    assert data == {"error": "Audio stream extraction failed."}
    assert proxied == []


# ---------------------------------------------------------------------------
# Relay refresh stays inside secondary playback
# ---------------------------------------------------------------------------


@pytest.mark.unit
def test_secondary_relay_refresh_uses_secondary_resolver_only(monkeypatch):
    assert server._SecondaryAudioStreamRelay._refresh_url is not server._AudioStreamRelay._refresh_url

    fresh = _sample_secondary_info()
    fresh["stream_url"] = "https://rr2---sn-fresh.googlevideo.com/videoplayback?expire=9999999999&itag=251"
    fresh["source"] = "secondary_innertube_android_vr"
    calls = []

    def fake_secondary(video_id, quality="high", force_refresh=False):
        calls.append((video_id, quality, force_refresh))
        if len(calls) == 1:
            return fresh
        return {"stream_url": "ftp://not-allowed.example/audio"}

    def primary_must_not_be_called(*args, **kwargs):
        raise AssertionError("primary resolve_stream_url must not be called by secondary relay")

    monkeypatch.setattr(server, "_resolve_secondary_stream", fake_secondary)
    monkeypatch.setattr(server, "resolve_stream_url", primary_must_not_be_called)

    relay = server._SecondaryAudioStreamRelay(
        None, VIDEO_ID, "high", _sample_secondary_info()
    )
    assert relay._refresh_url() is True
    assert relay.stream_url == fresh["stream_url"]
    assert relay.stream_info["source"] == "secondary_innertube_android_vr"
    assert calls == [(VIDEO_ID, "high", True)]
    # One refresh per relay instance.
    assert relay._refresh_url() is False
    assert len(calls) == 1

    bad = server._SecondaryAudioStreamRelay(
        None, VIDEO_ID, "low", _sample_secondary_info()
    )
    assert bad._refresh_url() is False
    assert bad.stream_url == _sample_secondary_info()["stream_url"]
    assert calls[-1] == (VIDEO_ID, "low", True)


@pytest.mark.unit
def test_secondary_relay_refresh_swallows_resolver_errors(monkeypatch):
    def boom(*args, **kwargs):
        raise RuntimeError("resolver exploded")

    monkeypatch.setattr(server, "_resolve_secondary_stream", boom)
    relay = server._SecondaryAudioStreamRelay(
        None, VIDEO_ID, "high", _sample_secondary_info()
    )
    assert relay._refresh_url() is False
    assert relay.stream_url == _sample_secondary_info()["stream_url"]
