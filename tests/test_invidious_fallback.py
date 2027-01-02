"""Tests for the Invidious companion proxy fallback used when direct extraction is blocked.

Serverless/datacenter egress IPs get bot-challenged by YouTube on InnerTube and every yt-dlp
client, so the hosted backend asks public Invidious companion mirrors for ``latest_version`` with
``local=true`` (a 302 to a proxied, CORS-enabled, Range-capable media URL) and reads track
metadata from YouTube's public oEmbed endpoint. No live network is used here.
"""
from __future__ import annotations

import json
import urllib.parse

import pytest
import requests

import server

VIDEO_ID = "kJQP7kiw5Fk"
PROXY_URL = (
    "https://yt-comp1.chocolatemoo53.com/videoplayback?expire=1893456000"
    "&ip=203.0.113.7&id=o-test&itag=251&mime=audio%2Fwebm&clen=4605080&dur=282.42"
)
OEMBED_PAYLOAD = {
    "title": "Luis Fonsi - Despacito (Official Music Video)",
    "author_name": "LuisFonsiVEVO",
}


def _media_url(
    itag: str = "251", mime: str = "audio/webm", clen: str = "4605080", dur: str = "282.42"
) -> str:
    query = urllib.parse.urlencode(
        {
            "expire": "1893456000",
            "ip": "203.0.113.7",
            "id": "o-test",
            "itag": itag,
            "mime": mime,
            "clen": clen,
            "dur": dur,
        }
    )
    return f"https://yt-comp1.chocolatemoo53.com/videoplayback?{query}"


class _FakeResponse:
    def __init__(
        self,
        status_code: int = 200,
        payload=None,
        headers: dict | None = None,
        json_error: Exception | None = None,
    ):
        self.status_code = status_code
        self._payload = payload
        self.headers = headers or {}
        self._json_error = json_error

    def json(self):
        if self._json_error is not None:
            raise self._json_error
        return self._payload


def _fresh_caches(monkeypatch):
    monkeypatch.setattr(server, "STREAM_CACHE", server.BoundedLRUCache(capacity=20, default_ttl=60))


# ---------------------------------------------------------------------------
# Quality -> itag selection
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_default_companion_hosts_are_https():
    assert len(server.INVIDIOUS_COMPANION_HOSTS) >= 1
    assert all(host.startswith("https://") for host in server.INVIDIOUS_COMPANION_HOSTS)


@pytest.mark.unit
@pytest.mark.parametrize(
    "quality,expected",
    [
        ("high", (251, 140)),
        ("auto", (251, 140)),
        ("medium", (251, 140)),
        ("low", (249, 250, 140)),
        ("unknown", (251, 140)),
        (None, (251, 140)),
    ],
)
def test_itag_candidates_by_quality(quality, expected):
    assert server._invidious_itag_candidates(quality) == expected


# ---------------------------------------------------------------------------
# Companion 302 Location parsing
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_parse_companion_location_extracts_stream_metadata():
    media = server._parse_invidious_companion_location(PROXY_URL, 251)

    assert media is not None
    assert media["stream_url"] == PROXY_URL
    assert media["duration"] == 282
    assert media["acodec"] == "opus"
    assert media["ext"] == "webm"
    assert media["itag"] == 251
    assert media["abr"] == 148
    assert media["content_length"] == 4605080
    assert media["expires_at"] == 1893456000
    assert media["range_capable"] is True


@pytest.mark.unit
def test_parse_companion_location_maps_aac_m4a_itag():
    media = server._parse_invidious_companion_location(
        _media_url(itag="140", mime="audio/mp4"), 140
    )

    assert media["acodec"] == "aac"
    assert media["ext"] == "m4a"
    assert media["itag"] == 140
    assert media["abr"] == 130


@pytest.mark.unit
def test_parse_companion_location_infers_mime_from_itag_and_tolerates_missing_metrics():
    location = "https://yt-comp1.chocolatemoo53.com/videoplayback?itag=250&expire=1893456000"
    media = server._parse_invidious_companion_location(location, 251)

    assert media["itag"] == 250
    assert media["acodec"] == "opus"
    assert media["ext"] == "webm"
    assert media["abr"] == 80
    assert media["duration"] is None
    assert media["content_length"] is None
    assert media["expires_at"] == 1893456000


