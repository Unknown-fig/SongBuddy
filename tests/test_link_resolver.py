"""Tests for the pasted music-link resolver (link_resolver.py) and its HTTP route."""

from __future__ import annotations

import json
import urllib.parse

import pytest

from link_resolver import (
    LinkResolveError,
    extract_first_url,
    resolve_music_link,
)


def _fake_http(routes):
    """Returns an http_get stub keyed by URL prefix; records calls."""
    calls = []

    def http_get(url, params=None):
        calls.append((url, dict(params or {})))
        for prefix, payload in routes.items():
            if url.startswith(prefix):
                if callable(payload):
                    return payload(params or {})
                return payload
        return None

    http_get.calls = calls
    return http_get


def _refuse_network(url, params=None):  # pragma: no cover - only hit on regression
    raise AssertionError(f"network must not be called for this input: {url}")


# ---------------------------------------------------------------------------
# URL extraction
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_extract_first_url_from_share_text():
    text = "Check out Hold On, We're Going Home on YouTube https://youtu.be/abcDEF12345?si=xyz)."
    assert extract_first_url(text) == "https://youtu.be/abcDEF12345?si=xyz"
    assert extract_first_url("no links here") is None
    assert extract_first_url(None) is None
    assert extract_first_url(12345) is None
    assert extract_first_url("https://example.com/" + "a" * 3000) is None


# ---------------------------------------------------------------------------
# YouTube
# ---------------------------------------------------------------------------

@pytest.mark.unit
@pytest.mark.parametrize(
    "url",
    [
        "https://www.youtube.com/watch?v=abcDEF12345",
        "https://youtu.be/abcDEF12345",
        "https://m.youtube.com/watch?v=abcDEF12345&t=42s",
        "https://music.youtube.com/watch?v=abcDEF12345",
        "https://www.youtube.com/shorts/abcDEF12345",
        "https://www.youtube.com/live/abcDEF12345",
        "https://www.youtube.com/embed/abcDEF12345",
    ],
)
def test_resolve_youtube_urls(url):
    http_get = _fake_http({
        "https://www.youtube.com/oembed": {
            "title": "Hold On, We&#39;re Going Home (Official Audio)",
            "author_name": "Drake - Topic",
            "thumbnail_url": "https://i.ytimg.com/vi/abcDEF12345/hqdefault.jpg",
        },
    })
    res = resolve_music_link(f"Look at this {url} !", http_get=http_get)
    assert res["ok"] is True
    assert res["platform"] == "youtube"
    assert res["platformLabel"] == "YouTube"
    assert res["kind"] == "track"
    assert res["url"] == "https://www.youtube.com/watch?v=abcDEF12345"
    assert res["title"] == "Hold On, We're Going Home (Official Audio)"
    assert res["artist"] == "Drake"
    assert res["query"] == "Hold On, We're Going Home (Official Audio) Drake"
    assert res["track"]["id"] == "abcDEF12345"
    assert res["track"]["source"] == "youtube-link"
    assert res["track"]["source_url"] == "https://www.youtube.com/watch?v=abcDEF12345"
    assert res["track"]["title"] == res["title"]
    assert len(http_get.calls) == 1


@pytest.mark.unit
def test_resolve_youtube_without_oembed_metadata_uses_fallback_title_and_thumb():
    res = resolve_music_link(
        "https://youtu.be/abcDEF12345",
        http_get=lambda url, params=None: None,
    )
    assert res["title"] == "Shared YouTube video"
    assert res["artist"] == "YouTube"
    assert res["thumbnail"] == "https://i.ytimg.com/vi/abcDEF12345/hqdefault.jpg"
    assert res["track"]["thumbnail"] == res["thumbnail"]


@pytest.mark.unit
@pytest.mark.parametrize(
    "url",
    [
        "https://www.youtube.com/playlist?list=PL1234567890",
        "https://www.youtube.com/@somechannel",
        "https://www.youtube.com/watch?v=short",
    ],
)
def test_youtube_non_video_links_rejected(url):
    with pytest.raises(LinkResolveError) as excinfo:
        resolve_music_link(url, http_get=_refuse_network)
    assert excinfo.value.status_code == 422
    assert "single video" in excinfo.value.message


