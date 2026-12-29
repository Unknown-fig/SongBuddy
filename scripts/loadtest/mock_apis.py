"""Deterministic, fail-closed outbound API mocks for the SongBuddy load-test staging clone.

Installed before ``server.py`` is imported so every paid/external dependency
(Spotify, LRCLIB, YouTube extraction via yt-dlp, SponsorBlock, CDN audio) returns
synthetic data with optional latency. Any host not handled here raises
``MockedOutboundBlocked`` and is counted in ``STATS["blocked"]``.

Environment:
  MOCK_LATENCY_MS              default latency for all mocked calls (default 0)
  MOCK_LRCLIB_LATENCY_MS       override for lrclib.net
  MOCK_SPOTIFY_LATENCY_MS      override for accounts/api.spotify.com
  MOCK_YTDLP_LATENCY_MS        override for yt-dlp searches/extractions
  MOCK_CDN_LATENCY_MS          override for mock CDN audio fetches
"""

from __future__ import annotations

import hashlib
import ipaddress
import json
import os
import re
import socket
import threading
import time
import urllib.parse

import requests
from requests.structures import CaseInsensitiveDict

_AUDIO_PAYLOAD = b"\x1aE\xdf\xa3" + b"\x00" * (256 * 1024 - 4)
_VID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-"
_LOCAL_HOSTS = {"", "localhost", "127.0.0.1", "::1", "0.0.0.0"}

_LOCK = threading.Lock()
STATS = {
    "requests": {},
    "total": 0,
    "ytdlp": 0,
    "ytdlp_search": 0,
    "ytdlp_watch": 0,
    "blocked": {},
    "blocked_total": 0,
}
_DELAY_SECONDS = {}
_BLOCKED_PRINTED = set()
_INSTALLED = False


class MockedOutboundBlocked(RuntimeError):
    """Raised whenever code under test attempts an unmocked outbound call."""


def _bump(bucket, key, amount=1):
    with _LOCK:
        STATS[bucket][key] = STATS[bucket].get(key, 0) + amount
        if bucket == "requests":
            STATS["total"] += amount


def _record_blocked(kind, detail):
    key = f"{kind}:{detail}"
    with _LOCK:
        STATS["blocked"][key] = STATS["blocked"].get(key, 0) + 1
        STATS["blocked_total"] += 1
        first_time = key not in _BLOCKED_PRINTED
        if first_time and len(_BLOCKED_PRINTED) < 40:
            _BLOCKED_PRINTED.add(key)
    if first_time:
        try:
            print(f"[mock_apis] UNMOCKED OUTBOUND BLOCKED {key}", flush=True)
        except Exception:
            pass


def snapshot():
    with _LOCK:
        return {
            "requests": dict(STATS["requests"]),
            "total": STATS["total"],
            "ytdlp": STATS["ytdlp"],
            "ytdlp_search": STATS["ytdlp_search"],
            "ytdlp_watch": STATS["ytdlp_watch"],
            "blocked": dict(STATS["blocked"]),
            "blocked_total": STATS["blocked_total"],
        }


def _ms(env_name):
    raw = os.environ.get(env_name)
    if raw is None or raw.strip() == "":
        raw = os.environ.get("MOCK_LATENCY_MS", "0")
    try:
        return max(0.0, float(raw)) / 1000.0
    except (TypeError, ValueError):
        return 0.0


def _sleep(kind):
    delay = _DELAY_SECONDS.get(kind, 0.0)
    if delay > 0:
        time.sleep(delay)


def _params_dict(params, query_string):
    merged = {}
    if query_string:
        for key, values in urllib.parse.parse_qs(query_string).items():
            if values:
                merged[key] = values[0]
    if isinstance(params, dict):
        for key, value in params.items():
            if isinstance(value, (list, tuple)):
                merged[key] = value[0] if value else ""
            else:
                merged[key] = value
    elif isinstance(params, (list, tuple)):
        for item in params:
            if isinstance(item, (list, tuple)) and len(item) == 2:
                merged[item[0]] = item[1]
    return merged


class MockResponse:
    """Minimal duck-typed ``requests.Response`` replacement."""

    def __init__(self, status_code, payload=None, content=None, headers=None, url=""):
        self.status_code = status_code
        self._payload = payload
        self._content = content if content is not None else json.dumps(payload).encode("utf-8")
        self.headers = CaseInsensitiveDict(headers or {"Content-Type": "application/json; charset=utf-8"})
        if "Content-Length" not in self.headers:
            self.headers["Content-Length"] = str(len(self._content))
        self.url = url
        self.encoding = "utf-8"
        self.reason = "OK" if status_code < 400 else "Mocked"
        self.elapsed = None

    @property
    def content(self):
        return self._content

    @property
    def text(self):
        return self._content.decode("utf-8", "replace")

    def json(self):
        return self._payload

    def iter_content(self, chunk_size=1, decode_unicode=False):
        size = chunk_size or max(1, len(self._content))
        for offset in range(0, len(self._content), size):
            yield self._content[offset:offset + size]

    def raise_for_status(self):
        if self.status_code >= 400:
            raise requests.HTTPError(f"Mocked HTTP {self.status_code} for {self.url}")

    def close(self):
        return None

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False