@pytest.mark.unit
@pytest.mark.parametrize(
    "bad_location",
    [
        None,
        "",
        "javascript:alert(1)",
        "ftp://cdn.example/videoplayback",
        "//cdn.example/videoplayback",
        "https://user:pass@cdn.example/videoplayback",
        "https://yt-comp1.chocolatemoo53.com/videoplayback?itag=251&mime=video%2Fmp4",
    ],
)
def test_parse_companion_location_rejects_invalid_or_non_audio_locations(bad_location):
    assert server._parse_invidious_companion_location(bad_location, 251) is None


@pytest.mark.unit
def test_parse_companion_location_rejects_overlong_url():
    too_long = PROXY_URL + "&padding=" + ("a" * 4200)
    assert server._parse_invidious_companion_location(too_long, 251) is None


# ---------------------------------------------------------------------------
# Resolver
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_fallback_requests_latest_version_and_reads_oembed_metadata(monkeypatch):
    calls = []

    def fake_get(url, **kwargs):
        calls.append((url, kwargs))
        if url.endswith("/companion/latest_version"):
            return _FakeResponse(302, headers={"Location": PROXY_URL})
        if url == server._INVIDIOUS_OEMBED_URL:
            return _FakeResponse(200, OEMBED_PAYLOAD)
        raise AssertionError(f"unexpected URL {url}")

    monkeypatch.setattr(server, "INVIDIOUS_COMPANION_HOSTS", ("https://comp1.example/",))
    monkeypatch.setattr(server.HTTP_SESSION, "get", fake_get)

    result = server.resolve_stream_fallback(VIDEO_ID, quality="high")

    assert len(calls) == 2
    url, kwargs = calls[0]
    assert url == "https://comp1.example/companion/latest_version"
    assert kwargs["params"] == {"id": VIDEO_ID, "itag": "251", "local": "true"}
    assert kwargs["headers"] == {"User-Agent": server._DESKTOP_UA}
    assert kwargs["timeout"] == server._INVIDIOUS_FALLBACK_TIMEOUT
    assert kwargs["allow_redirects"] is False

    oembed_url, oembed_kwargs = calls[1]
    assert oembed_url == server._INVIDIOUS_OEMBED_URL
    assert oembed_kwargs["params"] == {
        "url": f"https://www.youtube.com/watch?v={VIDEO_ID}",
        "format": "json",
    }
    assert oembed_kwargs["headers"]["Accept"] == "application/json"
    assert "Mozilla/5.0" in oembed_kwargs["headers"]["User-Agent"]

    assert result["stream_url"] == PROXY_URL
    assert result["title"] == "Despacito"
    assert result["artist"] == "Luis Fonsi"
    assert result["duration"] == 282
    assert result["acodec"] == "opus"
    assert result["ext"] == "webm"
    assert result["abr"] == 148
    assert result["itag"] == 251
    assert result["content_length"] == 4605080
    assert result["source"] == "invidious_fallback"
    assert result["expires_at"] == 1893456000
    assert result["range_capable"] is True


@pytest.mark.unit
def test_fallback_low_quality_requests_itag_249(monkeypatch):
    seen_params = []
    low_media = _media_url(itag="249", clen="1200000")

    def fake_get(url, **kwargs):
        if url.endswith("/companion/latest_version"):
            seen_params.append(kwargs["params"])
            return _FakeResponse(302, headers={"Location": low_media})
        return _FakeResponse(200, OEMBED_PAYLOAD)

    monkeypatch.setattr(server, "INVIDIOUS_COMPANION_HOSTS", ("https://comp1.example",))
    monkeypatch.setattr(server.HTTP_SESSION, "get", fake_get)

    result = server.resolve_stream_fallback(VIDEO_ID, quality="low")

    assert seen_params == [{"id": VIDEO_ID, "itag": "249", "local": "true"}]
    assert result["itag"] == 249
    assert result["acodec"] == "opus"
    assert result["abr"] == 63
    assert result["content_length"] == 1200000