# ---------------------------------------------------------------------------
# Spotify
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_resolve_spotify_track_enriched_via_itunes():
    http_get = _fake_http({
        "https://open.spotify.com/oembed": {
            "title": "Billie Jean",
            "thumbnail_url": "https://image-cdn-ak.spotifycdn.com/image/abc",
        },
        "https://itunes.apple.com/search": {
            "results": [{
                "trackName": "Billie Jean",
                "artistName": "Michael Jackson",
                "artworkUrl100": "https://is1-ssl.mzstatic.com/art.jpg",
            }],
        },
    })
    res = resolve_music_link(
        "https://open.spotify.com/track/5ChkMS8OtdzJeqyybCc9R5?si=share-token",
        http_get=http_get,
    )
    assert res["platform"] == "spotify"
    assert res["platformLabel"] == "Spotify"
    assert res["kind"] == "track"
    assert res["title"] == "Billie Jean"
    assert res["artist"] == "Michael Jackson"
    assert res["thumbnail"].startswith("https://image-cdn-ak.spotifycdn.com/")
    assert res["query"] == "Billie Jean Michael Jackson"
    assert res["track"] is None
    assert res["url"] == "https://open.spotify.com/track/5ChkMS8OtdzJeqyybCc9R5"
    itunes_params = [p for u, p in http_get.calls if u.startswith("https://itunes.apple.com/search")][0]
    assert itunes_params["term"] == "Billie Jean"


@pytest.mark.unit
def test_resolve_spotify_ignores_mismatched_itunes_artist_and_supports_intl_paths():
    http_get = _fake_http({
        "https://open.spotify.com/oembed": {
            "title": "Some Song",
            "thumbnail_url": "https://img/spotify.jpg",
        },
        "https://itunes.apple.com/search": {
            "results": [{"trackName": "Some Other Song", "artistName": "Wrong Artist"}],
        },
    })
    res = resolve_music_link("https://open.spotify.com/intl-de/playlist/37i9dQZF1DXcBWIGoYBM5M", http_get=http_get)
    assert res["kind"] == "playlist"
    assert res["url"] == "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"
    assert res["artist"] == ""
    assert res["query"] == "Some Song"
    assert res["thumbnail"] == "https://img/spotify.jpg"


@pytest.mark.unit
def test_resolve_spotify_invalid_path_and_oembed_failure():
    with pytest.raises(LinkResolveError) as excinfo:
        resolve_music_link("https://open.spotify.com/", http_get=_refuse_network)
    assert excinfo.value.status_code == 422
    assert "doesn't point to" in excinfo.value.message

    with pytest.raises(LinkResolveError) as excinfo:
        resolve_music_link("https://open.spotify.com/track/abc123", http_get=lambda url, params=None: None)
    assert excinfo.value.status_code == 502


# ---------------------------------------------------------------------------
# Apple Music / SoundCloud / Deezer
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_resolve_apple_music_uses_slug_seed_and_itunes_lookup():
    http_get = _fake_http({
        "https://itunes.apple.com/search": {
            "results": [{
                "trackName": "Hold On, We're Going Home",
                "artistName": "Drake",
                "artworkUrl100": "https://is1-ssl.mzstatic.com/hold.jpg",
            }],
        },
    })
    res = resolve_music_link(
        "https://music.apple.com/us/album/hold-on-were-going-home-feat-majid-jordan/1440818588?i=1440818590",
        http_get=http_get,
    )
    assert res["platform"] == "apple_music"
    assert res["platformLabel"] == "Apple Music"
    assert res["title"] == "Hold On, We're Going Home"
    assert res["artist"] == "Drake"
    assert res["query"] == "Hold On, We're Going Home Drake"
    assert res["thumbnail"] == "https://is1-ssl.mzstatic.com/hold.jpg"
    assert res["track"] is None
    params = http_get.calls[0][1]
    assert params["entity"] == "song"
    assert "hold on were going home" in params["term"]


@pytest.mark.unit
def test_resolve_apple_music_falls_back_to_slug_when_itunes_empty():
    res = resolve_music_link(
        "https://music.apple.com/gb/song/midnight-city/1234567890",
        http_get=lambda url, params=None: {"results": []},
    )
    assert res["title"] == "midnight city"
    assert res["artist"] == ""
    assert res["query"] == "midnight city"

    with pytest.raises(LinkResolveError) as excinfo:
        resolve_music_link("https://music.apple.com/us/album/123456", http_get=_refuse_network)
    assert excinfo.value.status_code == 422


@pytest.mark.unit
def test_resolve_soundcloud():
    def sc_oembed(params):
        assert params["format"] == "json"
        assert params["url"] == "https://soundcloud.com/forss/flickermood"
        return {
            "title": "Flickermood by Forss",
            "author_name": "Forss",
            "thumbnail_url": "https://i1.sndcdn.com/artworks-1-t500x500.jpg",
        }

    http_get = _fake_http({"https://soundcloud.com/oembed": sc_oembed})
    res = resolve_music_link("https://soundcloud.com/forss/flickermood?utm_source=clipboard", http_get=http_get)
    assert res["platform"] == "soundcloud"
    assert res["title"] == "Flickermood"
    assert res["artist"] == "Forss"
    assert res["query"] == "Flickermood Forss"
    assert res["track"] is None

    with pytest.raises(LinkResolveError) as excinfo:
        resolve_music_link("https://soundcloud.com/forss/flickermood", http_get=lambda url, params=None: None)
    assert excinfo.value.status_code == 502