def _video_id(seed):
    digest = hashlib.sha1(seed.encode("utf-8")).digest()
    return "".join(_VID_ALPHABET[b % len(_VID_ALPHABET)] for b in digest[:11])


def _make_search_entries(query, count):
    count = max(1, min(int(count), 50))
    entries = []
    for i in range(count):
        vid = _video_id(f"{query}|{i}")
        artist = f"Mock Artist {i % 7}"
        entries.append({
            "id": vid,
            "title": f"{query.title()} Track {i}",
            "artist": artist,
            "creator": artist,
            "channel": artist,
            "uploader": artist,
            "duration": 150 + (i * 11) % 180,
            "view_count": 1000000 - i * 1234,
            "thumbnails": [{"url": f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"}],
            "description": "",
            "_type": "url",
        })
    return entries


def _lrclib_payload(track, artist, duration=None):
    lines = [
        "[00:01.00] Mock lyric line one",
        "[00:05.50] Mock lyric line two",
        "[00:10.25] Mock lyric line three",
    ]
    payload = {
        "id": 9000001,
        "trackName": track,
        "artistName": artist,
        "albumName": "Mock Album",
        "duration": float(duration) if duration not in (None, "") else 210.0,
        "instrumental": False,
        "plainLyrics": f"Mock lyric line one for {track}\nMock lyric line two\nMock lyric line three",
        "syncedLyrics": "\n".join(lines),
    }
    return payload


def _handle_request(method, url, params=None, headers=None):
    parts = urllib.parse.urlsplit(url)
    host = (parts.hostname or "").lower()
    path = parts.path or "/"
    merged = _params_dict(params, parts.query)

    if host == "lrclib.net" or host.endswith(".lrclib.net"):
        if path == "/api/get":
            _sleep("lrclib")
            track = str(merged.get("track_name") or merged.get("track") or "Mock Track")
            artist = str(merged.get("artist_name") or merged.get("artist") or "Mock Artist")
            duration = merged.get("duration")
            _bump("requests", "lrclib_get")
            return MockResponse(200, _lrclib_payload(track, artist, duration), url=url)
        if path == "/api/search":
            _sleep("lrclib")
            query = str(merged.get("q") or "mock query")
            _bump("requests", "lrclib_search")
            hits = [
                _lrclib_payload(query[:120], "Mock Artist", 210),
                _lrclib_payload(f"{query[:100]} (Live)", "Mock Artist", 195),
            ]
            return MockResponse(200, hits, url=url)

    if host == "accounts.spotify.com" and path == "/api/token":
        _sleep("spotify")
        _bump("requests", "spotify_token")
        return MockResponse(200, {"access_token": "mock-spotify-token", "token_type": "Bearer", "expires_in": 3600}, url=url)

    if host == "api.spotify.com":
        if path == "/v1/search":
            _sleep("spotify")
            _bump("requests", "spotify_search")
            return MockResponse(200, {
                "tracks": {
                    "items": [{
                        "id": "spseed00001",
                        "name": "Mock Seed",
                        "artists": [{"id": "spartist001", "name": "Mock Artist"}],
                        "album": {"images": [{"url": "https://mock.invalid/cover.jpg"}]},
                        "duration_ms": 210000,
                    }]
                }
            }, url=url)
        if path == "/v1/recommendations":
            _sleep("spotify")
            _bump("requests", "spotify_recs")
            tracks = []
            for i in range(12):
                tracks.append({
                    "id": f"sprec{i:05d}x",
                    "name": f"Mock Rec {i}",
                    "artists": [{"name": f"Mock Artist {i % 6}"}],
                    "album": {"images": [{"url": "https://mock.invalid/cover.jpg"}]},
                    "duration_ms": 200000 + i * 1000,
                })
            return MockResponse(200, {"tracks": tracks}, url=url)

    if host == "mock-cdn.songbuddy.invalid":
        _sleep("cdn")
        _bump("requests", "cdn_audio")
        range_header = None
        if isinstance(headers, dict):
            for key, value in headers.items():
                if str(key).lower() == "range":
                    range_header = str(value)
                    break
        base_headers = {
            "Content-Type": "audio/webm",
            "Accept-Ranges": "bytes",
        }
        if range_header:
            match = re.match(r"bytes=(\d+)-(\d*)", range_header.strip())
            if match:
                start = int(match.group(1))
                end = int(match.group(2)) if match.group(2) else len(_AUDIO_PAYLOAD) - 1
                end = min(end, len(_AUDIO_PAYLOAD) - 1)
                chunk = _AUDIO_PAYLOAD[start:end + 1]
                base_headers["Content-Range"] = f"bytes {start}-{end}/{len(_AUDIO_PAYLOAD)}"
                return MockResponse(206, content=chunk, headers=base_headers, url=url)
        return MockResponse(200, content=_AUDIO_PAYLOAD, headers=base_headers, url=url)

    _record_blocked("HTTP", f"{method} {host}{path}")
    raise MockedOutboundBlocked(f"Unmocked outbound request blocked: {method} {url}")


def _fake_session_request(
    self,
    method,
    url,
    params=None,
    data=None,
    headers=None,
    cookies=None,
    files=None,
    auth=None,
    timeout=None,
    allow_redirects=True,
    proxies=None,
    hooks=None,
    stream=None,
    verify=None,
    cert=None,
    json=None,
):
    return _handle_request((method or "GET").upper(), str(url), params=params, headers=headers)


class MockYoutubeDL:
    """Stand-in for ``yt_dlp.YoutubeDL`` used by search, radio, stream and recommender paths."""

    def __init__(self, params=None, *args, **kwargs):
        self.params = params or {}

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def extract_info(self, url, download=False, **kwargs):
        url = str(url)
        match = re.match(r"^ytsearch(\d+):(.*)$", url)
        if match:
            _sleep("ytdlp")
            count = int(match.group(1))
            query = match.group(2)
            with _LOCK:
                STATS["ytdlp"] += 1
                STATS["ytdlp_search"] += 1
            return {"entries": _make_search_entries(query, count), "_type": "playlist"}

        parts = urllib.parse.urlsplit(url)
        if "youtube.com" in parts.netloc and parts.path == "/watch":
            qs = urllib.parse.parse_qs(parts.query)
            vid = qs.get("v", [""])[0]
            if not re.fullmatch(r"[A-Za-z0-9_-]{11}", vid):
                _record_blocked("YTDLP", f"watch invalid id {vid!r}")
                raise MockedOutboundBlocked(f"Invalid video id for mocked extraction: {vid!r}")
            _sleep("ytdlp")
            with _LOCK:
                STATS["ytdlp"] += 1
                STATS["ytdlp_watch"] += 1
            expire = int(time.time()) + 3600
            return {
                "id": vid,
                "title": f"Mock Track {vid}",
                "artist": "Mock Artist",
                "creator": "Mock Artist",
                "uploader": "Mock Artist",
                "channel": "Mock Artist",
                "duration": 205,
                "url": f"https://mock-cdn.songbuddy.invalid/audio/{vid}.webm?expire={expire}",
                "acodec": "opus",
                "abr": 128,
                "ext": "webm",
                "description": "",
            }

        _record_blocked("YTDLP", url)
        raise MockedOutboundBlocked(f"Unmocked yt-dlp extraction blocked: {url}")


def _is_local_host(host):
    if host is None:
        return True
    if isinstance(host, bytes):
        host = host.decode("ascii", "ignore")
    value = str(host).strip().lower()
    if value in _LOCAL_HOSTS:
        return True
    try:
        ip = ipaddress.ip_address(value)
    except ValueError:
        return False
    return ip.is_loopback or ip.is_unspecified


def _guarded_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
    if not _is_local_host(host):
        _record_blocked("DNS", str(host))
        raise MockedOutboundBlocked(f"Unmocked DNS lookup blocked: {host}")
    return _ORIGINAL_GETADDRINFO(host, port, family, type, proto, flags)


def _guarded_create_connection(address, *args, **kwargs):
    host = address[0] if isinstance(address, (tuple, list)) and address else address
    if not _is_local_host(host):
        _record_blocked("SOCKET", str(host))
        raise MockedOutboundBlocked(f"Unmocked outbound connection blocked: {address}")
    return _ORIGINAL_CREATE_CONNECTION(address, *args, **kwargs)


def _guarded_connect(self, address):
    host = address[0] if isinstance(address, (tuple, list)) and address else address
    if not _is_local_host(host):
        _record_blocked("SOCKET", str(host))
        raise MockedOutboundBlocked(f"Unmocked outbound connect blocked: {address}")
    return _ORIGINAL_SOCKET_CONNECT(self, address)


_ORIGINAL_GETADDRINFO = socket.getaddrinfo
_ORIGINAL_CREATE_CONNECTION = socket.create_connection
_ORIGINAL_SOCKET_CONNECT = socket.socket.connect


def install():
    """Patch requests, yt-dlp and socket boundaries. Safe to call more than once."""
    global _INSTALLED
    if _INSTALLED:
        return
    _DELAY_SECONDS.update({
        "lrclib": _ms("MOCK_LRCLIB_LATENCY_MS"),
        "spotify": _ms("MOCK_SPOTIFY_LATENCY_MS"),
        "ytdlp": _ms("MOCK_YTDLP_LATENCY_MS"),
        "cdn": _ms("MOCK_CDN_LATENCY_MS"),
    })

    requests.sessions.Session.request = _fake_session_request

    try:
        import yt_dlp
        yt_dlp.YoutubeDL = MockYoutubeDL
    except Exception as exc:  # pragma: no cover - import failure should be loud
        print(f"[mock_apis] WARNING: could not patch yt_dlp: {exc}", flush=True)

    socket.getaddrinfo = _guarded_getaddrinfo
    socket.create_connection = _guarded_create_connection
    socket.socket.connect = _guarded_connect
    _INSTALLED = True
