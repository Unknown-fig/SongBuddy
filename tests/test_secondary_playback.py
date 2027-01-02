"""Unit tests for the opt-in secondary playback resolver.

No network access: all InnerTube traffic is served by small fake sessions so
client ordering, signature/nsig handling, format selection, caching, visitor
rotation, and fallback classification stay deterministic.
"""
from __future__ import annotations

import threading
import time
import types
import urllib.parse

import pytest

import secondary_playback as sp


# ---------------------------------------------------------------------------
# Pure helpers
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "raw,expected",
    [
        ("high", "high"),
        ("HIGH", "high"),
        ("low", "low"),
        ("auto", "auto"),
        ("medium", "auto"),
        ("med", "auto"),
        ("", "high"),
        (None, "high"),
        ("ultra", "high"),
    ],
)
def test_normalize_quality(raw, expected):
    assert sp.normalize_quality(raw) == expected


def test_is_allowed_video_id():
    assert sp.is_allowed_video_id("4NRXx6U8ABQ")
    assert sp.is_allowed_video_id("kJQP7kiw5Fk")
    for bad in ("", None, 123, "short", "4NRXx6U8ABQX", "4NRXx6U8AB!", "4NRXx6U8ABQ "):
        assert not sp.is_allowed_video_id(bad)


def test_parse_expire_epoch_only_reads_expire_param():
    assert sp.parse_expire_epoch("https://rr1.googlevideo.com/videoplayback?expire=1893456000&id=x") == 1893456000
    assert sp.parse_expire_epoch("https://rr1.googlevideo.com/videoplayback?id=x&expire=1893456000#frag") == 1893456000
    assert sp.parse_expire_epoch("https://rr1.googlevideo.com/videoplayback?expire=0") is None
    assert sp.parse_expire_epoch("https://rr1.googlevideo.com/videoplayback?notexpire=1893456000") is None
    assert sp.parse_expire_epoch(None) is None


def test_parse_cipher_handles_url_encoded_cipher():
    raw = (
        "s=ABC%3D&sp=sig&url=https%3A%2F%2Frr1.googlevideo.com%2Fvideoplayback%3Fid%3Dabc"
        "%26expire%3D1893456000%26n%3Dxyz"
    )
    parsed = sp.parse_cipher(raw)
    assert parsed is not None
    assert parsed["s"] == "ABC="
    assert parsed["sp"] == "sig"
    assert parsed["url"].startswith("https://rr1.googlevideo.com/videoplayback?")
    assert "expire=1893456000" in parsed["url"]
    assert "n=xyz" in parsed["url"]
    assert sp.parse_cipher("") is None
    assert sp.parse_cipher("not-a-cipher") is None
    assert sp.parse_cipher("s=ABC") is None


def test_apply_cipher_direct_url_without_transform():
    fmt = {"url": "https://rr1.googlevideo.com/videoplayback?id=1&expire=1893456000"}
    out = sp.apply_cipher(fmt)
    assert out["url"] == fmt["url"]
    assert out["cipher_used"] is False
    assert out["signature_applied"] is False
    assert out["nsig_present"] is False


def test_apply_cipher_applies_signature_decoder_and_replaces_sig_param():
    cipher = urllib.parse.urlencode({
        "s": "ABC==",
        "sp": "signature",
        "url": "https://rr1.googlevideo.com/videoplayback?id=1&sig=old&expire=1893456000",
    })
    fmt = {"signatureCipher": cipher}
    seen = []

    def decode(value):
        seen.append(value)
        return "decoded+value/1"

    out = sp.apply_cipher(fmt, signature_decoder=decode)
    assert seen == ["ABC=="]
    assert out["cipher_used"] is True
    assert out["signature_applied"] is True
    parsed = urllib.parse.parse_qs(urllib.parse.urlsplit(out["url"]).query)
    assert parsed["id"] == ["1"]
    assert parsed["expire"] == ["1893456000"]
    assert parsed["signature"] == ["decoded+value/1"]
    assert "sig" not in parsed