@pytest.mark.unit
def test_resolve_deezer():
    http_get = _fake_http({
        "https://api.deezer.com/oembed": {
            "title": "Billie Jean",
            "author_name": "Michael Jackson",
            "thumbnail_url": "https://cdn-images.dzcdn.net/cover.jpg",
        },
    })
    res = resolve_music_link("https://www.deezer.com/en/track/3135556", http_get=http_get)
    assert res["platform"] == "deezer"
    assert res["kind"] == "track"
    assert res["url"] == "https://www.deezer.com/track/3135556"
    assert res["query"] == "Billie Jean Michael Jackson"
    assert res["thumbnail"] == "https://cdn-images.dzcdn.net/cover.jpg"

    with pytest.raises(LinkResolveError) as excinfo:
        resolve_music_link("https://www.deezer.com/user/1234", http_get=_refuse_network)
    assert excinfo.value.status_code == 422


# ---------------------------------------------------------------------------
# Validation / unsupported input
# ---------------------------------------------------------------------------

@pytest.mark.unit
@pytest.mark.parametrize("bad", ["", "   ", None, 42, "just some words", "https://example.com/song"])
def test_invalid_and_unknown_inputs(bad):
    with pytest.raises(LinkResolveError) as excinfo:
        resolve_music_link(bad, http_get=_refuse_network)
    assert excinfo.value.status_code in (400, 422)


@pytest.mark.unit
def test_unsupported_music_hosts_explained_without_network():
    with pytest.raises(LinkResolveError) as excinfo:
        resolve_music_link("https://tidal.com/browse/track/12345", http_get=_refuse_network)
    assert excinfo.value.status_code == 422
    assert "Tidal" in excinfo.value.message and "aren't supported yet" in excinfo.value.message

    with pytest.raises(LinkResolveError) as excinfo:
        resolve_music_link("https://music.amazon.com/albums/B000002", http_get=_refuse_network)
    assert excinfo.value.status_code == 422
    assert "Amazon Music" in excinfo.value.message


@pytest.mark.unit
def test_overlong_text_rejected():
    with pytest.raises(LinkResolveError) as excinfo:
        resolve_music_link("https://youtu.be/abcDEF12345 " + "x" * 4000, http_get=_refuse_network)
    assert excinfo.value.status_code == 400
    assert "too long" in excinfo.value.message


# ---------------------------------------------------------------------------
# HTTP endpoint
# ---------------------------------------------------------------------------

def _json_request(client, method, path, body=None):
    import http.client

    conn = http.client.HTTPConnection("127.0.0.1", 8000, timeout=10)
    headers = {}
    if body is not None:
        headers["Content-Type"] = "application/json"
    conn.request(method, path, body=body, headers=headers)
    resp = conn.getresponse()
    raw = resp.read()
    data = json.loads(raw.decode("utf-8")) if raw else None
    status = resp.status
    return status, dict(resp.getheaders()), data


@pytest.mark.integration
def test_link_resolve_endpoint(client, monkeypatch):
    import server

    http_get = _fake_http({
        "https://www.youtube.com/oembed": {
            "title": "Test Video Song",
            "author_name": "Test Channel",
            "thumbnail_url": "https://i.ytimg.com/vi/abcDEF12345/hqdefault.jpg",
        },
    })
    monkeypatch.setattr(
        server,
        "resolve_music_link",
        lambda raw: resolve_music_link(raw, http_get=http_get) if "youtu" in raw else _raise_bad_link(),
    )

    url = urllib.parse.quote("https://www.youtube.com/watch?v=abcDEF12345", safe="")
    status, _, data = _json_request(client, "GET", f"/api/link/resolve?url={url}")
    assert status == 200
    assert data["ok"] is True
    assert data["platform"] == "youtube"
    assert data["track"]["id"] == "abcDEF12345"
    assert data["platformLabel"] == "YouTube"

    # Missing url parameter -> 400.
    status, _, data = _json_request(client, "GET", "/api/link/resolve")
    assert status == 400
    assert "error" in data

    # Validation error from the resolver keeps its status code and message.
    status, _, data = _json_request(client, "GET", "/api/link/resolve?url=https%3A%2F%2Ftidal.com%2Ftrack%2F1")
    assert status == 422
    assert "Tidal" in data["error"]


def _raise_bad_link():
    raise LinkResolveError("Tidal links aren't supported yet. Paste a song name to search instead.", status_code=422)
