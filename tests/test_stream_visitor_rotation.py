"""Regression tests for VISIONOS visitor-session rotation on stream refresh.

A long-running server that reused its visitorData + watch-page cookies eventually got
VISIONOS media URLs capped at ~768 KiB by googlevideo (later ranges 403), and refreshing
only popped STREAM_CACHE and re-resolved with the same stale session. Forced refreshes must
rotate both the visitor token and the cookie jar.
"""
from __future__ import annotations

import requests

import server


def _player_payload(video_id: str = "J7p4bzqLvCw") -> dict:
    return {
        "playabilityStatus": {"status": "OK"},
        "videoDetails": {
            "title": f"Test Song ({video_id})",
            "author": "Test Artist",
            "lengthSeconds": "201",
        },
        "streamingData": {
            "adaptiveFormats": [
                {
                    "itag": 251,
                    "mimeType": 'audio/webm; codecs="opus"',
                    "bitrate": 144000,
                    "contentLength": "3347570",
                    "url": f"https://rr1---sn-test.googlevideo.com/videoplayback?id={video_id}&expire=9999999999",
                }
            ]
        },
    }


def _watch_page(token: str):
    resp = requests.Response()
    resp.status_code = 200
    resp._content = f'<html><script>var x = {{"VISITOR_DATA":"{token}"}};</script></html>'.encode()
    resp.url = "https://www.youtube.com/watch?v=kTJczUoc26U&hl=en"
    return resp


def _fresh_visitor_state(monkeypatch):
    monkeypatch.setattr(server, "_VISITOR_STATE", {"value": None, "ts": 0.0})
    monkeypatch.setattr(server, "_INNERTUBE_SESSION", requests.Session())
    monkeypatch.setattr(server, "STREAM_CACHE", server.BoundedLRUCache(capacity=20, default_ttl=60))


def test_force_refresh_clears_cookies_and_token_before_watch_fetch(monkeypatch):
    _fresh_visitor_state(monkeypatch)
    server._VISITOR_STATE["value"] = "stale-visitor"
    server._VISITOR_STATE["ts"] = 1.0
    server._INNERTUBE_SESSION.cookies.set("VISITOR_INFO1_LIVE", "old-cookie", domain=".youtube.com")

    seen = {}

    def fake_get(url, **kwargs):
        # The stuck visitor cookie must already be gone when the watch page is requested.
        seen["cookies"] = list(server._INNERTUBE_SESSION.cookies.keys())
        seen["url"] = url
        return _watch_page("fresh-visitor")

    monkeypatch.setattr(server._INNERTUBE_SESSION, "get", fake_get)

    token = server._get_youtube_visitor_data(force_refresh=True)

    assert token == "fresh-visitor"
    assert seen["cookies"] == []
    assert "youtube.com/watch" in seen["url"]
    assert server._VISITOR_STATE["value"] == "fresh-visitor"
    assert server._VISITOR_STATE["ts"] > 0


def test_cached_visitor_is_reused_without_clearing(monkeypatch):
    _fresh_visitor_state(monkeypatch)
    server._VISITOR_STATE["value"] = "cached-visitor"
    server._VISITOR_STATE["ts"] = server.time.time()
    server._INNERTUBE_SESSION.cookies.set("VISITOR_INFO1_LIVE", "keep-me", domain=".youtube.com")

    def fail_get(*args, **kwargs):
        raise AssertionError("watch page must not be fetched while token is fresh")

    monkeypatch.setattr(server._INNERTUBE_SESSION, "get", fail_get)

    assert server._get_youtube_visitor_data() == "cached-visitor"
    assert list(server._INNERTUBE_SESSION.cookies.keys()) == ["VISITOR_INFO1_LIVE"]


def test_rotate_visitor_session_drops_old_cookies_and_fetches_new_token(monkeypatch):
    _fresh_visitor_state(monkeypatch)
    server._VISITOR_STATE["value"] = "stale-visitor"
    server._VISITOR_STATE["ts"] = server.time.time()
    server._INNERTUBE_SESSION.cookies.set("VISITOR_INFO1_LIVE", "old-cookie", domain=".youtube.com")
    calls = []

    def fake_get(url, **kwargs):
        calls.append(list(server._INNERTUBE_SESSION.cookies.keys()))
        return _watch_page("rotated-visitor")

    monkeypatch.setattr(server._INNERTUBE_SESSION, "get", fake_get)

    assert server._rotate_youtube_visitor_session() == "rotated-visitor"
    assert calls == [[]]
    assert server._VISITOR_STATE["value"] == "rotated-visitor"