@pytest.mark.unit
def test_fallback_falls_back_to_aac_itag_when_opus_missing(monkeypatch):
    requested = []
    aac_media = _media_url(itag="140", mime="audio/mp4")

    def fake_get(url, **kwargs):
        if url.endswith("/companion/latest_version"):
            requested.append(kwargs["params"]["itag"])
            if kwargs["params"]["itag"] == "251":
                return _FakeResponse(404, {"error": "no such format"})
            return _FakeResponse(302, headers={"Location": aac_media})
        return _FakeResponse(200, OEMBED_PAYLOAD)

    monkeypatch.setattr(server, "INVIDIOUS_COMPANION_HOSTS", ("https://comp1.example",))
    monkeypatch.setattr(server.HTTP_SESSION, "get", fake_get)

    result = server.resolve_stream_fallback(VIDEO_ID, quality="high")

    assert requested == ["251", "140"]
    assert result["itag"] == 140
    assert result["acodec"] == "aac"
    assert result["ext"] == "m4a"


@pytest.mark.unit
def test_fallback_tries_next_mirror_after_timeout_http_error_and_bad_redirect(monkeypatch):
    visited = []

    def fake_get(url, **kwargs):
        host = url.split("/")[2]
        if not url.endswith("/companion/latest_version"):
            return _FakeResponse(200, OEMBED_PAYLOAD)
        visited.append((host, kwargs["params"]["itag"]))
        if host == "timeout.example":
            raise requests.Timeout("slow mirror")
        if host == "denied.example":
            return _FakeResponse(403, {"error": "forbidden"})
        if host == "no-location.example":
            return _FakeResponse(200, {"error": "not a redirect"})
        if host == "bad-location.example":
            return _FakeResponse(302, headers={"Location": "javascript:alert(1)"})
        return _FakeResponse(302, headers={"Location": PROXY_URL})

    monkeypatch.setattr(
        server,
        "INVIDIOUS_COMPANION_HOSTS",
        (
            "https://timeout.example",
            "https://denied.example",
            "https://no-location.example",
            "https://bad-location.example",
            "https://good.example/",
        ),
    )
    monkeypatch.setattr(server.HTTP_SESSION, "get", fake_get)

    result = server.resolve_stream_fallback(VIDEO_ID, quality="high")

    assert result is not None
    assert result["source"] == "invidious_fallback"
    assert visited == [
        ("timeout.example", "251"),
        ("denied.example", "251"),
        ("no-location.example", "251"),
        ("bad-location.example", "251"),
        ("good.example", "251"),
    ]


@pytest.mark.unit
def test_fallback_returns_none_without_usable_redirect_and_skips_oembed(monkeypatch):
    urls = []

    def fake_get(url, **kwargs):
        urls.append(url)
        if url.endswith("/companion/latest_version"):
            return _FakeResponse(
                302, headers={"Location": "https://comp1.example/watch?itag=251&mime=video%2Fmp4"}
            )
        raise AssertionError("oEmbed must not be requested for an unusable redirect")

    monkeypatch.setattr(server, "INVIDIOUS_COMPANION_HOSTS", ("https://comp1.example",))
    monkeypatch.setattr(server.HTTP_SESSION, "get", fake_get)

    assert server.resolve_stream_fallback(VIDEO_ID, quality="low") is None
    assert len(urls) == 3
    assert all(url.endswith("/companion/latest_version") for url in urls)


@pytest.mark.unit
def test_fallback_skips_non_http_host_entries(monkeypatch):
    called = []
    monkeypatch.setattr(
        server,
        "INVIDIOUS_COMPANION_HOSTS",
        ("javascript:alert(1)", "file:///etc/passwd", "https://user:pass@comp.example"),
    )
    monkeypatch.setattr(server.HTTP_SESSION, "get", lambda *a, **k: called.append(1))

    assert server.resolve_stream_fallback(VIDEO_ID, quality="high") is None
    assert called == []


