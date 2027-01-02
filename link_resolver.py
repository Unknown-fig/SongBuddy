"""Resolve music share links pasted into search (YouTube, Spotify, Apple Music,
SoundCloud, Deezer) into a playable track or a clean search query.

Only allow-listed music hosts are ever contacted. Provider metadata comes from
their public oEmbed endpoints plus the public iTunes Search API; no credentials
are required. Every network call is short-lived and failures degrade to a clean
search query (or a helpful validation error) rather than raising.
"""
from __future__ import annotations

import html
import re
import urllib.parse
from typing import Any, Callable, Dict, List, Optional, Tuple

import requests

MAX_LINK_LENGTH = 2048
USER_AGENT = "SongBuddy-LinkResolver/1.0 (+https://songbuddy.studio)"
YOUTUBE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
URL_RE = re.compile(r"https?://[^\s<>'\"]+", re.IGNORECASE)

PLATFORM_LABELS = {
    "youtube": "YouTube",
    "spotify": "Spotify",
    "apple_music": "Apple Music",
    "soundcloud": "SoundCloud",
    "deezer": "Deezer",
    "tidal": "Tidal",
    "amazon_music": "Amazon Music",
}


class LinkResolveError(ValueError):
    """A user-facing validation error for an unsupported or invalid link."""

    def __init__(self, message: str, status_code: int = 400):
        super().__init__(message)
        self.message = message
        self.status_code = status_code


def extract_first_url(text: Any) -> Optional[str]:
    if not isinstance(text, str):
        return None
    match = URL_RE.search(text.strip())
    if not match:
        return None
    url = match.group(0).rstrip(").,;!?]>\"'")
    if len(url) > MAX_LINK_LENGTH:
        return None
    return url


def _clean_text(value: Any) -> str:
    text = html.unescape(str(value or ""))
    return re.sub(r"\s+", " ", text).strip()


