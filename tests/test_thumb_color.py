"""Regression tests for thumbnail color extraction hardening.

Covers the YouTube thumbnail host allow-list, validated redirects, fetch
timeouts and size caps, pre-decode image dimension limits, URL-scoped cache
keys, and the bounded color cache.
"""

from __future__ import annotations

import io
import json
import urllib.parse

import pytest
from PIL import Image

import server

VIDEO_ID = "4NRXx6U8ABQ"
DEFAULT_URL = f"https://i.ytimg.com/vi/{VIDEO_ID}/hqdefault.jpg"
ALT_URL = f"https://i.ytimg.com/vi/{VIDEO_ID}/maxresdefault.jpg"
WHITE = {"r": 255, "g": 255, "b": 255, "hex": "#ffffff"}


class _FakeResponse:
    def __init__(self, status_code=200, chunks=(), headers=None):
        self.status_code = status_code
        self.headers = headers or {}
        self._chunks = list(chunks)
        self.chunks_read = 0
        self.closed = False

    def iter_content(self, chunk_size=65536):
        for chunk in self._chunks:
            self.chunks_read += 1
            yield chunk

    def close(self):
        self.closed = True


def _png_bytes(color=(255, 0, 0), size=(64, 64), mode="RGB"):
    buf = io.BytesIO()
    Image.new(mode, size, color).save(buf, format="PNG")
    return buf.getvalue()


def _patch_get(monkeypatch, responses):
    calls = []
    queue = list(responses)

    def fake_get(url, **kwargs):
        calls.append((url, kwargs))
        return queue.pop(0)

    monkeypatch.setattr(server.requests, "get", fake_get)
    return calls


@pytest.fixture(autouse=True)
def _clear_thumb_color_cache():
    server.THUMB_COLOR_CACHE._cache.clear()
    yield
    server.THUMB_COLOR_CACHE._cache.clear()


# ---------------------------------------------------------------------------
# URL allow-list
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_allowed_thumbnail_url_policy():
    assert server._is_allowed_thumbnail_url(DEFAULT_URL)
    assert server._is_allowed_thumbnail_url(
        f"https://i.ytimg.com:443/vi/{VIDEO_ID}/hqdefault.jpg?sqp=abc"
    )
    assert server._is_allowed_thumbnail_url(
        "https://I.YTIMG.COM/vi/4NRXx6U8ABQ/hqdefault.jpg"
    )

    for bad in (
        None,
        123,
        "",
        "   ",
        f" http://i.ytimg.com/vi/{VIDEO_ID}/hqdefault.jpg",
        f"https://i.ytimg.com/vi/{VIDEO_ID}/hqdefault.jpg ",
        f"http://i.ytimg.com/vi/{VIDEO_ID}/hqdefault.jpg",
        f"https://img.youtube.com/vi/{VIDEO_ID}/hqdefault.jpg",
        f"https://i1.ytimg.com/vi/{VIDEO_ID}/hqdefault.jpg",
        f"https://i.ytimg.com.evil.example/vi/{VIDEO_ID}/hqdefault.jpg",
        f"https://evil.i.ytimg.com/vi/{VIDEO_ID}/hqdefault.jpg",
        f"https://i.ytimg.com@evil.example/vi/{VIDEO_ID}/hqdefault.jpg",
        f"https://user:pass@i.ytimg.com/vi/{VIDEO_ID}/hqdefault.jpg",
        f"https://i.ytimg.com:444/vi/{VIDEO_ID}/hqdefault.jpg",
        f"https://i.ytimg.com\\@evil.example/vi/{VIDEO_ID}/hqdefault.jpg",
        f"https://i.ytimg.com/vi/{VIDEO_ID}/hqdefault.jpg\n",
        f"https://i.ytimg.com/vi/{VIDEO_ID}/hq default.jpg",
        "javascript:alert(1)",
        f"//i.ytimg.com/vi/{VIDEO_ID}/hqdefault.jpg",
        "/vi/4NRXx6U8ABQ/hqdefault.jpg",
        "https://i.ytimg.com",
        "https://i.ytimg.com/" + "a" * 2100,
    ):
        assert server._is_allowed_thumbnail_url(bad) is False, bad