@pytest.mark.unit
def test_fallback_respects_overall_time_budget(monkeypatch):
    called = []
    monkeypatch.setattr(server, "_INVIDIOUS_FALLBACK_BUDGET", 0.0)
    monkeypatch.setattr(server, "INVIDIOUS_COMPANION_HOSTS", ("https://comp1.example",))
    monkeypatch.setattr(server.HTTP_SESSION, "get", lambda *a, **k: called.append(1))

    assert server.resolve_stream_fallback(VIDEO_ID, quality="high") is None
    assert called == []


@pytest.mark.unit
@pytest.mark.parametrize("oembed_failure", ["timeout", "http_error", "bad_json"])
def test_fallback_uses_placeholder_metadata_when_oembed_fails(monkeypatch, oembed_failure):
    def fake_get(url, **kwargs):
        if url.endswith("/companion/latest_version"):
            return _FakeResponse(302, headers={"Location": PROXY_URL})
        if oembed_failure == "timeout":
            raise requests.Timeout("oembed slow")
        if oembed_failure == "http_error":
            return _FakeResponse(403, {"error": "forbidden"})
        return _FakeResponse(200, json_error=ValueError("not json"))

    monkeypatch.setattr(server, "INVIDIOUS_COMPANION_HOSTS", ("https://comp1.example",))
    monkeypatch.setattr(server.HTTP_SESSION, "get", fake_get)

    result = server.resolve_stream_fallback(VIDEO_ID, quality="high")

    assert result is not None
    assert result["stream_url"] == PROXY_URL
    assert result["title"] == "Unknown Track"
    assert result["artist"] == "Unknown Artist"


# ---------------------------------------------------------------------------
# Placement in resolve_stream_url
# ---------------------------------------------------------------------------

def _sample_fallback_info() -> dict:
    return {
        "stream_url": PROXY_URL,
        "title": "Despacito",
        "artist": "Luis Fonsi",
        "duration": 282,
        "acodec": "opus",
        "abr": 148,
        "ext": "webm",
        "itag": 251,
        "content_length": 4605080,
        "source": "invidious_fallback",
        "expires_at": 1893456000,
        "range_capable": True,
    }


def test_hosted_resolver_uses_invidious_fallback_before_ytdlp(monkeypatch):
    _fresh_caches(monkeypatch)
    monkeypatch.setenv("VERCEL", "1")
    monkeypatch.setattr(server, "resolve_stream_innertube", lambda *a, **k: None)

    fallback_calls = []

    def fake_fallback(video_id, quality="high"):
        fallback_calls.append((video_id, quality))
        return _sample_fallback_info()

    def fail_ytdl(*args, **kwargs):
        raise AssertionError("yt-dlp must not run on hosted hosts when the fallback succeeds")

    monkeypatch.setattr(server, "resolve_stream_fallback", fake_fallback)
    monkeypatch.setattr(server.yt_dlp, "YoutubeDL", fail_ytdl)

    result = server.resolve_stream_url(VIDEO_ID, quality="high")

    assert result["source"] == "invidious_fallback"
    assert fallback_calls == [(VIDEO_ID, "high")]
    assert server.STREAM_CACHE.get(f"{VIDEO_ID}_high")["stream_url"] == _sample_fallback_info()["stream_url"]


def test_hosted_resolver_still_falls_through_to_ytdlp_when_fallback_fails(monkeypatch):
    _fresh_caches(monkeypatch)
    monkeypatch.setenv("VERCEL", "1")
    monkeypatch.setattr(server, "resolve_stream_innertube", lambda *a, **k: None)
    monkeypatch.setattr(server, "resolve_stream_fallback", lambda *a, **k: None)

    ytdlp_calls = []

    class FakeYDL:
        def __init__(self, opts):
            self.opts = opts

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def extract_info(self, url, download=False):
            ytdlp_calls.append(url)
            return {
                "url": "https://rr1---sn-test.googlevideo.com/videoplayback?expire=1893456000",
                "title": "Test Song",
                "uploader": "Test Artist",
                "duration": 200,
                "acodec": "opus",
                "abr": 128,
                "ext": "webm",
            }

    monkeypatch.setattr(server.yt_dlp, "YoutubeDL", FakeYDL)

    result = server.resolve_stream_url(VIDEO_ID, quality="high")

    assert result["source"] == "ytdlp"
    assert ytdlp_calls == [f"https://www.youtube.com/watch?v={VIDEO_ID}"]