def _http_get_json(url: str, params: Optional[Dict[str, str]] = None) -> Optional[Dict[str, Any]]:
    # Public provider metadata endpoints are called directly; ignoring ambient
    # proxy env vars avoids stalling on misconfigured local HTTP_PROXY entries.
    session = requests.Session()
    session.trust_env = False
    try:
        resp = session.get(
            url,
            params=params or None,
            timeout=(3.05, 4.5),
            headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
        )
        if resp.status_code != 200:
            return None
        content = resp.content[:65536]
        import json

        data = json.loads(content.decode("utf-8", errors="replace"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None
    finally:
        session.close()


def _youtube_video_id(parsed: urllib.parse.SplitResult) -> Optional[str]:
    host = (parsed.hostname or "").lower()
    if host in ("youtu.be", "www.youtu.be"):
        candidate = parsed.path.strip("/").split("/")[0]
        return candidate if YOUTUBE_ID_RE.match(candidate or "") else None
    segments = [seg for seg in parsed.path.split("/") if seg]
    if segments and segments[0] in ("shorts", "live", "embed", "v"):
        candidate = segments[1] if len(segments) > 1 else ""
        return candidate if YOUTUBE_ID_RE.match(candidate) else None
    query = urllib.parse.parse_qs(parsed.query)
    candidate = (query.get("v") or [""])[0]
    return candidate if YOUTUBE_ID_RE.match(candidate) else None


def _resolve_youtube(parsed: urllib.parse.SplitResult, url: str, http_get) -> Dict[str, Any]:
    video_id = _youtube_video_id(parsed)
    if not video_id:
        raise LinkResolveError(
            "That YouTube link doesn't point to a single video. Paste a video link instead.",
            status_code=422,
        )
    watch_url = f"https://www.youtube.com/watch?v={video_id}"
    meta = http_get(
        "https://www.youtube.com/oembed",
        {"url": watch_url, "format": "json"},
    ) or {}
    title = _clean_text(meta.get("title")) or "Shared YouTube video"
    artist = _clean_text(meta.get("author_name")) or "YouTube"
    artist = re.sub(r"\s*-\s*Topic$", "", artist, flags=re.IGNORECASE).strip() or "YouTube"
    thumbnail = _clean_text(meta.get("thumbnail_url")) or f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"
    track = {
        "id": video_id,
        "title": title,
        "artist": artist,
        "album": "Shared from YouTube",
        "thumbnail": thumbnail,
        "duration": 0,
        "duration_formatted": "",
        "source": "youtube-link",
        "source_url": watch_url,
    }
    query = _clean_text(f"{title} {artist}")[:180]
    return {
        "platform": "youtube",
        "kind": "track",
        "url": watch_url,
        "title": title,
        "artist": artist,
        "thumbnail": thumbnail,
        "query": query,
        "track": track,
        "message": "Resolved YouTube link",
    }


def _itunes_enrich(title: str, artist_hint: str = "", http_get=_http_get_json) -> Dict[str, str]:
    term = _clean_text(f"{title} {artist_hint}")[:120]
    if not term:
        return {}
    data = http_get(
        "https://itunes.apple.com/search",
        {"term": term, "entity": "song", "limit": "1", "media": "music"},
    ) or {}
    results = data.get("results")
    if not isinstance(results, list) or not results or not isinstance(results[0], dict):
        return {}
    hit = results[0]
    return {
        "title": _clean_text(hit.get("trackName")),
        "artist": _clean_text(hit.get("artistName")),
        "thumbnail": _clean_text(hit.get("artworkUrl100")),
        "duration_ms": str(hit.get("trackTimeMillis") or ""),
    }


def _resolve_spotify(parsed: urllib.parse.SplitResult, url: str, http_get) -> Dict[str, Any]:
    segments = [seg for seg in parsed.path.split("/") if seg]
    if segments and re.fullmatch(r"intl-[a-z]{2}", segments[0], flags=re.IGNORECASE):
        segments = segments[1:]
    if len(segments) < 2 or segments[0] not in ("track", "album", "playlist", "artist", "episode", "show"):
        raise LinkResolveError("That Spotify link doesn't point to a track, album, playlist or artist.", status_code=422)
    kind = segments[0]
    spotify_id = re.sub(r"[^A-Za-z0-9]", "", segments[1])
    if not spotify_id:
        raise LinkResolveError("That Spotify link is missing its item ID.", status_code=422)
    canonical = f"https://open.spotify.com/{kind}/{spotify_id}"
    meta = http_get("https://open.spotify.com/oembed", {"url": canonical}) or {}
    title = _clean_text(meta.get("title"))
    thumbnail = _clean_text(meta.get("thumbnail_url"))
    artist = ""
    if title:
        enriched = _itunes_enrich(title, "", http_get)
        enriched_title = enriched.get("title") or ""
        # Only trust the iTunes artist when the returned song title clearly matches.
        if enriched_title and enriched_title.lower() == title.lower():
            artist = enriched.get("artist") or ""
            if not thumbnail:
                thumbnail = enriched.get("thumbnail") or ""
    if not title:
        raise LinkResolveError(
            "Spotify didn't return details for that link. Try searching for the song name.",
            status_code=502,
        )
    query = _clean_text(f"{title} {artist}")[:180]
    return {
        "platform": "spotify",
        "kind": kind,
        "url": canonical,
        "title": title,
        "artist": artist,
        "thumbnail": thumbnail,
        "query": query,
        "track": None,
        "message": f"Found “{title}” on Spotify",
    }


def _slug_words(slug: str) -> str:
    text = urllib.parse.unquote(slug or "")
    text = re.sub(r"[-_]+", " ", text)
    text = re.sub(r"\b(?:deluxe|remastered|edition|version|single|ep)\b", " ", text, flags=re.IGNORECASE)
    return _clean_text(text)


def _resolve_apple_music(parsed: urllib.parse.SplitResult, url: str, http_get) -> Dict[str, Any]:
    segments = [seg for seg in parsed.path.split("/") if seg]
    kind = "track"
    slug = ""
    for seg in segments:
        if seg in ("album", "song", "artist", "playlist"):
            kind = "track" if seg == "song" else seg
        elif seg not in ("us", "gb", "in", "ca", "au", "de", "fr", "jp") and not seg.isdigit():
            slug = seg if not slug else slug
    seed = _slug_words(slug)
    if not seed:
        raise LinkResolveError("That Apple Music link is missing a song or album name.", status_code=422)
    enriched = _itunes_enrich(seed, "", http_get)
    title = enriched.get("title") or seed
    artist = enriched.get("artist") or ""
    thumbnail = enriched.get("thumbnail") or ""
    query = _clean_text(f"{title} {artist}")[:180]
    return {
        "platform": "apple_music",
        "kind": kind,
        "url": url,
        "title": title,
        "artist": artist,
        "thumbnail": thumbnail,
        "query": query,
        "track": None,
        "message": f"Found “{title}” on Apple Music",
    }


def _resolve_soundcloud(parsed: urllib.parse.SplitResult, url: str, http_get) -> Dict[str, Any]:
    clean_url = f"https://soundcloud.com{parsed.path}".rstrip("/")
    meta = http_get("https://soundcloud.com/oembed", {"format": "json", "url": clean_url}) or {}
    title = _clean_text(meta.get("title"))
    artist = _clean_text(meta.get("author_name"))
    if artist and title.lower().endswith(f" by {artist.lower()}"):
        title = title[: -(len(artist) + 4)].strip()
    if not title:
        raise LinkResolveError(
            "SoundCloud didn't return details for that link. Try searching for the track name.",
            status_code=502,
        )
    thumbnail = _clean_text(meta.get("thumbnail_url"))
    query = _clean_text(f"{title} {artist}")[:180]
    return {
        "platform": "soundcloud",
        "kind": "track",
        "url": clean_url,
        "title": title,
        "artist": artist,
        "thumbnail": thumbnail,
        "query": query,
        "track": None,
        "message": f"Found “{title}” on SoundCloud",
    }


def _resolve_deezer(parsed: urllib.parse.SplitResult, url: str, http_get) -> Dict[str, Any]:
    segments = [seg for seg in parsed.path.split("/") if seg]
    if segments and segments[0] in ("us", "en", "fr", "de", "gb", "in"):
        segments = segments[1:]
    if len(segments) < 2 or segments[0] not in ("track", "album", "playlist", "artist"):
        raise LinkResolveError("That Deezer link doesn't point to a track, album, playlist or artist.", status_code=422)
    kind = segments[0]
    item_id = segments[1].split("?")[0]
    if not item_id.isdigit():
        raise LinkResolveError("That Deezer link is missing its item ID.", status_code=422)
    canonical = f"https://www.deezer.com/{kind}/{item_id}"
    meta = http_get("https://api.deezer.com/oembed", {"url": canonical}) or {}
    title = _clean_text(meta.get("title"))
    artist = _clean_text(meta.get("author_name"))
    if not title:
        raise LinkResolveError(
            "Deezer didn't return details for that link. Try searching for the song name.",
            status_code=502,
        )
    thumbnail = _clean_text(meta.get("thumbnail_url"))
    query = _clean_text(f"{title} {artist}")[:180]
    return {
        "platform": "deezer",
        "kind": kind,
        "url": canonical,
        "title": title,
        "artist": artist,
        "thumbnail": thumbnail,
        "query": query,
        "track": None,
        "message": f"Found “{title}” on Deezer",
    }


def _platform_for_host(host: str) -> Optional[str]:
    host = host.lower().strip(".")
    if host in ("youtu.be", "youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtube-nocookie.com", "www.youtube-nocookie.com"):
        return "youtube"
    if host in ("open.spotify.com", "play.spotify.com"):
        return "spotify"
    if host in ("music.apple.com", "itunes.apple.com", "geo.music.apple.com", "geo.itunes.apple.com"):
        return "apple_music"
    if host in ("soundcloud.com", "www.soundcloud.com", "m.soundcloud.com", "on.soundcloud.com"):
        return "soundcloud"
    if host in ("deezer.com", "www.deezer.com"):
        return "deezer"
    if host in ("tidal.com", "www.tidal.com", "listen.tidal.com"):
        return "tidal"
    if host.startswith("music.amazon."):
        return "amazon_music"
    return None


def resolve_music_link(raw_text: Any, http_get: Callable = _http_get_json) -> Dict[str, Any]:
    """Resolve a pasted music URL (or share text containing one) to a response dict."""
    if not isinstance(raw_text, str) or not raw_text.strip():
        raise LinkResolveError("Paste a music link to resolve it.", status_code=400)
    if len(raw_text) > MAX_LINK_LENGTH + 200:
        raise LinkResolveError("That link is too long.", status_code=400)
    url = extract_first_url(raw_text)
    if not url:
        raise LinkResolveError("That doesn't look like a music link.", status_code=400)
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.hostname:
        raise LinkResolveError("Only http and https links are supported.", status_code=400)
    platform = _platform_for_host(parsed.hostname)
    if not platform:
        raise LinkResolveError(
            "Unsupported link. Paste a YouTube, Spotify, Apple Music, SoundCloud or Deezer link.",
            status_code=422,
        )
    if platform in ("tidal", "amazon_music"):
        raise LinkResolveError(
            f"{PLATFORM_LABELS[platform]} links aren't supported yet. Paste a song name to search instead.",
            status_code=422,
        )
    if platform == "youtube":
        result = _resolve_youtube(parsed, url, http_get)
    elif platform == "spotify":
        result = _resolve_spotify(parsed, url, http_get)
    elif platform == "apple_music":
        result = _resolve_apple_music(parsed, url, http_get)
    elif platform == "soundcloud":
        result = _resolve_soundcloud(parsed, url, http_get)
    else:
        result = _resolve_deezer(parsed, url, http_get)

    result["ok"] = True
    result["platformLabel"] = PLATFORM_LABELS.get(platform, platform)
    result["url"] = result.get("url") or url
    return result