@pytest.mark.unit
def test_extract_rejects_disallowed_url_without_fetching(monkeypatch):
    called = []
    monkeypatch.setattr(server.requests, "get", lambda *a, **k: called.append((a, k)))

    with pytest.raises(ValueError, match="Invalid thumbnail URL"):
        server.extract_thumbnail_color(VIDEO_ID, "https://evil.example/art.jpg")
    assert called == []


# ---------------------------------------------------------------------------
# Fetch policy: redirects, timeout, response size
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_fetch_blocks_redirect_to_disallowed_host(monkeypatch):
    redirect = _FakeResponse(302, headers={"Location": "https://evil.example/art.jpg"})
    calls = _patch_get(monkeypatch, [redirect])

    assert server._fetch_thumbnail_bytes(DEFAULT_URL) is None
    assert redirect.closed is True
    assert len(calls) == 1

    requested_url, kwargs = calls[0]
    assert requested_url == DEFAULT_URL
    assert kwargs["headers"] == {"User-Agent": server.USER_AGENT}
    assert kwargs["timeout"] == server.THUMBNAIL_FETCH_TIMEOUT == (3.0, 5.0)
    assert kwargs["stream"] is True
    assert kwargs["allow_redirects"] is False


@pytest.mark.unit
@pytest.mark.parametrize("location", [
    "http://i.ytimg.com/vi/4NRXx6U8ABQ/hqdefault.jpg",
    "https://i.ytimg.com:444/vi/4NRXx6U8ABQ/hqdefault.jpg",
    "https://user@i.ytimg.com/vi/4NRXx6U8ABQ/hqdefault.jpg",
    "//evil.example/art.jpg",
])
def test_fetch_blocks_unsafe_redirect_targets(monkeypatch, location):
    redirect = _FakeResponse(307, headers={"Location": location})
    calls = _patch_get(monkeypatch, [redirect])

    assert server._fetch_thumbnail_bytes(DEFAULT_URL) is None
    assert redirect.closed is True
    assert len(calls) == 1


@pytest.mark.unit
def test_fetch_follows_revalidated_same_host_redirect(monkeypatch):
    redirect = _FakeResponse(302, headers={"Location": f"/vi/{VIDEO_ID}/hqdefault.jpg?r=1"})
    ok = _FakeResponse(200, chunks=[b"abc", b"def"])
    calls = _patch_get(monkeypatch, [redirect, ok])

    assert server._fetch_thumbnail_bytes(DEFAULT_URL) == b"abcdef"
    assert redirect.closed is True
    assert ok.closed is True
    assert len(calls) == 2
    assert calls[1][0] == f"https://i.ytimg.com/vi/{VIDEO_ID}/hqdefault.jpg?r=1"


@pytest.mark.unit
def test_fetch_redirect_limit_stops_after_three_hops(monkeypatch):
    responses = [
        _FakeResponse(302, headers={"Location": f"/ve/{VIDEO_ID}/hop{i}.jpg"})
        for i in range(4)
    ]
    calls = _patch_get(monkeypatch, responses)

    assert server._fetch_thumbnail_bytes(DEFAULT_URL) is None
    assert len(calls) == server.MAX_THUMBNAIL_REDIRECTS + 1
    assert all(resp.closed for resp in responses)


@pytest.mark.unit
def test_fetch_rejects_oversized_content_length_before_reading(monkeypatch):
    monkeypatch.setattr(server, "MAX_THUMBNAIL_BYTES", 64)
    oversized = _FakeResponse(
        200,
        chunks=[b"a" * 10],
        headers={"Content-Length": "65"},
    )
    _patch_get(monkeypatch, [oversized])

    assert server._fetch_thumbnail_bytes(DEFAULT_URL) is None
    assert oversized.chunks_read == 0
    assert oversized.closed is True


@pytest.mark.unit
def test_fetch_enforces_streaming_size_cap_when_header_lies(monkeypatch):
    monkeypatch.setattr(server, "MAX_THUMBNAIL_BYTES", 64)
    oversized = _FakeResponse(
        200,
        chunks=[b"a" * 30, b"b" * 30, b"c" * 10],
        headers={"Content-Length": "10"},
    )
    _patch_get(monkeypatch, [oversized])

    assert server._fetch_thumbnail_bytes(DEFAULT_URL) is None
    assert oversized.chunks_read == 3
    assert oversized.closed is True