def test_resolve_stream_url_force_refresh_rotates_visitor(monkeypatch):
    _fresh_visitor_state(monkeypatch)
    calls = []

    def fake_innertube(video_id, quality="high", rotate_visitor=False):
        calls.append({"video_id": video_id, "quality": quality, "rotate_visitor": rotate_visitor})
        return {
            "stream_url": "https://rr1---sn-test.googlevideo.com/videoplayback?expire=9999999999",
            "title": "Song",
            "artist": "Artist",
            "duration": 200,
            "acodec": "opus",
            "abr": 144,
            "ext": "webm",
            "content_length": 1234,
            "source": "innertube_visionos",
            "range_capable": True,
        }

    monkeypatch.setattr(server, "resolve_stream_innertube", fake_innertube)

    server.resolve_stream_url("J7p4bzqLvCw", quality="high", force_refresh=True)
    assert calls[-1] == {"video_id": "J7p4bzqLvCw", "quality": "high", "rotate_visitor": True}

    # A cold cache fill (no force) must NOT pay for visitor rotation.
    server.STREAM_CACHE.pop("J7p4bzqLvCw_high", None)
    server.resolve_stream_url("J7p4bzqLvCw", quality="high")
    assert calls[-1]["rotate_visitor"] is False

    # A warm cache hit must not resolve again.
    before = len(calls)
    server.resolve_stream_url("J7p4bzqLvCw", quality="high")
    assert len(calls) == before


def test_resolve_stream_innertube_rotates_before_visionos_request(monkeypatch):
    _fresh_visitor_state(monkeypatch)
    events = []

    monkeypatch.setattr(
        server,
        "_rotate_youtube_visitor_session",
        lambda: events.append("rotate") or "rotated-visitor",
    )

    def fake_request(client, video_id):
        events.append(f"request:{client['name']}")
        return _player_payload(video_id) if client["name"] == "VISIONOS" else None

    monkeypatch.setattr(server, "_innertube_player_request", fake_request)

    result = server.resolve_stream_innertube("J7p4bzqLvCw", quality="high", rotate_visitor=True)

    assert result is not None
    assert result["range_capable"] is True
    assert result["source"] == "innertube_visionos"
    assert events == ["rotate", "request:VISIONOS"]


def test_resolve_stream_innertube_retries_with_rotation_on_challenge(monkeypatch):
    _fresh_visitor_state(monkeypatch)
    rotations = []
    requests_seen = []

    monkeypatch.setattr(
        server,
        "_rotate_youtube_visitor_session",
        lambda: rotations.append(1) or "retry-visitor",
    )

    def fake_request(client, video_id):
        requests_seen.append(client["name"])
        if len(requests_seen) == 1:
            return {"playabilityStatus": {"status": "LOGIN_REQUIRED", "reason": "Sign in"}}
        return _player_payload(video_id)

    monkeypatch.setattr(server, "_innertube_player_request", fake_request)

    result = server.resolve_stream_innertube("J7p4bzqLvCw", quality="high")

    assert result is not None
    assert requests_seen == ["VISIONOS", "VISIONOS"]
    assert len(rotations) == 1


def test_audio_relay_refresh_forces_rotating_resolution(monkeypatch):
    _fresh_visitor_state(monkeypatch)
    resolved = []

    def fake_resolve(video_id, quality="high", force_refresh=False):
        resolved.append({"video_id": video_id, "quality": quality, "force_refresh": force_refresh})
        return {
            "stream_url": "https://rr2---sn-test.googlevideo.com/videoplayback?expire=9999999999",
            "source": "innertube_visionos",
            "ext": "webm",
            "content_length": 100,
            "range_capable": True,
        }

    monkeypatch.setattr(server, "resolve_stream_url", fake_resolve)
    server.STREAM_CACHE.set("J7p4bzqLvCw_high", {"stream_url": "https://old.example/stream"})

    relay = server._AudioStreamRelay(
        handler=None,
        video_id="J7p4bzqLvCw",
        quality="high",
        stream_info={
            "stream_url": "https://rr1---sn-test.googlevideo.com/videoplayback?expire=9999999999",
            "source": "innertube_visionos",
            "ext": "webm",
            "content_length": 100,
        },
    )

    assert relay._refresh_url() is True
    assert relay.stream_url.startswith("https://rr2---sn-test.googlevideo.com/")
    assert resolved == [{"video_id": "J7p4bzqLvCw", "quality": "high", "force_refresh": True}]
    assert server.STREAM_CACHE.get("J7p4bzqLvCw_high") is None
    # Single refresh per relay (existing contract): second call refuses.
    assert relay._refresh_url() is False
    assert len(resolved) == 1


def test_chunk_fetcher_refresh_forces_rotating_resolution(monkeypatch):
    resolved = []

    def fake_resolve(video_id, quality="high", force_refresh=False):
        resolved.append(force_refresh)
        return {
            "stream_url": "https://rr3---sn-test.googlevideo.com/videoplayback?expire=9999999999",
            "source": "innertube_visionos",
            "ext": "webm",
            "content_length": 100,
        }

    monkeypatch.setattr(server, "resolve_stream_url", fake_resolve)
    fetcher = server._ChunkFetcher(
        "J7p4bzqLvCw",
        "high",
        {"stream_url": "https://rr1---sn-test.googlevideo.com/videoplayback?expire=1"},
    )

    assert fetcher.refresh() is True
    assert resolved == [True]
    assert fetcher.url.startswith("https://rr3---sn-test.googlevideo.com/")