def test_apply_cipher_skips_signed_format_without_decoder():
    cipher = urllib.parse.urlencode({
        "s": "ABC",
        "sp": "sig",
        "url": "https://rr1.googlevideo.com/videoplayback?id=1",
    })
    assert sp.apply_cipher({"signatureCipher": cipher}) is None
    assert sp.apply_cipher({"signatureCipher": cipher}, signature_decoder=lambda _: None) is None


def test_apply_cipher_transforms_nsig_without_invalidating_url_on_failure():
    fmt = {"url": "https://rr1.googlevideo.com/videoplayback?id=1&n=old+token&expire=1893456000"}
    out = sp.apply_cipher(fmt, nsig_decoder=lambda value: "new-token")
    assert out["nsig_present"] is True
    assert out["nsig_applied"] is True
    query = urllib.parse.parse_qs(urllib.parse.urlsplit(out["url"]).query)
    assert query["n"] == ["new-token"]
    assert query["expire"] == ["1893456000"]

    unmodified = sp.apply_cipher(fmt)
    assert unmodified["url"] == fmt["url"]
    assert unmodified["nsig_present"] is True
    assert unmodified["nsig_applied"] is False


def test_rank_audio_formats_prefers_251_then_aac_then_other_audio():
    formats = [
        {"itag": 249, "mimeType": "audio/webm; codecs=\"opus\"", "bitrate": 50000, "url": "https://cdn/249"},
        {"itag": 140, "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"", "bitrate": 130000, "url": "https://cdn/140"},
        {"itag": 251, "mimeType": "audio/webm; codecs=\"opus\"", "bitrate": 140000, "url": "https://cdn/251"},
        {"itag": 137, "mimeType": "video/mp4; codecs=\"avc1\"", "bitrate": 3000000, "url": "https://cdn/137"},
    ]
    ranked = sp.rank_audio_formats(formats, "high")
    assert [f["itag"] for f in ranked] == [251, 140, 249]
    assert sp.select_audio_format(formats, "high")["itag"] == 251

    no_251 = [f for f in formats if f["itag"] != 251]
    assert sp.select_audio_format(no_251, "high")["itag"] == 140

    low = sp.select_audio_format(formats, "low")
    assert low["itag"] == 249
    auto = sp.select_audio_format(formats, "auto")
    assert auto["itag"] == 251


def _player_payload(formats, status="OK"):
    return {
        "playabilityStatus": {"status": status},
        "videoDetails": {
            "title": "Test Song",
            "author": "Test Artist",
            "lengthSeconds": "201",
        },
        "streamingData": {"adaptiveFormats": formats},
    }


def _audio_format(itag=251, url="https://rr1.googlevideo.com/videoplayback?expire=1893456000", **extra):
    mime = "audio/webm; codecs=\"opus\"" if itag in (249, 250, 251) else "audio/mp4; codecs=\"mp4a.40.2\""
    base = {
        "itag": itag,
        "mimeType": mime,
        "bitrate": 143140 if itag == 251 else 130445,
        "contentLength": "3347570",
        "url": url,
    }
    base.update(extra)
    return base


def test_extract_player_result_maps_fields():
    profile = next(p for p in sp.CLIENT_PROFILES if p.name == "VISIONOS")
    result = sp.extract_player_result(_player_payload([_audio_format()]), profile, "4NRXx6U8ABQ", "high")
    assert result["stream_url"] == "https://rr1.googlevideo.com/videoplayback?expire=1893456000"
    assert result["title"] == "Test Song"
    assert result["artist"] == "Test Artist"
    assert result["duration"] == 201
    assert result["ext"] == "webm"
    assert result["acodec"] == "opus"
    assert result["abr"] == 143
    assert result["itag"] == 251
    assert result["content_length"] == 3347570
    assert result["expires_at"] == 1893456000
    assert result["source"] == "secondary_innertube_visionos"
    assert result["range_capable"] is True


def test_extract_player_result_rejects_non_ok_or_missing_streaming():
    profile = sp.CLIENT_PROFILES[0]
    assert sp.extract_player_result(_player_payload([_audio_format()], status="LOGIN_REQUIRED"), profile, "4NRXx6U8ABQ") is None
    assert sp.extract_player_result({"playabilityStatus": {"status": "OK"}}, profile, "4NRXx6U8ABQ") is None
    assert sp.extract_player_result(None, profile, "4NRXx6U8ABQ") is None


def test_extract_player_result_skips_unplayable_cipher_format_for_aac_fallback():
    profile = sp.CLIENT_PROFILES[0]
    cipher = urllib.parse.urlencode({
        "s": "TOKEN",
        "sp": "sig",
        "url": "https://rr1.googlevideo.com/videoplayback?itag=251&expire=1893456000",
    })
    formats = [
        _audio_format(251, url=None, signatureCipher=cipher),
        _audio_format(140, url="https://rr2.googlevideo.com/videoplayback?itag=140&expire=1893456000"),
    ]
    for fmt in formats:
        if fmt.get("url") is None:
            fmt.pop("url", None)
    result = sp.extract_player_result(_player_payload(formats), profile, "4NRXx6U8ABQ", "high")
    assert result["itag"] == 140
    assert result["ext"] == "m4a"
    assert result["acodec"] == "aac"


def test_extract_player_result_with_signature_decoder():
    profile = sp.CLIENT_PROFILES[0]
    cipher = urllib.parse.urlencode({
        "s": "TOKEN",
        "sp": "sig",
        "url": "https://rr1.googlevideo.com/videoplayback?itag=251&expire=1893456000",
    })
    payload = _player_payload([{
        "itag": 251,
        "mimeType": "audio/webm; codecs=\"opus\"",
        "bitrate": 143140,
        "signatureCipher": cipher,
    }])
    assert sp.extract_player_result(payload, profile, "4NRXx6U8ABQ") is None
    result = sp.extract_player_result(
        payload, profile, "4NRXx6U8ABQ", signature_decoder=lambda value: value.lower()
    )
    assert result["signature_applied"] is True
    assert "sig=token" in result["stream_url"]


def test_is_url_entry_fresh_enforces_margin():
    entry = {"stream_url": "https://rr1.googlevideo.com/videoplayback?expire=1000", "expires_at": 1000}
    assert sp.is_url_entry_fresh(entry, now=900, margin_seconds=60)
    assert not sp.is_url_entry_fresh(entry, now=941, margin_seconds=60)
    assert not sp.is_url_entry_fresh({"stream_url": "ftp://x", "expires_at": 2000}, now=0)
    assert not sp.is_url_entry_fresh(None, now=0)


@pytest.mark.parametrize(
    "status,error,reason,expected",
    [
        (502, None, None, True),
        (502, "boom", None, True),
        ("502", None, None, True),
        (404, None, None, False),
        (None, "The operation timed out", None, True),
        (None, TimeoutError("timed out"), None, True),
        (None, None, "MEDIA_ELEMENT_ERROR: Format error", True),
        (None, None, "ERR_BLOCKED_BY_ORB", True),
        (None, "NotSupportedError: no supported source", None, True),
        (None, "NotAllowedError", None, False),
        (None, "AbortError", None, False),
        (None, None, "watchdog_stall", True),
        (None, None, None, False),
    ],
)
def test_should_trigger_fallback(status, error, reason, expected):
    assert sp.should_trigger_fallback(status, error, reason) is expected


# ---------------------------------------------------------------------------
# Resolver with fake sessions
# ---------------------------------------------------------------------------


class FakeClock:
    def __init__(self, start=1_000_000.0):
        self.now = start

    def __call__(self):
        return self.now


class FakeResponse:
    def __init__(self, status_code=200, json_data=None, text=""):
        self.status_code = status_code
        self._json = json_data
        self.text = text

    def json(self):
        if self._json is None:
            raise ValueError("no json")
        return self._json


class FakeSession:
    def __init__(self, handler):
        self.handler = handler
        self.calls = []
        self.cookies = FakeCookies()

    def get(self, url, **kwargs):
        self.calls.append(("GET", url, kwargs))
        return self.handler("GET", url, kwargs)

    def post(self, url, **kwargs):
        self.calls.append(("POST", url, kwargs))
        return self.handler("POST", url, kwargs)


class FakeCookies:
    def __init__(self):
        self.cleared = 0

    def clear(self):
        self.cleared += 1


WATCH_HTML = '<script>var x = {"VISITOR_DATA": "VISITOR_123"};</script>'


def _profile(name="TEST", needs_visitor=False):
    return sp.ClientProfile(
        name=name,
        version="1.0",
        client_id="1",
        user_agent="TestAgent/1.0",
        needs_visitor=needs_visitor,
    )


def test_resolver_walks_clients_gets_visitor_and_caches():
    clock = FakeClock()
    requested_clients = []

    def handler(method, url, kwargs):
        if method == "GET" and url == sp.WATCH_URL:
            return FakeResponse(200, text=WATCH_HTML)
        if method == "POST" and url == sp.PLAYER_URL:
            body = kwargs["json"]
            client_name = body["context"]["client"]["clientName"]
            requested_clients.append(client_name)
            if client_name == "WEB_REMIX":
                return FakeResponse(200, json_data=_player_payload([], status="UNPLAYABLE"))
            if client_name == "VISION":
                assert body["context"]["client"]["visitorData"] == "VISITOR_123"
                assert kwargs["headers"]["X-Goog-Visitor-Id"] == "VISITOR_123"
                return FakeResponse(200, json_data=_player_payload([_audio_format(140)]))
        raise AssertionError((method, url))

    session = FakeSession(handler)
    resolver = sp.SecondaryPlaybackResolver(
        session=session,
        profiles=(_profile("WEB_REMIX"), _profile("VISION", needs_visitor=True)),
        clock=clock,
    )

    result = resolver.resolve("4NRXx6U8ABQ", "high")
    assert result is not None
    assert result["client"] == "VISION"
    assert result["itag"] == 140
    assert result["clients_tried"] == ["WEB_REMIX:UNPLAYABLE", "VISION:ok"]
    assert requested_clients == ["WEB_REMIX", "VISION"]
    assert resolver.last_attempts == result["clients_tried"]

    post_count = len([c for c in session.calls if c[0] == "POST"])
    watch_count = len([c for c in session.calls if c[1] == sp.WATCH_URL])
    cached = resolver.resolve("4NRXx6U8ABQ", "high")
    assert cached["stream_url"] == result["stream_url"]
    assert len([c for c in session.calls if c[0] == "POST"]) == post_count
    assert len([c for c in session.calls if c[1] == sp.WATCH_URL]) == watch_count

    # Cached entry stays warm until the 60s expiry margin.
    assert resolver.cached("4NRXx6U8ABQ", "high") is not None
    clock.now += 10_000  # expires at 1_893_456_000; fake epoch is far below, still fresh
    assert resolver.cached("4NRXx6U8ABQ", "high") is not None

    # Explicit invalidation drops it and forces a fresh resolve.
    assert resolver.invalidate("4NRXx6U8ABQ", "high") is True
    assert resolver.cached("4NRXx6U8ABQ", "high") is None
    assert resolver.resolve("4NRXx6U8ABQ", "high") is not None
    assert len([c for c in session.calls if c[0] == "POST"]) == post_count + 2


def test_resolver_cache_expires_and_skips_stale_entry():
    clock = FakeClock(start=1_893_455_000.0)  # 1000s before expire

    def handler(method, url, kwargs):
        assert method == "POST"
        return FakeResponse(200, json_data=_player_payload([_audio_format(251)]))

    resolver = sp.SecondaryPlaybackResolver(
        session=FakeSession(handler),
        profiles=(_profile("ONLY"),),
        clock=clock,
    )
    first = resolver.resolve("4NRXx6U8ABQ", "high")
    assert first is not None
    assert resolver.cached("4NRXx6U8ABQ", "high") is not None

    clock.now = 1_893_455_960.0  # only 40s before expiry -> inside 60s safety margin
    assert resolver.cached("4NRXx6U8ABQ", "high") is None
    assert resolver.resolve("4NRXx6U8ABQ", "high") is not None


def test_resolver_rotates_visitor_once_when_vision_profile_challenged():
    clock = FakeClock()
    visitor_calls = {"watch": 0, "player": 0}

    def handler(method, url, kwargs):
        if method == "GET" and url == sp.WATCH_URL:
            visitor_calls["watch"] += 1
            return FakeResponse(200, text=f'{{"VISITOR_DATA": "V{visitor_calls["watch"]}"}}')
        if method == "POST" and url == sp.PLAYER_URL:
            visitor_calls["player"] += 1
            body = kwargs["json"]
            if body["context"]["client"]["visitorData"] == "V1":
                return FakeResponse(200, json_data={"playabilityStatus": {"status": "LOGIN_REQUIRED"}})
            assert body["context"]["client"]["visitorData"] == "V2"
            return FakeResponse(200, json_data=_player_payload([_audio_format(251)]))
        raise AssertionError((method, url))

    session = FakeSession(handler)
    resolver = sp.SecondaryPlaybackResolver(
        session=session,
        profiles=(_profile("VISION", needs_visitor=True),),
        clock=clock,
    )
    result = resolver.resolve("4NRXx6U8ABQ", "high")
    assert result is not None
    assert visitor_calls == {"watch": 2, "player": 2}
    assert result["clients_tried"] == ["VISION:LOGIN_REQUIRED", "VISION:ok"]
    assert session.cookies.cleared >= 1


def test_resolver_skips_visitor_profile_when_watch_has_no_visitor():
    def handler(method, url, kwargs):
        if method == "GET" and url == sp.WATCH_URL:
            return FakeResponse(200, text="<html>no token</html>")
        raise AssertionError("player must not be called without visitor")

    resolver = sp.SecondaryPlaybackResolver(
        session=FakeSession(handler),
        profiles=(_profile("VISION", needs_visitor=True),),
    )
    assert resolver.resolve("4NRXx6U8ABQ") is None
    assert resolver.last_attempts == ["VISION:no_visitor"]


def test_resolver_returns_none_after_all_clients_fail():
    def handler(method, url, kwargs):
        return FakeResponse(200, json_data={"playabilityStatus": {"status": "LOGIN_REQUIRED"}})

    resolver = sp.SecondaryPlaybackResolver(
        session=FakeSession(handler),
        profiles=(_profile("A"), _profile("B")),
    )
    assert resolver.resolve("4NRXx6U8ABQ") is None
    assert resolver.last_attempts == ["A:LOGIN_REQUIRED", "B:LOGIN_REQUIRED"]


def test_resolver_dedupes_inflight_and_prefetch_uses_background(monkeypatch):
    started = threading.Event()
    release = threading.Event()

    class SlowResolver(sp.SecondaryPlaybackResolver):
        def _resolve_uncached(self, video_id, quality):
            started.set()
            assert release.wait(2.0)
            return {
                "stream_url": "https://rr1.googlevideo.com/videoplayback?expire=1893456000",
                "expires_at": 1893456000,
                "source": "secondary_innertube_test",
            }

    resolver = SlowResolver(profiles=())
    thread = resolver.prefetch("4NRXx6U8ABQ", "high")
    assert thread is not None
    assert started.wait(2.0)

    results = []

    def worker():
        results.append(resolver.resolve("4NRXx6U8ABQ", "high"))

    workers = [threading.Thread(target=worker) for _ in range(3)]
    for w in workers:
        w.start()
    # Give waiters time to join the in-flight future.
    time.sleep(0.1)
    release.set()
    for w in workers:
        w.join(2.0)
    thread.join(2.0)
    assert len(results) == 3
    assert all(r and r["stream_url"].startswith("https://") for r in results)
    assert resolver.cached("4NRXx6U8ABQ", "high") is not None
    # A fresh cached URL means no new prefetch thread is started.
    assert resolver.prefetch("4NRXx6U8ABQ", "high") is None


def test_default_resolver_singleton_can_reset():
    sp.reset_default_resolver()
    first = sp.get_default_resolver()
    assert sp.get_default_resolver() is first
    sp.reset_default_resolver()
    assert sp.get_default_resolver() is not first