@pytest.mark.unit
def test_fetch_accepts_body_at_size_cap(monkeypatch):
    monkeypatch.setattr(server, "MAX_THUMBNAIL_BYTES", 64)
    allowed = _FakeResponse(
        200,
        chunks=[b"a" * 32, b"b" * 32],
        headers={"Content-Length": "64"},
    )
    _patch_get(monkeypatch, [allowed])

    assert server._fetch_thumbnail_bytes(DEFAULT_URL) == b"a" * 32 + b"b" * 32
    assert allowed.closed is True


@pytest.mark.unit
def test_fetch_rejects_non_200_and_closes_response(monkeypatch):
    not_found = _FakeResponse(404, chunks=[b"missing"])
    _patch_get(monkeypatch, [not_found])

    assert server._fetch_thumbnail_bytes(DEFAULT_URL) is None
    assert not_found.chunks_read == 0
    assert not_found.closed is True


# ---------------------------------------------------------------------------
# Image dimension guard and color extraction
# ---------------------------------------------------------------------------

@pytest.mark.unit
@pytest.mark.parametrize("size", [
    (server.MAX_THUMBNAIL_WIDTH + 1, 1),
    (1, server.MAX_THUMBNAIL_HEIGHT + 1),
    (4000, 3001),  # within each axis limit but above MAX_THUMBNAIL_PIXELS
])
def test_rejects_oversized_dimensions_before_decoding(monkeypatch, size):
    data = _png_bytes(color=1, size=size, mode="1")
    convert_calls = []

    def fail_convert(self, *args, **kwargs):
        convert_calls.append(True)
        raise AssertionError("pixel decoding must not start for oversized images")

    monkeypatch.setattr(Image.Image, "convert", fail_convert)

    with pytest.raises(ValueError, match="dimensions exceed policy"):
        server._extract_color_from_thumbnail_bytes(data)
    assert convert_calls == []


@pytest.mark.unit
def test_extracts_color_from_valid_thumbnail():
    red = server._extract_color_from_thumbnail_bytes(_png_bytes(color=(255, 0, 0)))
    blue = server._extract_color_from_thumbnail_bytes(_png_bytes(color=(0, 0, 255)))

    assert red == {"r": 255, "g": 0, "b": 0, "hex": "#ff0000"}
    assert blue == {"r": 0, "g": 0, "b": 255, "hex": "#0000ff"}


# ---------------------------------------------------------------------------
# Cache isolation and bounds
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_cache_key_isolates_different_urls_for_same_video(monkeypatch):
    red_png = _png_bytes(color=(255, 0, 0))
    blue_png = _png_bytes(color=(0, 0, 255))
    fetched = []

    def fake_fetch(url):
        fetched.append(url)
        return red_png if url == DEFAULT_URL else blue_png

    monkeypatch.setattr(server, "_fetch_thumbnail_bytes", fake_fetch)

    first = server.extract_thumbnail_color(VIDEO_ID, DEFAULT_URL)
    second = server.extract_thumbnail_color(VIDEO_ID, ALT_URL)
    first_again = server.extract_thumbnail_color(VIDEO_ID, DEFAULT_URL)

    assert first == first_again == {"r": 255, "g": 0, "b": 0, "hex": "#ff0000"}
    assert second == {"r": 0, "g": 0, "b": 255, "hex": "#0000ff"}
    assert fetched == [DEFAULT_URL, ALT_URL]
    assert server.THUMB_COLOR_CACHE.get((VIDEO_ID, DEFAULT_URL)) == first
    assert server.THUMB_COLOR_CACHE.get((VIDEO_ID, ALT_URL)) == second