def test_self_hosted_resolver_keeps_ytdlp_ahead_of_fallback(monkeypatch):
    _fresh_caches(monkeypatch)
    monkeypatch.delenv("VERCEL", raising=False)
    monkeypatch.setattr(server, "resolve_stream_innertube", lambda *a, **k: None)

    fallback_calls = []

    def fake_fallback(video_id, quality="high"):
        fallback_calls.append((video_id, quality))
        return _sample_fallback_info()

    monkeypatch.setattr(server, "resolve_stream_fallback", fake_fallback)

    class FakeYDL:
        def __init__(self, opts):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def extract_info(self, url, download=False):
            return {
                "url": "https://rr1---sn-test.googlevideo.com/videoplayback?expire=1893456000",
                "title": "Test Song",
                "uploader": "Test Artist",
                "duration": 200,
                "acodec": "opus",
                "abr": 128,
                "ext": "webm",
            }

    monkeypatch.setattr(server.yt_dlp, "YoutubeDL", FakeYDL)

    result = server.resolve_stream_url(VIDEO_ID, quality="high")

    assert result["source"] == "ytdlp"
    assert fallback_calls == []


def test_self_hosted_resolver_uses_fallback_after_all_ytdlp_tiers_fail(monkeypatch):
    _fresh_caches(monkeypatch)
    monkeypatch.delenv("VERCEL", raising=False)
    monkeypatch.setattr(server, "resolve_stream_innertube", lambda *a, **k: None)
    monkeypatch.setattr(server, "resolve_stream_fallback", lambda *a, **k: _sample_fallback_info())

    class FailingYDL:
        def __init__(self, opts):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def extract_info(self, url, download=False):
            raise RuntimeError("Sign in to confirm you're not a bot")

    monkeypatch.setattr(server.yt_dlp, "YoutubeDL", FailingYDL)

    result = server.resolve_stream_url(VIDEO_ID, quality="high")

    assert result["source"] == "invidious_fallback"


def test_force_invidious_fallback_env_skips_innertube_and_ytdlp(monkeypatch):
    _fresh_caches(monkeypatch)
    monkeypatch.setenv("FORCE_INVIDIOUS_FALLBACK", "1")
    monkeypatch.delenv("VERCEL", raising=False)

    def fail_innertube(*args, **kwargs):
        raise AssertionError("InnerTube must be skipped when FORCE_INVIDIOUS_FALLBACK is set")

    def fail_ytdl(*args, **kwargs):
        raise AssertionError("yt-dlp must be skipped when FORCE_INVIDIOUS_FALLBACK is set")

    monkeypatch.setattr(server, "resolve_stream_innertube", fail_innertube)
    monkeypatch.setattr(server, "resolve_stream_fallback", lambda *a, **k: _sample_fallback_info())
    monkeypatch.setattr(server.yt_dlp, "YoutubeDL", fail_ytdl)

    result = server.resolve_stream_url(VIDEO_ID, quality="auto")

    assert result["source"] == "invidious_fallback"
    assert server.STREAM_CACHE.get(f"{VIDEO_ID}_auto")["source"] == "invidious_fallback"


def test_force_invidious_fallback_failure_falls_through_to_innertube(monkeypatch):
    _fresh_caches(monkeypatch)
    monkeypatch.setenv("FORCE_INVIDIOUS_FALLBACK", "true")
    monkeypatch.delenv("VERCEL", raising=False)
    monkeypatch.setattr(server, "resolve_stream_fallback", lambda *a, **k: None)

    innertube_calls = []

    def fake_innertube(video_id, quality="high", rotate_visitor=False):
        innertube_calls.append(video_id)
        return {
            "stream_url": "https://rr1---sn-test.googlevideo.com/videoplayback?expire=1893456000",
            "title": "Song",
            "artist": "Artist",
            "source": "innertube_visionos",
        }

    monkeypatch.setattr(server, "resolve_stream_innertube", fake_innertube)

    result = server.resolve_stream_url(VIDEO_ID, quality="high")

    assert result["source"] == "innertube_visionos"
    assert innertube_calls == [VIDEO_ID]