@pytest.mark.unit
def test_default_fetch_failure_does_not_poison_custom_url(monkeypatch):
    red_png = _png_bytes(color=(255, 0, 0))
    fetched = []

    def fake_fetch(url):
        fetched.append(url)
        if url == DEFAULT_URL:
            return None
        return red_png

    monkeypatch.setattr(server, "_fetch_thumbnail_bytes", fake_fetch)

    failed = server.extract_thumbnail_color(VIDEO_ID)
    custom = server.extract_thumbnail_color(VIDEO_ID, ALT_URL)

    assert failed == WHITE
    assert custom == {"r": 255, "g": 0, "b": 0, "hex": "#ff0000"}
    assert fetched == [DEFAULT_URL, ALT_URL]
    assert server.THUMB_COLOR_CACHE.get((VIDEO_ID, DEFAULT_URL)) == WHITE


@pytest.mark.unit
def test_custom_url_failure_falls_back_to_default_and_caches_under_requested_url(monkeypatch):
    red_png = _png_bytes(color=(255, 0, 0))
    failed_url = f"https://i.ytimg.com/vi/{VIDEO_ID}/sddefault.jpg"
    fetched = []

    def fake_fetch(url):
        fetched.append(url)
        if url == failed_url:
            return None
        return red_png

    monkeypatch.setattr(server, "_fetch_thumbnail_bytes", fake_fetch)

    result = server.extract_thumbnail_color(VIDEO_ID, failed_url)
    repeat = server.extract_thumbnail_color(VIDEO_ID, failed_url)

    assert result == repeat == {"r": 255, "g": 0, "b": 0, "hex": "#ff0000"}
    assert fetched == [failed_url, DEFAULT_URL]
    assert server.THUMB_COLOR_CACHE.get((VIDEO_ID, failed_url)) == result


@pytest.mark.unit
def test_thumb_color_cache_has_fixed_capacity_and_ttl():
    cache = server.THUMB_COLOR_CACHE
    assert cache.capacity == 300
    assert cache.default_ttl == 24 * 3600

    for i in range(cache.capacity + 10):
        cache.set((VIDEO_ID, f"https://i.ytimg.com/vi/{VIDEO_ID}/thumb{i}.jpg"), {"i": i})

    assert len(cache._cache) == cache.capacity
    assert cache.get((VIDEO_ID, f"https://i.ytimg.com/vi/{VIDEO_ID}/thumb0.jpg")) is None
    assert cache.get(
        (VIDEO_ID, f"https://i.ytimg.com/vi/{VIDEO_ID}/thumb{cache.capacity + 9}.jpg")
    ) == {"i": cache.capacity + 9}


# ---------------------------------------------------------------------------
# Endpoint behavior
# ---------------------------------------------------------------------------

@pytest.mark.integration
@pytest.mark.parametrize("bad_url", [
    f"http://i.ytimg.com/vi/{VIDEO_ID}/hqdefault.jpg",
    "https://evil.example/art.jpg",
    "https://img.youtube.com/vi/4NRXx6U8ABQ/hqdefault.jpg",
])
def test_thumb_color_endpoint_rejects_disallowed_url(client, auth_headers, monkeypatch, bad_url):
    called = []
    monkeypatch.setattr(server.requests, "get", lambda *a, **k: called.append((a, k)))
    query = urllib.parse.urlencode({"id": VIDEO_ID, "url": bad_url})
    client.request("GET", f"/api/thumb_color?{query}", headers=auth_headers)
    response = client.getresponse()
    data = json.loads(response.read().decode("utf-8"))

    assert response.status == 400
    assert data == {"error": "Invalid thumbnail URL."}
    assert called == []


@pytest.mark.integration
def test_thumb_color_endpoint_uses_url_scoped_cache(client, auth_headers):
    red = {"r": 225, "g": 29, "b": 72, "hex": "#e11d48"}
    blue = {"r": 37, "g": 99, "b": 235, "hex": "#2563eb"}
    server.THUMB_COLOR_CACHE.set((VIDEO_ID, DEFAULT_URL), red)
    server.THUMB_COLOR_CACHE.set((VIDEO_ID, ALT_URL), blue)

    for url, expected in ((DEFAULT_URL, red), (ALT_URL, blue)):
        query = urllib.parse.urlencode({"id": VIDEO_ID, "url": url})
        client.request("GET", f"/api/thumb_color?{query}", headers=auth_headers)
        response = client.getresponse()
        data = json.loads(response.read().decode("utf-8"))
        assert response.status == 200
        assert data == expected