# ---------------------------------------------------------------------------
# Upstream media headers
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_media_upstream_headers_present_browser_ua_for_invidious_fallback():
    headers = server._media_upstream_headers(
        {"source": "invidious_fallback", "stream_url": PROXY_URL}, "bytes=0-1023"
    )
    assert headers["Range"] == "bytes=0-1023"
    assert headers["User-Agent"] == server._DESKTOP_UA


@pytest.mark.parametrize("source", ["innertube_visionos", "ytdlp", None])
def test_media_upstream_headers_leave_googlevideo_requests_untouched(source):
    info = {"stream_url": "https://rr1---sn-test.googlevideo.com/videoplayback"}
    if source:
        info["source"] = source
    headers = server._media_upstream_headers(info, "bytes=0-")
    assert headers == {"Range": "bytes=0-"}


def test_audio_relay_sends_browser_ua_for_invidious_fallback(monkeypatch):
    seen = []

    class FakeResp:
        status_code = 206
        headers = {
            "Content-Type": "audio/webm",
            "Content-Range": "bytes 0-1023/4605080",
        }

        def close(self):
            pass

    def fake_get(url, **kwargs):
        seen.append(kwargs["headers"])
        return FakeResp()

    class DummyHandler:
        headers = {"Range": "bytes=0-1023"}

    monkeypatch.setattr(server.MEDIA_HTTP, "get", fake_get)
    relay = server._AudioStreamRelay(
        handler=DummyHandler(),
        video_id=VIDEO_ID,
        quality="high",
        stream_info={
            "stream_url": PROXY_URL,
            "source": "invidious_fallback",
            "ext": "webm",
            "content_length": 4605080,
        },
    )
    relay._open_upstream(0, 1023, retries=1)

    assert seen == [{"Range": "bytes=0-1023", "User-Agent": server._DESKTOP_UA}]


# ---------------------------------------------------------------------------
# HTTP endpoints (hosted flow)
# ---------------------------------------------------------------------------

def _enable_production_hosted(monkeypatch) -> None:
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("VERCEL", "1")


def _json_request(client, path):
    client.request("GET", path)
    resp = client.getresponse()
    raw = resp.read()
    return resp.status, resp.getheader("Content-Type") or "", json.loads(raw.decode("utf-8")) if raw else None


@pytest.mark.integration
def test_resolve_endpoint_serves_invidious_fallback_on_hosted(client, monkeypatch):
    _enable_production_hosted(monkeypatch)
    _fresh_caches(monkeypatch)
    video_id = "InVdApiTst1"
    monkeypatch.setattr(server, "resolve_stream_innertube", lambda *a, **k: None)
    monkeypatch.setattr(server, "resolve_stream_fallback", lambda *a, **k: _sample_fallback_info())

    status, content_type, data = _json_request(client, f"/api/resolve?id={video_id}")

    assert status == 200
    assert content_type.startswith("application/json")
    assert data["id"] == video_id
    assert data["source"] == "invidious_fallback"
    assert data["stream_url"] == _sample_fallback_info()["stream_url"]
    assert data["expires_at"] == 1893456000
    assert data["quality"] == "high"


@pytest.mark.integration
def test_stream_endpoint_redirects_to_invidious_proxy_url_on_hosted(client, monkeypatch):
    _enable_production_hosted(monkeypatch)
    _fresh_caches(monkeypatch)
    video_id = "InVdStrmTst"
    monkeypatch.setattr(server, "resolve_stream_innertube", lambda *a, **k: None)
    monkeypatch.setattr(server, "resolve_stream_fallback", lambda *a, **k: _sample_fallback_info())

    client.request("GET", f"/api/stream?id={video_id}&redirect=1")
    resp = client.getresponse()
    resp.read()

    assert resp.status == 307
    assert resp.getheader("Location") == _sample_fallback_info()["stream_url"]
