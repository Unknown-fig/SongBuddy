import os
import sys
import re
import ssl
import json
import hashlib
import secrets
import time
import io
import shutil
import ipaddress
import psutil
import urllib.parse
import threading
from datetime import datetime, timezone
from collections import OrderedDict
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
import math
from pathlib import Path
from typing import Dict, Any, List, Optional, Tuple, Union
import requests
import yt_dlp
from dotenv import load_dotenv
from pydantic import ValidationError

# Ensure UTF-8 output on Windows consoles
if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

# 1. Load configuration and environment
load_dotenv()
from config import SECRET_KEY, ENVIRONMENT, DOWNLOAD_DIR
from feature_flags import (
    ENABLE_OPENSUBSONIC,
    ENABLE_BUDDY_FEED,
    ENABLE_PARTY_JUKEBOX,
    ENABLE_SHARE_LINKS,
)
from auth import auth_manager, extract_bearer_token
from validators import (
    FEEDBACK_ENDPOINT_ACTIONS,
    STREAM_QUALITIES,
    WEEKDAYS,
    FeedbackRequestValidator,
    InputValidationError,
    LoginCredentialsValidator,
    LyricsQueryValidator,
    RecommendationProfileValidator,
    SearchQueryValidator,
    UserCredentialsValidator,
    VideoIDValidator,
    parse_json_enum,
    parse_json_int,
    parse_json_str,
    parse_query_bool,
    parse_query_enum,
    parse_query_float,
    parse_query_int,
)
from rate_limiter import AdvancedRateLimiter
from library_store import library_store
from importer import import_playlist_by_url
from network_resilience import (
    cookie_pool_manager,
    fetch_sponsorblock_segments,
    inspect_cdn_stream_expiry,
    refresh_stream_token,
    audio_disk_cache
)
from social_jukebox import (
    jukebox_manager,
    share_link_manager,
    generate_qr_svg
)
from recommender import recommendation_engine
from search_engine import search_engine, classify_media_type
from buddy_feed import buddy_feed_manager
from kv_cache import kv_get_json, kv_set_json

# Track server start time
SERVER_START_TIME = time.time()

# Configure structured logging (Phase 1, Step 1.1)
def setup_logging():
    log_level = os.getenv("LOG_LEVEL", "INFO").upper()
    log_format = os.getenv("LOG_FORMAT", "text").lower()

    if log_format == "json":
        class JsonFormatter(logging.Formatter):
            def format(self, record):
                log_obj = {
                    "timestamp": datetime.now(timezone.utc).isoformat() + "Z",
                    "level": record.levelname,
                    "logger": record.name,
                    "message": record.getMessage(),
                    "module": record.module,
                    "function": record.funcName,
                    "line": record.lineno
                }
                if record.exc_info:
                    log_obj["exception"] = self.formatException(record.exc_info)
                return json.dumps(log_obj)

        handler = logging.StreamHandler(sys.stdout)
        handler.setFormatter(JsonFormatter())
    else:
        handler = logging.StreamHandler(sys.stdout)
        formatter = logging.Formatter(
            '[%(asctime)s] %(levelname)s [%(name)s.%(funcName)s:%(lineno)d] %(message)s',
            datefmt='%Y-%m-%d %H:%M:%S'
        )
        handler.setFormatter(formatter)

    logging.basicConfig(
        level=getattr(logging, log_level, logging.INFO),
        handlers=[handler]
    )
    return logging.getLogger("songbuddy")

import logging
logger = setup_logging()

# Project paths
BASE_DIR = Path(__file__).parent.resolve()
PUBLIC_DIR = BASE_DIR / "public"

# Request body ceiling for POST/DELETE/OpenSubsonic payloads (bytes).
def _int_env(name: str, default: int) -> int:
    try:
        value = int(os.getenv(name, str(default)))
        return value if value > 0 else default
    except (TypeError, ValueError):
        return default

MAX_JSON_BODY_BYTES = _int_env("MAX_JSON_BODY_BYTES", 1024 * 1024)
MAX_QR_URL_LENGTH = 2048

# Thumbnail color extraction policy: only YouTube artwork hosts that SongBuddy
# actually renders, HTTPS only, bounded fetches, and bounded image dimensions.
YOUTUBE_THUMBNAIL_HOSTS = frozenset({"i.ytimg.com"})
MAX_THUMBNAIL_URL_LENGTH = 2048
MAX_THUMBNAIL_BYTES = 5 * 1024 * 1024
MAX_THUMBNAIL_WIDTH = 4096
MAX_THUMBNAIL_HEIGHT = 4096
MAX_THUMBNAIL_PIXELS = 12_000_000
THUMBNAIL_FETCH_TIMEOUT = (3.0, 5.0)
MAX_THUMBNAIL_REDIRECTS = 3
THUMBNAIL_REDIRECT_STATUSES = frozenset({301, 302, 303, 307, 308})

# Optional feature namespaces are closed unless their startup flag is enabled.
FEATURE_ROUTES = (
    ("/rest", ENABLE_OPENSUBSONIC),
    ("/api/social", ENABLE_BUDDY_FEED),
    ("/api/jukebox", ENABLE_PARTY_JUKEBOX),
    ("/api/share", ENABLE_SHARE_LINKS),
)

# TODO(validate-before-re-enable): the handlers below are disabled by default
# and intentionally skipped by the strict input-validation pass. Add JSON 400
# validation for them before enabling their feature flags:
# - /api/social/* (buddy feed): limit query int; strict string/bool/int JSON
#   fields (track, is_playing, progress, private_session, friend_id/name).
# - /api/jukebox/*: strict room code, max_guest_songs/duration_hours ints,
#   queue_id/direction enums, and object-shaped track payloads.
# - /api/share/*: token/type enums, id/title/artist strings, duration_hours
#   integer range, and allow_download boolean.
# - /rest/* (OpenSubsonic): strict integer parsing (for example songCount and
#   offsets), redirect booleans, and form/JSON payload field validation.
# /api/user/* is retired and always returns 404 before parsing or auth.


def _is_disabled_feature_path(path: str) -> bool:
    for prefix, enabled in FEATURE_ROUTES:
        if not enabled and (path == prefix or path.startswith(prefix + "/")):
            return True
    return False

# Single source of truth for browser hardening headers (mirrored in vercel.json).
# style-src needs 'unsafe-inline' because the app markup uses inline style="..."
# attributes; scripts are all external and get no 'unsafe-inline'/'unsafe-eval'.
# connect/img/media stay scheme-wide because the Android app can target arbitrary
# LAN HTTP servers (e.g. http://192.168.x.x:8000) as well as SongBuddy Cloud.
CSP_POLICY = (
    "default-src 'self'; "
    "script-src 'self' https://www.youtube.com https://s.ytimg.com "
    "https://www.gstatic.com https://apis.google.com https://accounts.google.com "
    "https://songbuddy-0.firebaseapp.com; "
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
    "font-src 'self' https://fonts.gstatic.com data:; "
    "img-src 'self' data: blob: https: http:; "
    "media-src 'self' blob: data: https: http:; "
    "connect-src 'self' https: http: wss: ws:; "
    "frame-src 'self' https://www.youtube.com https://www.youtube-nocookie.com "
    "https://songbuddy-0.firebaseapp.com https://*.firebaseapp.com "
    "https://accounts.google.com https://apis.google.com; "
    "worker-src 'self' blob:; manifest-src 'self'; object-src 'none'; "
    "base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
)
CSP_META_POLICY = CSP_POLICY.replace("; frame-ancestors 'none'", "")
HSTS_HEADER_VALUE = "max-age=31536000; includeSubDomains"
COOP_HEADER_VALUE = "same-origin-allow-popups"

CORS_DEFAULT_ORIGINS = {
    "http://localhost",
    "https://localhost",
    "capacitor://localhost",
}
CORS_ALLOWED_METHODS = ("GET", "POST", "DELETE", "OPTIONS", "HEAD")
CORS_ALLOWED_HEADERS = (
    "Authorization",
    "Content-Type",
    "Range",
    "Accept",
    "X-Guest-ID",
    "X-Host-Token",
)

# Operator-only diagnostics/cookie controls. The operator secret is read from
# the environment on every request and is deliberately NOT a CORS-allowed
# header: these endpoints are server-to-operator controls, not browser APIs.
OPERATOR_HEADER_NAME = "X-Operator-Secret"
OPERATOR_AUTH_ERROR_MESSAGE = "Operator authorization required."
OPERATOR_SECRET_MIN_LENGTH = 32
OPERATOR_GET_ENDPOINTS = frozenset({"/api/health/detailed", "/api/health/cookies"})
MAX_STREAM_OFFSET = 10 ** 12


def _normalize_origin(value: str) -> str:
    """Returns a normalized http/https/capacitor origin or '' when invalid."""
    raw = (value or "").strip()
    if not raw or raw == "*":
        return ""
    try:
        parsed = urllib.parse.urlsplit(raw)
    except ValueError:
        return ""
    if parsed.scheme.lower() not in ("http", "https", "capacitor"):
        return ""
    if not parsed.hostname or parsed.username or parsed.password:
        return ""
    if parsed.path not in ("", "/") or parsed.query or parsed.fragment:
        return ""
    port = ""
    try:
        port_num = parsed.port
    except ValueError:
        return ""
    if port_num:
        port = f":{port_num}"
    host = parsed.hostname.lower()
    if ":" in host:
        host = f"[{host}]"
    return f"{parsed.scheme.lower()}://{host}{port}"


def get_allowed_cors_origins() -> set:
    """Allow-list: Capacitor local origins plus any CORS_ORIGIN entries."""
    allowed = set(CORS_DEFAULT_ORIGINS)
    configured = os.getenv("CORS_ORIGIN", "")
    for entry in configured.split(","):
        origin = _normalize_origin(entry)
        if origin:
            allowed.add(origin)
    return allowed


def _is_allowed_http_url(value: str, max_length: int = 2048) -> bool:
    """True only for absolute http(s) URLs without embedded credentials."""
    if not isinstance(value, str):
        return False
    candidate = value.strip()
    if not candidate or len(candidate) > max_length:
        return False
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in candidate):
        return False
    try:
        parsed = urllib.parse.urlsplit(candidate)
    except ValueError:
        return False
    if parsed.scheme.lower() not in ("http", "https"):
        return False
    if not parsed.hostname or parsed.username is not None or parsed.password is not None:
        return False
    return True


def _is_allowed_thumbnail_url(value: str) -> bool:
    """True only for HTTPS thumbnail URLs on the explicit YouTube host allow-list."""
    if not isinstance(value, str):
        return False
    if not value or len(value) > MAX_THUMBNAIL_URL_LENGTH:
        return False
    if any(ord(ch) <= 0x20 or ord(ch) == 0x7F or ch == "\\" for ch in value):
        return False
    try:
        parsed = urllib.parse.urlsplit(value)
        port = parsed.port
    except ValueError:
        return False
    if parsed.scheme.lower() != "https":
        return False
    if parsed.username is not None or parsed.password is not None:
        return False
    if port not in (None, 443):
        return False
    if (parsed.hostname or "").lower() not in YOUTUBE_THUMBNAIL_HOSTS:
        return False
    return parsed.path.startswith("/")


def _thumb_color_cache_key(video_id: str, url: str) -> Tuple[str, str]:
    """Cache entries are scoped to both the video and the validated artwork URL."""
    return (video_id, url)


class RequestBodyError(Exception):
    """Raised when a request body cannot be read within policy."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message

# Global Constants
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
YOUTUBE_ID_REGEX = re.compile(r"^[A-Za-z0-9_-]{11}$")
TITLE_CLEANUP_REGEX = re.compile(
    r"(?i)\s*[\(\[](?:official\s*(?:video|audio|music\s*video|lyric\s*video|visualizer|mv|performance)?|lyrics?|4k|8k|hd|remastered|audio|hq|full\s*song|video|lyric|special\s*version)[\)\]]"
)
CHANNEL_CLEANUP_REGEX = re.compile(
    r"(?i)\s*(?:VEVO|Official|Topic|Channel|Music|Records|Entertainment)$"
)

# Concurrency & Locks
MAX_CONCURRENT_EXTRACTIONS = 4
EXTRACTION_SEMAPHORE = threading.Semaphore(MAX_CONCURRENT_EXTRACTIONS)
VIDEO_LOCKS: Dict[str, threading.Lock] = {}
VIDEO_LOCKS_GUARD = threading.Lock()

def get_video_lock(video_id: str) -> threading.Lock:
    """Returns a per-video-id mutex to deduplicate concurrent extractions for the same track."""
    with VIDEO_LOCKS_GUARD:
        if video_id not in VIDEO_LOCKS:
            VIDEO_LOCKS[video_id] = threading.Lock()
        return VIDEO_LOCKS[video_id]

# Thread-Safe Bounded LRU Cache with TTL eviction
class BoundedLRUCache:
    def __init__(self, capacity: int = 256, default_ttl: Optional[float] = None):
        self.capacity = capacity
        self.default_ttl = default_ttl
        self._cache: OrderedDict[Any, Tuple[Any, Optional[float]]] = OrderedDict()
        self._lock = threading.Lock()

    def get(self, key: Any) -> Optional[Any]:
        with self._lock:
            if key not in self._cache:
                return None
            val, expires_at = self._cache[key]
            if expires_at is not None and time.time() > expires_at:
                del self._cache[key]
                return None
            self._cache.move_to_end(key)
            return val

    def set(self, key: Any, value: Any, ttl: Optional[float] = None):
        ttl_seconds = ttl if ttl is not None else self.default_ttl
        expires_at = time.time() + ttl_seconds if ttl_seconds else None
        with self._lock:
            if key in self._cache:
                self._cache.move_to_end(key)
            self._cache[key] = (value, expires_at)
            if len(self._cache) > self.capacity:
                self._cache.popitem(last=False)

    def pop(self, key: Any, default: Any = None) -> Any:
        with self._lock:
            entry = self._cache.pop(key, None)
            return entry[0] if entry is not None else default

SEARCH_CACHE_TTL_SECONDS = _int_env("SEARCH_CACHE_TTL_SECONDS", 300)

STREAM_CACHE = BoundedLRUCache(capacity=200, default_ttl=4 * 3600)   # 4h TTL
RADIO_CACHE = BoundedLRUCache(capacity=100, default_ttl=2 * 3600)    # 2h TTL
SEARCH_CACHE = BoundedLRUCache(capacity=200, default_ttl=SEARCH_CACHE_TTL_SECONDS)  # 5m TTL
LYRICS_CACHE = BoundedLRUCache(capacity=500, default_ttl=24 * 3600)  # 24h TTL
THUMB_COLOR_CACHE = BoundedLRUCache(capacity=300, default_ttl=24 * 3600)  # 24h TTL
HTTP_SESSION = requests.Session()
HTTP_SESSION.headers.update({"User-Agent": USER_AGENT})

# Simple & Advanced Rate Limiters for Compatibility
class SimpleRateLimiter:
    def __init__(self, max_requests: int = 80, window_seconds: float = 60.0):
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self._clients: Dict[str, List[float]] = {}
        self._lock = threading.Lock()

    def is_allowed(self, client_ip: str) -> bool:
        now = time.time()
        cutoff = now - self.window_seconds
        with self._lock:
            timestamps = self._clients.get(client_ip, [])
            timestamps = [ts for ts in timestamps if ts > cutoff]
            if len(timestamps) >= self.max_requests:
                self._clients[client_ip] = timestamps
                return False
            timestamps.append(now)
            self._clients[client_ip] = timestamps
            if len(self._clients) > 5000:
                self._clients = {k: v for k, v in self._clients.items() if v and v[-1] > cutoff}
            return True

STREAM_RATE_LIMITER = SimpleRateLimiter(max_requests=100, window_seconds=60.0)
RATE_LIMITER = AdvancedRateLimiter()

# Maps HTTP routes to the endpoint keys configured in AdvancedRateLimiter.LIMITS.
RATE_LIMIT_ROUTE_KEYS = {
    "/api/search": "api_search",
    "/api/stream": "api_stream",
    "/api/stream/refresh": "api_stream",
    "/api/stream/prewarm": "api_stream",
    "/api/radio": "api_radio",
    "/api/lyrics": "api_lyrics",
    "/api/lyrics/sse": "api_lyrics",
    "/api/karaoke": "api_lyrics",
    "/api/feedback": "api_feedback",
}


def resolve_rate_limit_key(method: str, path: str) -> str:
    """Maps a request path to its rate-limit bucket key."""
    if path.startswith("/rest/"):
        return "rest_subsonic"
    if path == "/api/recommendations" or path.startswith("/api/recommendations/"):
        return "api_recommendations"
    if path in RATE_LIMIT_ROUTE_KEYS:
        return RATE_LIMIT_ROUTE_KEYS[path]
    if method == "POST" and path.startswith("/api/auth/"):
        return "api_auth"
    return "default"

# Multi-Tier Persistent User Store & Database
from user_store import user_store

def load_users() -> Dict[str, Dict[str, Any]]:
    return user_store.load_users()

def save_users():
    user_store.save_users(USERS_DB)

USERS_DB = load_users()

# Curated Trending Tracks for initial launch
FEATURED_TRACKS = [
    {
        "id": "4NRXx6U8ABQ",
        "title": "Blinding Lights",
        "artist": "The Weeknd",
        "album": "After Hours",
        "duration": 200,
        "duration_formatted": "3:20",
        "thumbnail": "https://i.ytimg.com/vi/4NRXx6U8ABQ/hqdefault.jpg"
    },
    {
        "id": "kTJczUoc26U",
        "title": "STAY",
        "artist": "The Kid LAROI, Justin Bieber",
        "album": "F*CK LOVE 3: OVER YOU",
        "duration": 141,
        "duration_formatted": "2:21",
        "thumbnail": "https://i.ytimg.com/vi/kTJczUoc26U/hqdefault.jpg"
    },
    {
        "id": "0-7IHOXkiV8",
        "title": "Way Down We Go",
        "artist": "KALEO",
        "album": "A/B",
        "duration": 219,
        "duration_formatted": "3:39",
        "thumbnail": "https://i.ytimg.com/vi/0-7IHOXkiV8/hqdefault.jpg"
    },
    {
        "id": "TUVcZfQe-Kw",
        "title": "Levitating",
        "artist": "Dua Lipa",
        "album": "Future Nostalgia",
        "duration": 203,
        "duration_formatted": "3:23",
        "thumbnail": "https://i.ytimg.com/vi/TUVcZfQe-Kw/hqdefault.jpg"
    },
    {
        "id": "34Na4j8AVgA",
        "title": "Starboy",
        "artist": "The Weeknd ft. Daft Punk",
        "album": "Starboy",
        "duration": 230,
        "duration_formatted": "3:50",
        "thumbnail": "https://i.ytimg.com/vi/34Na4j8AVgA/hqdefault.jpg"
    },
    {
        "id": "fJ9rUzIMcZQ",
        "title": "Bohemian Rhapsody",
        "artist": "Queen",
        "album": "A Night at the Opera",
        "duration": 354,
        "duration_formatted": "5:54",
        "thumbnail": "https://i.ytimg.com/vi/fJ9rUzIMcZQ/hqdefault.jpg"
    },
    {
        "id": "YQHsXMglC9A",
        "title": "Hello",
        "artist": "Adele",
        "album": "25",
        "duration": 295,
        "duration_formatted": "4:55",
        "thumbnail": "https://i.ytimg.com/vi/YQHsXMglC9A/hqdefault.jpg"
    },
    {
        "id": "hT_nvWreIhg",
        "title": "Counting Stars",
        "artist": "OneRepublic",
        "album": "Native",
        "duration": 257,
        "duration_formatted": "4:17",
        "thumbnail": "https://i.ytimg.com/vi/hT_nvWreIhg/hqdefault.jpg"
    }
]

def is_valid_youtube_id(video_id: str) -> bool:
    """Validates YouTube video ID format to prevent arbitrary parameter injection."""
    return bool(video_id and YOUTUBE_ID_REGEX.match(video_id))

def format_duration(seconds: Optional[Union[int, float]]) -> str:
    """Safely formats seconds into M:SS."""
    if seconds is None:
        return "0:00"
    try:
        sec = float(seconds)
        if math.isnan(sec) or math.isinf(sec) or sec <= 0:
            return "0:00"
        total_sec = int(sec)
        m = total_sec // 60
        s = total_sec % 60
        return f"{m}:{s:02d}"
    except (ValueError, TypeError):
        return "0:00"

GENERIC_CHANNELS = {
    "release", "release - topic", "various artists", "various artists - topic",
    "topic", "unknown", "unknown artist", "auto-generated by youtube"
}

def clean_track_title(raw_title: str, default_artist: str, query: str = "", description: str = "") -> Tuple[str, str]:
    """
    Intelligently extracts the true Song Title and Artist from noisy YouTube video titles and descriptions.
    Preserves exact song names instead of swapping them with movie names or descriptors, and extracts real artists from YouTube Music distributor descriptions.
    """
    if not raw_title:
        return ("Unknown Track", default_artist or "Unknown Artist")

    raw = raw_title.strip()

    # 1. Clean bracketed boilerplates: [Official Video], (Audio), (Lyrics), [4K], etc.
    cleaned = TITLE_CLEANUP_REGEX.sub("", raw).strip()
    cleaned = re.sub(r"^[\"\'“‘]+|[\"\'”’]+$", "", cleaned).strip()
    # Normalize unicode dashes (en-dash, em-dash) to standard " - "
    cleaned = re.sub(r"\s*[–—]\s*", " - ", cleaned)

    # 2. Check for pipe delimiter: e.g. "Kesariya - Brahmāstra | Ranbir Kapoor... | Pritam | Arijit Singh"
    pipe_parts = [p.strip() for p in cleaned.split("|") if p.strip()]
    first_segment = pipe_parts[0] if pipe_parts else cleaned
    other_segments = pipe_parts[1:] if len(pipe_parts) > 1 else []

    # Clean channel / default artist
    clean_chan = CHANNEL_CLEANUP_REGEX.sub("", default_artist).strip() if default_artist else "Unknown Artist"
    is_label_channel = any(lbl in (default_artist or "").lower() for lbl in [
        "music", "records", "series", "vevo", "label", "entertainment", 
        "films", "company", "official", "bollywood", "studio", "tips", "zee"
    ])

    title = first_segment
    artist = clean_chan or default_artist or "Unknown Artist"

    # 3. Check for dash delimiter " - " in the first segment
    if " - " in first_segment:
        parts = [x.strip() for x in first_segment.split(" - ", 1)]
        p0 = TITLE_CLEANUP_REGEX.sub("", parts[0]).strip()
        p1 = TITLE_CLEANUP_REGEX.sub("", parts[1]).strip()

        p0_lower = p0.lower()
        p1_lower = p1.lower()
        chan_lower = clean_chan.lower()
        q_lower = query.lower().strip() if query else ""

        # Case A: Channel matches p0 -> p0 is Artist, p1 is Title
        if chan_lower and len(chan_lower) > 2 and (chan_lower in p0_lower or p0_lower in chan_lower):
            artist = p0
            title = p1
        # Case B: Channel matches p1 -> p1 is Artist, p0 is Title
        elif chan_lower and len(chan_lower) > 2 and (chan_lower in p1_lower or p1_lower in chan_lower):
            artist = p1
            title = p0
        # Case C: Query specifically matches p0 (e.g. query "kesariya", p0 is "Kesariya", p1 is "Brahmāstra")
        elif q_lower and q_lower in p0_lower and q_lower not in p1_lower:
            title = p0
            found_artist = None
            for seg in other_segments:
                seg_clean = TITLE_CLEANUP_REGEX.sub("", seg).strip()
                if any(w in seg.lower() for w in ["singh", "sharma", "pritam", "sheeran", "kapoor", "feat", "ft.", "ft "]):
                    found_artist = seg_clean
                    break
            if not found_artist and other_segments:
                found_artist = TITLE_CLEANUP_REGEX.sub("", other_segments[-1]).strip()
            artist = found_artist or (clean_chan if not is_label_channel else p1)
        # Case D: Query specifically matches p1 (e.g. query "starboy", p0 is "The Weeknd", p1 is "Starboy")
        elif q_lower and q_lower in p1_lower and q_lower not in p0_lower:
            title = p1
            artist = p0
        # Case E: p1 indicates a version or subtitle (e.g., "Kesariya - Film Version", "Numb - Live in Texas")
        elif any(sub in p1_lower for sub in ["film version", "remix", "acoustic", "live", "slowed", "reverb", "version", "mix", "cover"]):
            title = f"{p0} ({p1})" if any(x in p1_lower for x in ["version", "mix", "remix"]) else p0
            if other_segments:
                for seg in other_segments:
                    seg_clean = TITLE_CLEANUP_REGEX.sub("", seg).strip()
                    if not any(k in seg.lower() for k in ["4k", "8k", "video", "official", "full song"]):
                        artist = seg_clean
                        break
            if is_label_channel and not other_segments:
                artist = clean_chan
        else:
            # Default convention: Artist - Title
            artist = p0
            title = p1
    else:
        # No " - " in first segment: e.g. "Believer" or "Kesariya | Brahmāstra | Arijit Singh"
        title = first_segment
        if other_segments:
            for seg in other_segments:
                seg_clean = TITLE_CLEANUP_REGEX.sub("", seg).strip()
                if not any(k in seg.lower() for k in ["4k", "8k", "video", "official", "lyrics", "full song", "remastered"]):
                    artist = seg_clean
                    break

    # Clean double spaces, quotes, and punctuation
    title = re.sub(r"\s{2,}", " ", title).strip(" -|:,\"'")
    artist = re.sub(r"\s{2,}", " ", artist).strip(" -|:,\"'")
    artist = CHANNEL_CLEANUP_REGEX.sub("", artist).strip()

    # Deduplicate repeated featuring credits (e.g. "ft. Daft Punk ft. Daft Punk")
    title = re.sub(r"(?i)\b(ft\.?|feat\.?)\s+([A-Za-z0-9\s&,]+?)\s+\1\s+\2\b", r"\1 \2", title).strip()

    # Generic Channel / Release Topic Resolution:
    # If the detected artist is a generic YouTube placeholder channel like "Release" or "Release - Topic":
    clean_art_lower = artist.lower().strip()
    if clean_art_lower in GENERIC_CHANNELS or not clean_art_lower:
        # 1. Parse standard YouTube Music automated distributor description:
        # "Provided to YouTube by <Distributor>\n\n<Title> · <Artist 1> · <Artist 2> ..."
        if description:
            desc_match = re.search(r"Provided to YouTube by[^\n]*\n+([^\n]+)", description)
            if desc_match:
                desc_line = desc_match.group(1).strip()
                parts = [p.strip() for p in desc_line.split("·") if p.strip()]
                if len(parts) >= 2:
                    title = parts[0]
                    artist = ", ".join(parts[1:])
            else:
                m_art = re.search(r"(?i)(?:Primary Artist|Singer|Written & Performed by|Performed by|Vocals by)\s*:\s*([^\n\r]+)", description)
                if m_art:
                    cand_art = re.sub(r"@\w+", "", m_art.group(1)).strip(" -|,")
                    if cand_art:
                        artist = cand_art

        # 2. If artist is still generic, extract non-title keywords from user query
        clean_art_lower = artist.lower().strip()
        if (clean_art_lower in GENERIC_CHANNELS or not clean_art_lower) and query:
            title_words = set(re.findall(r'\w+', title.lower()))
            query_words = [w for w in re.findall(r'\w+', query) if w.lower() not in title_words]
            if query_words:
                artist = " ".join(query_words).title()

        # 3. Final safety: never allow 'Release' or 'Release - Topic' to masquerade as an artist name
        if artist.lower().strip() in GENERIC_CHANNELS:
            artist = "Unknown Artist"

    return (title or raw_title, artist or "Unknown Artist")

def clean_primary_artist(artist_name: Optional[str]) -> str:
    """
    Extracts and normalizes the primary lead artist name for similarity & diversity logic.
    Strips out collaborators, featured artists, brackets, and noisy channel labels.
    """
    if not artist_name:
        return ""
    if artist_name.lower().strip() in GENERIC_CHANNELS:
        return ""
    cleaned = CHANNEL_CLEANUP_REGEX.sub("", artist_name).strip()
    primary = re.split(r'[,&/]|(?:\s+[-–—]\s+)|\b(?:feat\.?|ft\.?|with|x|vs\.?)\b', cleaned, flags=re.IGNORECASE)[0]
    primary = re.sub(r'[\(\[\{].*?[\)\]\}]', '', primary)
    primary = re.sub(r'^[^\w]+|[^\w]+$', '', primary)
    res = primary.strip().lower()
    return "" if res in GENERIC_CHANNELS else res

def has_valid_netscape_cookies(path_or_content: Optional[Union[Path, str]]) -> bool:
    """Ensures a cookie file or string has actual tab-separated cookie entries, not just comments."""
    if not path_or_content:
        return False
    try:
        if isinstance(path_or_content, Path):
            if not path_or_content.exists() or path_or_content.stat().st_size < 10:
                return False
            with open(path_or_content, "r", encoding="utf-8", errors="ignore") as f:
                lines = f.readlines()
        else:
            lines = path_or_content.splitlines()
        for line in lines:
            stripped = line.strip()
            if stripped and not stripped.startswith("#"):
                parts = stripped.split("\t")
                if len(parts) >= 7:
                    return True
    except Exception:
        pass
    return False

def get_cookie_health_status() -> Dict[str, Any]:
    """Automated probe inspecting YouTube session cookies, pool rotation, and expiry horizons."""
    return cookie_pool_manager.get_health_metrics()

def resolve_stream_fallback(video_id: str, quality: str = "high") -> Optional[Dict[str, Any]]:
    """Secondary audio resolver querying high-availability Piped API and Invidious public instances."""
    piped_instances = [
        "https://pipedapi.kavin.rocks",
        "https://api.piped.privacy.com.de",
        "https://piped-api.lunar.icu"
    ]
    for instance in piped_instances:
        try:
            resp = HTTP_SESSION.get(f"{instance}/streams/{video_id}", timeout=(3.0, 5.0))
            if resp.status_code == 200:
                data = resp.json()
                audio_streams = data.get("audioStreams", [])
                if audio_streams:
                    if quality == "low":
                        audio_streams.sort(key=lambda s: s.get("bitrate", 0))
                    else:
                        audio_streams.sort(key=lambda s: s.get("bitrate", 0), reverse=True)
                    best = audio_streams[0]
                    raw_title = data.get("title", "Unknown Track")
                    raw_uploader = data.get("uploader", "Unknown Artist")
                    cleaned_title, cleaned_artist = clean_track_title(raw_title, raw_uploader)
                    logger.info(f"Resolved secondary fallback audio via Piped for video {video_id}")
                    return {
                        "stream_url": best["url"],
                        "title": cleaned_title,
                        "artist": cleaned_artist,
                        "duration": data.get("duration"),
                        "acodec": best.get("codec", "opus"),
                        "abr": (best.get("bitrate", 128000) // 1000) if best.get("bitrate") else 128,
                        "ext": best.get("format", "webm"),
                        "source": "piped_fallback"
                    }
        except Exception as pe:
            logger.debug(f"Piped fallback via {instance} failed: {pe}")
            continue

    # Second fallback: Invidious API
    invidious_instances = [
        "https://inv.nadeko.net",
        "https://invidious.nerdvpn.de"
    ]
    for instance in invidious_instances:
        try:
            resp = HTTP_SESSION.get(f"{instance}/api/v1/videos/{video_id}", timeout=(3.0, 5.0))
            if resp.status_code == 200:
                data = resp.json()
                adaptive = data.get("adaptiveFormats", [])
                audio_formats = [f for f in adaptive if "audio" in f.get("type", "").lower()]
                if audio_formats:
                    audio_formats.sort(key=lambda f: int(f.get("bitrate", 0)), reverse=(quality != "low"))
                    best = audio_formats[0]
                    cleaned_title, cleaned_artist = clean_track_title(data.get("title", ""), data.get("author", ""))
                    logger.info(f"Resolved secondary fallback audio via Invidious for video {video_id}")
                    return {
                        "stream_url": best["url"],
                        "title": cleaned_title,
                        "artist": cleaned_artist,
                        "duration": data.get("lengthSeconds"),
                        "acodec": best.get("audioEncoding", "opus"),
                        "abr": 128,
                        "ext": "webm",
                        "source": "invidious_fallback"
                    }
        except Exception:
            continue

    return None

def resolve_stream_url(video_id: str, quality: str = "high", force_refresh: bool = False) -> Dict[str, Any]:
    """Resolves direct audio stream URL with clean zero-cookie extraction, quality selection & secondary fallbacks."""
    cache_key = f"{video_id}_{quality}"
    if not force_refresh:
        cached = STREAM_CACHE.get(cache_key)
        if cached:
            return cached

    vlock = get_video_lock(video_id)
    acquired = vlock.acquire(timeout=15.0)
    if not acquired:
        raise TimeoutError(f"Extraction lock timeout for video {video_id}")

    try:
        if not force_refresh:
            cached = STREAM_CACHE.get(cache_key)
            if cached:
                return cached

        with EXTRACTION_SEMAPHORE:
            url = f"https://www.youtube.com/watch?v={video_id}"

            # Fast-stream audio format prioritizing instantaneous WebM Opus decoding
            if quality == "low":
                audio_fmt = "bestaudio[ext=webm][abr<=80]/250/249/bestaudio[ext=webm]/bestaudio[abr<=80]/bestaudio"
            elif quality == "high":
                audio_fmt = "bestaudio[ext=webm][abr>=128]/251/bestaudio[ext=webm]/bestaudio[ext=m4a]/140/bestaudio/best"
            else:
                audio_fmt = "bestaudio[ext=webm]/251/250/249/bestaudio[ext=m4a]/140/bestaudio/best"

            # Support cookiefile managed dynamically by CookiePoolManager
            cookie_path = cookie_pool_manager.get_active_cookie_file()

            proxy_url = os.getenv("YOUTUBE_PROXY") or os.getenv("HTTP_PROXY")
            info = None
            last_err = None

            # Attempt 1: Modern mobile/visionos clients (visionos, android) WITHOUT cookies, skipping heavy DASH/HLS manifests
            try:
                opts_tier1 = {
                    'format': audio_fmt,
                    'quiet': True,
                    'noplaylist': True,
                    'no_warnings': True,
                    'skip_download': True,
                    'youtube_include_dash_manifest': False,
                    'youtube_include_hls_manifest': False,
                    'extractor_args': {
                        'youtube': {
                            'player_client': ['android', 'ios', 'web_safari'],
                            'skip': ['dash', 'hls', 'translated_subs', 'comments']
                        }
                    }
                }
                if proxy_url:
                    opts_tier1['proxy'] = proxy_url
                with yt_dlp.YoutubeDL(opts_tier1) as ydl:
                    info = ydl.extract_info(url, download=False)
            except Exception as e1:
                last_err = e1
                logger.warning(f"Tier 1 (android/ios) extraction failed for {video_id}: {e1}")

            # Attempt 2: If Tier 1 failed and cookies are available, try cookie-supporting clients
            if not info and cookie_path and cookie_path.exists():
                try:
                    opts_tier2 = {
                        'format': audio_fmt,
                        'quiet': True,
                        'noplaylist': True,
                        'no_warnings': True,
                        'skip_download': True,
                        'youtube_include_dash_manifest': False,
                        'youtube_include_hls_manifest': False,
                        'cookiefile': str(cookie_path),
                        'extractor_args': {
                            'youtube': {
                                'player_client': ['web_safari', 'tv', 'web'],
                                'skip': ['dash', 'hls', 'translated_subs', 'comments']
                            }
                        }
                    }
                    if proxy_url:
                        opts_tier2['proxy'] = proxy_url
                    with yt_dlp.YoutubeDL(opts_tier2) as ydl:
                        info = ydl.extract_info(url, download=False)
                except Exception as e2:
                    last_err = e2
                    logger.warning(f"Tier 2 (authenticated) extraction failed for {video_id}: {e2}")

            # Attempt 3: General fallback without client restrictions
            if not info:
                try:
                    opts_tier3 = {
                        'format': audio_fmt,
                        'quiet': True,
                        'noplaylist': True,
                        'no_warnings': True,
                        'skip_download': True,
                        'youtube_include_dash_manifest': False,
                        'youtube_include_hls_manifest': False,
                    }
                    if cookie_path and cookie_path.exists():
                        opts_tier3['cookiefile'] = str(cookie_path)
                    if proxy_url:
                        opts_tier3['proxy'] = proxy_url
                    with yt_dlp.YoutubeDL(opts_tier3) as ydl:
                        info = ydl.extract_info(url, download=False)
                except Exception as e3:
                    last_err = e3
                    logger.warning(f"Tier 3 extraction failed for {video_id}: {e3}")

            # Attempt 4: High-Availability Secondary Resolvers (Piped / Invidious)
            if not info:
                logger.warning(f"All yt-dlp tiers failed for {video_id}. Attempting secondary audio resolvers...")
                info = resolve_stream_fallback(video_id, quality=quality)
                if info:
                    STREAM_CACHE.set(cache_key, info)
                    return info

            if not info:
                if "429" in str(last_err) or "bot" in str(last_err).lower():
                    cookie_pool_manager.report_error(429)
                raise RuntimeError(f"All extraction tiers and secondary resolvers failed: {last_err}")

            cookie_pool_manager.report_success()

            stream_url = info.get("url") if info else None
            if not stream_url:
                raise ValueError(f"Could not extract stream URL for video {video_id}")

            raw_title = info.get("title", "Unknown Track")
            raw_artist = info.get("artist") or info.get("creator") or info.get("uploader") or info.get("channel") or "Unknown Artist"
            raw_desc = info.get("description", "") or ""
            cleaned_title, cleaned_artist = clean_track_title(raw_title, raw_artist, description=raw_desc)

            result = {
                "stream_url": stream_url,
                "title": cleaned_title,
                "artist": cleaned_artist,
                "duration": info.get("duration"),
                "acodec": info.get("acodec", "aac"),
                "abr": info.get("abr", 128),
                "ext": info.get("ext", "m4a")
            }
            STREAM_CACHE.set(cache_key, result)
            return result
    finally:
        vlock.release()

def score_search_candidate(cand: Dict[str, Any], query: str) -> float:
    """
    Learning to Rank (LTR) candidate scorer inspired by Spotify's multi-stage ranker.
    Evaluates textual relevance, exact/prefix entity alignment, duration plausibility,
    and metadata quality signals.
    """
    q_norm = query.strip().lower()
    if not q_norm:
        return 0.0

    title_norm = (cand.get("title") or "").strip().lower()
    artist_norm = (cand.get("artist") or "").strip().lower()
    score = 0.0

    # 1. Exact & Prefix Matches (Highest priority)
    if q_norm == title_norm:
        score += 200.0
    elif title_norm.startswith(q_norm):
        score += 110.0
    elif q_norm in title_norm:
        score += 55.0

    if q_norm == artist_norm:
        score += 180.0
    elif artist_norm.startswith(q_norm):
        score += 95.0
    elif q_norm in artist_norm:
        score += 45.0

    # 2. Sub-word & token coverage (BM25 lexical approximation)
    q_tokens = set(re.findall(r'\w+', q_norm))
    cand_tokens = set(re.findall(r'\w+', f"{title_norm} {artist_norm}"))
    if q_tokens:
        overlap = len(q_tokens & cand_tokens) / len(q_tokens)
        score += overlap * 70.0

    # 3. Audio Duration Plausibility (Standard song length vs teasers/compilations)
    duration = cand.get("duration")
    if duration:
        if 90 <= duration <= 360:
            score += 30.0  # Prime radio/single length
        elif 60 <= duration <= 500:
            score += 15.0
        elif duration < 40:
            score -= 60.0  # Teaser or clip
        elif duration > 900 and "mix" not in q_norm and "loop" not in q_norm:
            score -= 40.0  # 15+ min compilation or live stream unless searched

    # 4. Album context boost
    album_norm = (cand.get("album") or "").strip().lower()
    if album_norm and album_norm != "single":
        if q_norm in album_norm:
            score += 25.0

    return score

def _raw_fetch_youtube_candidates(query: str, limit: int = 25) -> List[Dict[str, Any]]:
    with EXTRACTION_SEMAPHORE:
        ydl_opts = {
            'quiet': True,
            'extract_flat': True,
            'no_warnings': True,
            'noplaylist': True
        }

        tracks = []
        fetch_count = min(limit + 8, 30)
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            res = ydl.extract_info(f"ytsearch{fetch_count}:{query}", download=False)
            entries = res.get("entries", [])
            for entry in entries:
                vid_id = entry.get("id")
                if not vid_id:
                    continue

                duration = entry.get("duration")
                if duration and duration < 35 and "teaser" not in query.lower() and "short" not in query.lower():
                    continue

                thumbnails = entry.get("thumbnails") or []
                thumb = thumbnails[-1]["url"] if thumbnails else f"https://i.ytimg.com/vi/{vid_id}/hqdefault.jpg"
                if "hq720.jpg" in thumb:
                    thumb = thumb.replace("hq720.jpg", "hqdefault.jpg")

                raw_title = entry.get("title", "Unknown Track")
                raw_artist = entry.get("artist") or entry.get("creator") or entry.get("channel") or entry.get("uploader") or "Unknown Artist"
                raw_desc = entry.get("description", "") or ""
                cleaned_title, cleaned_artist = clean_track_title(raw_title, raw_artist, query=query, description=raw_desc)
                media_info = classify_media_type(raw_title, raw_artist, raw_desc)

                album = entry.get("album")
                if not album:
                    album_match = re.search(r'''(?i)\b(?:from|soundtrack|film)\s+['"]?([^'"|()]+)['"]?''', raw_title)
                    album = album_match.group(1).strip() if album_match else "Single"

                tracks.append({
                    "id": vid_id,
                    "title": cleaned_title,
                    "artist": cleaned_artist,
                    "album": album or "Single",
                    "duration": duration,
                    "duration_formatted": format_duration(duration),
                    "thumbnail": thumb,
                    "media_type": media_info["media_type"],
                    "badge": media_info["badge"],
                    "is_video": media_info["is_video"],
                    "is_official_audio": media_info["is_official_audio"],
                    "is_live": media_info["is_live"]
                })

        return tracks


SEARCH_INFLIGHT_WAIT_SECONDS = 25.0
_SEARCH_INFLIGHT: Dict[Any, "_SearchFlight"] = {}
_SEARCH_INFLIGHT_LOCK = threading.Lock()


class _SearchFlight:
    """Coordinates concurrent identical searches so only one calls the engine."""

    def __init__(self):
        self.event = threading.Event()
        self.result: Any = None
        self.error: Optional[BaseException] = None


def _is_cacheable_search_result(result: Any, structured: bool) -> bool:
    """Only non-empty results with the expected shape may be cached or reused."""
    if structured:
        return (
            isinstance(result, dict)
            and isinstance(result.get("tracks"), list)
            and len(result["tracks"]) > 0
        )
    return isinstance(result, list) and len(result) > 0


def _search_kv_key(cache_key: Tuple[Any, ...]) -> str:
    payload = json.dumps(list(cache_key), separators=(",", ":"), ensure_ascii=True).encode("utf-8")
    return "songbuddy:search:v1:" + hashlib.sha256(payload).hexdigest()


def search_tracks(query: str, limit: int = 15, structured: bool = False, user_id: Optional[str] = None) -> Any:
    """Searches YouTube and multi-channel indexes using Spotify-modeled candidate ranking.

    Non-empty results are cached in the in-process LRU and (when configured) Vercel KV.
    Empty or failed results are never cached, and concurrent identical searches
    share a single in-flight engine call.
    """
    q_clean = query.strip()
    if not q_clean:
        return {"top_result": None, "tracks": [], "artists": [], "albums": [], "query": ""} if structured else []

    q_key = " ".join(q_clean.lower().split())
    cache_key = (q_key, limit, structured, user_id or "")
    kv_key = _search_kv_key(cache_key)
    ttl = SEARCH_CACHE_TTL_SECONDS

    cached = SEARCH_CACHE.get(cache_key)
    if _is_cacheable_search_result(cached, structured):
        return cached

    try:
        kv_cached = kv_get_json(kv_key)
    except Exception as e:
        logger.debug(f"Search cache KV read failed: {e}")
        kv_cached = None
    if _is_cacheable_search_result(kv_cached, structured):
        SEARCH_CACHE.set(cache_key, kv_cached, ttl=ttl)
        return kv_cached

    with _SEARCH_INFLIGHT_LOCK:
        existing = _SEARCH_INFLIGHT.get(cache_key)
        if existing is None:
            flight = _SearchFlight()
            _SEARCH_INFLIGHT[cache_key] = flight
            is_leader = True
        else:
            flight = existing
            is_leader = False

    if not is_leader:
        flight.event.wait(SEARCH_INFLIGHT_WAIT_SECONDS)
        if flight.error is not None:
            raise flight.error
        if flight.event.is_set():
            return flight.result
        # Leader took too long; fall back to a direct lookup without cache writes.
        return search_engine.search(
            q_clean,
            user_id=user_id,
            limit=limit,
            structured=structured,
            external_fetcher=_raw_fetch_youtube_candidates
        )

    try:
        # Re-check both cache tiers now that this request owns the in-flight slot.
        cached = SEARCH_CACHE.get(cache_key)
        if _is_cacheable_search_result(cached, structured):
            flight.result = cached
            return cached

        try:
            kv_cached = kv_get_json(kv_key)
        except Exception as e:
            logger.debug(f"Search cache KV read failed: {e}")
            kv_cached = None
        if _is_cacheable_search_result(kv_cached, structured):
            SEARCH_CACHE.set(cache_key, kv_cached, ttl=ttl)
            flight.result = kv_cached
            return kv_cached

        result = search_engine.search(
            q_clean,
            user_id=user_id,
            limit=limit,
            structured=structured,
            external_fetcher=_raw_fetch_youtube_candidates
        )
        flight.result = result
        if _is_cacheable_search_result(result, structured):
            SEARCH_CACHE.set(cache_key, result, ttl=ttl)
            try:
                kv_set_json(kv_key, result, ttl)
            except Exception as e:
                logger.debug(f"Search cache KV write failed: {e}")
        return result
    except BaseException as exc:
        flight.error = exc
        raise
    finally:
        flight.event.set()
        with _SEARCH_INFLIGHT_LOCK:
            if _SEARCH_INFLIGHT.get(cache_key) is flight:
                del _SEARCH_INFLIGHT[cache_key]

# Regional & Linguistic Context Detection
HINDI_SCRIPT_RE = re.compile(r'[\u0900-\u097F\u0A00-\u0A7F\u0980-\u09FF\u0B80-\u0BFF\u0C00-\u0C7F\u0600-\u06FF]')
HINDI_KEYWORDS = {
    'hindi', 'bollywood', 'punjabi', 'bhangra', 'sufi', 'ghazal', 'qawwali', 'lofi hindi',
    'dil', 'pyar', 'pyaar', 'ishq', 'mohabbat', 'tere', 'teri', 'mera', 'meri', 'tum', 'hum',
    'sanam', 'zindagi', 'saath', 'deewana', 'aankhon', 'raat', 'chaand', 'saiyaara', 'bairan',
    'aarzu', 'sahiba', 'taare', 'pal', 'zulfein', 'dhol', 'nach', 'channa', 'kesariya', 'shayad',
    'khairiyat', 'humsafar', 'dhadak', 'raataan', 'lambiyan', 'chaleya', 'baarishein', 'tu hai',
    'kahan', 'pehli', 'nazar', 'kabhi', 'dosti', 'yaari', 'ranjha', 'heer', 'mann', 'duniya',
    'naina', 'ankhiyaan', 'sajna', 'dholna', 'mahiya', 'jatt', 'pind', 'kudi', 'gaana', 'geet',
    'aashiqui', 'bewafa', 'sadqa', 'dua', 'humnava', 'rabba', 'ishqbaazi', 'tujhe', 'mujhe',
    'apna', 'bana', 'le', 'kahani', 'baarish', 'tera', 'chahunga', 'muskurane', 'sukoon',
    'musafir', 'leja', 're', 'lut', 'gaye', 'qismat', 'kalank', 'ghungroo', 'bekhayali', 'pehla',
    'gerua', 'bulleya', 'zaalima', 'hawayein', 'matargashti', 'kasoor', 'choo', 'lo', 'aaftab',
    'heeriye', 'satranga', 'soulmate', 'pasoori', 'husn', 'faasle', 'kho', 'gaye', 'safarnama',
    'alvida', 'jeena', 'jeene', 'laga', 'tera fitoor', 'nainowale', 'subhanallah', 'kabira'
}
INDIAN_ARTISTS = {
    'arijit singh', 'atif aslam', 'shreya ghoshal', 'neha kakkar', 'jubin nautiyal',
    'sonu nigam', 'sunidhi chauhan', 'mohit chauhan', 'kishore kumar', 'lata mangeshkar',
    'mukesh', 'mohammed rafi', 'pritam', 'ar rahman', 'a.r. rahman', 'badshah',
    'diljit dosanjh', 'ap dhillon', 'karan aujla', 'honey singh', 'yo yo honey singh',
    'darshan raval', 'anuv jain', 'prateek kuhad', 'sachin-jigar', 'vishal mishra',
    'armaan malik', 'b praak', 'jaani', 'sidhu moosewala', 'guru randhawa', 'hardy sandhu',
    'shubh', 'talwiinder', 'king', 'mc stan', 'divine', 'raftaar', 'kumar sanu',
    'udit narayan', 'alka yagnik', 'kavita krishnamurthy', 'jagjit singh', 'nusrat fateh ali khan',
    'rahat fateh ali khan', 'lucky ali', 'kk', 'shaan', 'himesh reshammiya', 'mika singh',
    'sachet tandon', 'stebin ben', 'jasleen royal', 'aditya rikhari', 'madhurxo', 'kushagra',
    'aur', 'sickved', 'banjaare', 't-series', 'zee music', 'sony music india', 'yrf', 'tips',
    'saregama', 'speed records', 'white hill music', 'anirudh ravichander', 'devi sri prasad',
    'vishal-shekhar', 'amit trivedi', 'mithoon', 'meet bros', 'tony kakkar', 'pawandeep rajan',
    'arunita kanjilal', 'shankar mahadevan', 'hariharan', 'pankaj udhas', 'bhupen hazarika'
}
BLATANT_WESTERN_ARTISTS = {
    'the weeknd', 'taylor swift', 'drake', 'justin bieber', 'dua lipa', 'ed sheeran',
    'billie eilish', 'ariana grande', 'bruno mars', 'rihanna', 'beyonce', 'post malone',
    'kendrick lamar', 'eminem', 'kanye west', 'travis scott', 'coldplay', 'imagine dragons',
    'maroon 5', 'shawn mendes', 'harry styles', 'olivia rodrigo', 'adele', 'sam smith',
    'katy perry', 'lady gaga', 'selena gomez', 'charlie puth', 'zayn', 'camila cabello',
    'sabrina carpenter', 'chappell roan', 'charli xcx', 'queen', 'the beatles', 'michael jackson',
    'sza', 'doja cat', 'miley cyrus', 'jack harlow', 'future', 'metro boomin', 'gunna', 'lil baby',
    'lil nas x', '21 savage', 'cardi b', 'nicki minaj', 'marshmello', 'alan walker', 'david guetta',
    'calvin harris', 'avicii', 'dj snake', 'tiesto', 'kygo', 'martin garrix', 'halsey', 'benson boone'
}

def is_indian_hindi_track(title: str, artist: str) -> bool:
    """Detects whether a track is Hindi / Bollywood / Punjabi / Indian regional."""
    text = f"{title or ''} {artist or ''}".lower()
    if HINDI_SCRIPT_RE.search(text):
        return True
    clean_art = (artist or "").lower().strip()
    for ia in INDIAN_ARTISTS:
        if ia in clean_art or ia in text:
            return True
    words = set(re.findall(r'[a-zA-Z]+', text))
    if any(k in words for k in HINDI_KEYWORDS):
        return True
    return False

def is_blatant_western_track(title: str, artist: str) -> bool:
    """Detects whether a track is clearly Western / English mainstream pop."""
    clean_art = (artist or "").lower().strip()
    clean_title = (title or "").lower().strip()
    clean_text = f"{clean_title} {clean_art}"
    for wa in BLATANT_WESTERN_ARTISTS:
        if wa in clean_art or wa in clean_text:
            return True
    return False

def fetch_automix_radio(
    video_id: str,
    seed_artist: Optional[str] = None,
    seed_title: Optional[str] = None,
    exclude_ids: Optional[List[str]] = None
) -> List[Dict[str, Any]]:
    """Fetches YouTube Music Automix queue with artist diversity, language coherence & related recommendations."""
    exclude_set = set(exclude_ids or [])
    if not seed_title and not seed_artist:
        for entry in SEARCH_CACHE._cache.values():
            val = entry.get("value")
            if isinstance(val, list):
                for item in val:
                    if isinstance(item, dict) and item.get("id") == video_id:
                        seed_title = item.get("title")
                        seed_artist = item.get("artist")
                        break
            if seed_title:
                break
    norm_seed_artist = clean_primary_artist(seed_artist)
    is_indian = is_indian_hindi_track(seed_title or "", seed_artist or "")
    cache_key = f"{video_id}:{norm_seed_artist}:{'in' if is_indian else 'en'}" if norm_seed_artist else f"{video_id}:{'in' if is_indian else 'en'}"
    cached = RADIO_CACHE.get(cache_key)
    if cached:
        return [t for t in cached if t.get("id") and t.get("id") not in exclude_set and t.get("id") != video_id]

    url = "https://music.youtube.com/youtubei/v1/next"
    payload = {
        "context": {
            "client": {
                "clientName": "WEB_REMIX",
                "clientVersion": "1.20241101.01.00",
                "hl": "hi" if is_indian else "en",
                "gl": "IN" if is_indian else "US"
            }
        },
        "playlistId": f"RDAMVM{video_id}",
        "videoId": video_id,
        "enablePersistentPlaylistPanel": True
    }
    headers = {
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT
    }

    raw_tracks = []
    try:
        resp = requests.post(url, json=payload, headers=headers, timeout=(5.0, 10.0))
        if resp.status_code == 200:
            data = resp.json()
            tabs = data.get("contents", {}).get("singleColumnMusicWatchNextResultsRenderer", {})\
                       .get("tabbedRenderer", {}).get("watchNextTabbedResultsRenderer", {}).get("tabs", [])
            
            if not tabs:
                logger.warning(f"InnerTube response missing expected tabs for {video_id}.")
            else:
                panel = tabs[0].get("tabRenderer", {}).get("content", {})\
                               .get("musicQueueRenderer", {}).get("content", {})\
                               .get("playlistPanelRenderer", {})
                items = panel.get("contents", [])
                for it in items:
                    v = it.get("playlistPanelVideoRenderer")
                    if not v:
                        continue
                    item_id = v.get("videoId")
                    if not item_id:
                        continue

                    title_runs = v.get("title", {}).get("runs", [])
                    raw_title = title_runs[0].get("text", "Unknown Track") if title_runs else "Unknown Track"
                    
                    short_byline = v.get("shortBylineText", {}).get("runs", [])
                    raw_artist = short_byline[0].get("text", "Unknown Artist") if short_byline else "Unknown Artist"
                    cleaned_title, cleaned_artist = clean_track_title(raw_title, raw_artist)

                    # When seed is Indian / Hindi, reject blatant Western English pop tracks
                    if is_indian and is_blatant_western_track(cleaned_title, cleaned_artist):
                        continue

                    dur_text = v.get("lengthText", {}).get("runs", [{}])[0].get("text", "")
                    sec = 0
                    if ":" in dur_text:
                        parts = dur_text.split(":")
                        if len(parts) == 2:
                            sec = int(parts[0]) * 60 + int(parts[1])
                        elif len(parts) == 3:
                            sec = int(parts[0]) * 3600 + int(parts[1]) * 60 + int(parts[2])

                    thumbs = v.get("thumbnail", {}).get("thumbnails", [])
                    thumb_url = thumbs[-1].get("url") if thumbs else f"https://i.ytimg.com/vi/{item_id}/hqdefault.jpg"

                    raw_tracks.append({
                        "id": item_id,
                        "title": cleaned_title,
                        "artist": cleaned_artist,
                        "duration": sec,
                        "duration_formatted": dur_text or format_duration(sec),
                        "thumbnail": thumb_url
                    })

    except Exception as e:
        logger.error(f"Error fetching YouTube Music Automix for {video_id}: {e}")

    # Exclude seed video itself and recently played tracks from recommendations so autoplay won't immediately repeat
    seen_ids = {video_id}.union(exclude_set)
    deduped_raw = []
    for t in raw_tracks:
        tid = t.get("id")
        if tid and tid not in seen_ids:
            seen_ids.add(tid)
            deduped_raw.append(t)

    # Separate into related artists vs. same artist
    same_artist_tracks: List[Dict[str, Any]] = []
    related_artist_tracks: List[Dict[str, Any]] = []

    for t in deduped_raw:
        art = clean_primary_artist(t.get("artist", ""))
        if norm_seed_artist and art == norm_seed_artist:
            same_artist_tracks.append(t)
        else:
            related_artist_tracks.append(t)

    # Intelligent related discovery fallback:
    # If related artists count is low, query for musically and linguistically similar tracks!
    if len(related_artist_tracks) < 10:
        logger.info(f"Automix yielded only {len(related_artist_tracks)} related tracks. Fetching linguistically matched discovery mix.")
        if is_indian:
            if seed_artist and seed_artist.strip():
                query = f"{seed_artist} similar hindi bollywood songs radio mix"
            elif seed_title and seed_title.strip():
                query = f"{seed_title} hindi songs similar mix"
            else:
                query = "Top Trending Hindi Bollywood Hits"
        else:
            query = f"{seed_artist} radio mix similar songs" if seed_artist else "Best Trending Music Hits"

        try:
            fallback_tracks = search_tracks(query, limit=20)
            if is_indian:
                fallback_tracks = [ft for ft in fallback_tracks if not is_blatant_western_track(ft.get("title", ""), ft.get("artist", ""))]
            for ft in fallback_tracks:
                fid = ft.get("id")
                if fid and fid not in seen_ids:
                    seen_ids.add(fid)
                    f_art = clean_primary_artist(ft.get("artist", ""))
                    if norm_seed_artist and f_art == norm_seed_artist:
                        same_artist_tracks.append(ft)
                    else:
                        related_artist_tracks.append(ft)
        except Exception as fb_err:
            logger.warning(f"Discovery search fallback failed: {fb_err}")

    # Diversity Interleaving & Capping:
    # 1. Enforce max 2 tracks per related artist in primary queue
    artist_counts: Dict[str, int] = {}
    capped_related: List[Dict[str, Any]] = []
    overflow_related: List[Dict[str, Any]] = []
    for t in related_artist_tracks:
        art = clean_primary_artist(t.get("artist", "")) or "unknown"
        cnt = artist_counts.get(art, 0)
        if cnt < 2:
            artist_counts[art] = cnt + 1
            capped_related.append(t)
        else:
            overflow_related.append(t)

    # 2. Interleave so no two adjacent songs are by the same artist
    interleaved: List[Dict[str, Any]] = []
    pool = list(capped_related)
    while pool:
        last_art = clean_primary_artist(interleaved[-1].get("artist", "")) if interleaved else None
        found_idx = -1
        for idx, cand in enumerate(pool):
            cand_art = clean_primary_artist(cand.get("artist", ""))
            if last_art is None or cand_art != last_art:
                found_idx = idx
                break
        if found_idx != -1:
            interleaved.append(pool.pop(found_idx))
        else:
            interleaved.append(pool.pop(0))

    # 3. Insert AT MOST ONE track by the seed singer at index 3 (or index 2)
    # The immediate top recommendations (indexes 0, 1, 2) are guaranteed to be DIFFERENT related artists!
    final_tracks: List[Dict[str, Any]] = list(interleaved)
    if same_artist_tracks:
        one_same = same_artist_tracks[0]
        insert_pos = min(3, len(final_tracks))
        final_tracks.insert(insert_pos, one_same)

    # 4. Append remaining overflow or later same-artist tracks at the tail (after index 20)
    for extra in (overflow_related + same_artist_tracks[1:]):
        if len(final_tracks) >= 50:
            break
        final_tracks.append(extra)

    RADIO_CACHE.set(cache_key, final_tracks)
    return final_tracks

LOCAL_LYRICS_DB: Dict[Tuple[str, str], Dict[str, Any]] = {
    ("la la la", "sicklot"): {
        "syncedLyrics": """[00:14.00] Milay mujhse woh akhiyaan churaake
[00:17.50] Kaise karegi phir akhiyon se baatein
[00:20.50] Chayn legayi mera ratiyaan jagaake
[00:24.00] Baatein meri jaake sakhiyon ko baantein
[00:27.50] Hum tere liye duniya ruka dein
[00:30.80] Bas thode se maangun ishaare
[00:34.00] De jaa na, de jaa na, jaana na
[00:37.50] 
[00:38.00] Shawty mujhe dekhe, she go la la la
[00:41.50] Dena ab mujhko bahaana na
[00:44.80] Shawty mujhe dekhe, she go crazy-zy
[00:48.20] Ishq ki baaton mein lazy si
[00:51.50] Shawty mujhe dekhe, she go la la la
[00:55.00] Dena ab mujhko bahaana na
[00:58.30] Shawty mujhe dekhe, she go crazy-zy
[01:01.70] Par ishq ki baaton mein lazy si
[01:05.00] 
[01:05.50] Bombay se Noida, UP 16
[01:08.50] Chalti hai gaddi jaise movie ka scene
[01:11.80] Baatein kare aisi jaise ban gayi queen
[01:15.20] Dil leke mera ban gayi haseen
[01:18.50] Shawty tu aana, nazrein milaana
[01:21.80] Baaton hi baaton mein dil ko churaana
[01:25.20] Hum bhi toh baithe hain tere sahaare
[01:28.50] Aankhon se kar de tu meethe ishaare
[01:31.80] 
[01:32.00] Shawty mujhe dekhe, she go la la la
[01:35.50] Dena ab mujhko bahaana na
[01:38.80] Shawty mujhe dekhe, she go crazy-zy
[01:42.20] Ishq ki baaton mein lazy si
[01:45.50] Shawty mujhe dekhe, she go la la la
[01:49.00] Dena ab mujhko bahaana na
[01:52.30] Shawty mujhe dekhe, she go crazy-zy
[01:55.70] Par ishq ki baaton mein lazy si
[01:59.00] 
[01:59.50] Milay mujhse woh akhiyaan churaake
[02:02.80] Kaise karegi phir akhiyon se baatein
[02:06.20] Chayn legayi mera ratiyaan jagaake
[02:09.50] Baatein meri jaake sakhiyon ko baantein
[02:12.80] Hum tere liye duniya ruka dein
[02:16.20] Bas thode se maangun ishaare
[02:19.50] De jaa na, de jaa na, jaana na
[02:22.80] 
[02:23.00] Shawty mujhe dekhe, she go la la la
[02:26.50] Dena ab mujhko bahaana na
[02:29.80] Shawty mujhe dekhe, she go crazy-zy
[02:33.20] Par ishq ki baaton mein lazy si
[02:36.50] She go la la la
[02:40.00] She go crazy-zy
[02:43.50] Par ishq ki baaton mein lazy si""",
        "plainLyrics": """Milay mujhse woh akhiyaan churaake
Kaise karegi phir akhiyon se baatein
Chayn legayi mera ratiyaan jagaake
Baatein meri jaake sakhiyon ko baantein
Hum tere liye duniya ruka dein
Bas thode se maangun ishaare
De jaa na, de jaa na, jaana na

Shawty mujhe dekhe, she go la la la
Dena ab mujhko bahaana na
Shawty mujhe dekhe, she go crazy-zy
Ishq ki baaton mein lazy si
Shawty mujhe dekhe, she go la la la
Dena ab mujhko bahaana na
Shawty mujhe dekhe, she go crazy-zy
Par ishq ki baaton mein lazy si

Bombay se Noida, UP 16
Chalti hai gaddi jaise movie ka scene
Baatein kare aisi jaise ban gayi queen
Dil leke mera ban gayi haseen
Shawty tu aana, nazrein milaana
Baaton hi baaton mein dil ko churaana
Hum bhi toh baithe hain tere sahaare
Aankhon se kar de tu meethe ishaare

Shawty mujhe dekhe, she go la la la
Dena ab mujhko bahaana na
Shawty mujhe dekhe, she go crazy-zy
Ishq ki baaton mein lazy si
Shawty mujhe dekhe, she go la la la
Dena ab mujhko bahaana na
Shawty mujhe dekhe, she go crazy-zy
Par ishq ki baaton mein lazy si

Milay mujhse woh akhiyaan churaake
Kaise karegi phir akhiyon se baatein
Chayn legayi mera ratiyaan jagaake
Baatein meri jaake sakhiyon ko baantein
Hum tere liye duniya ruka dein
Bas thode se maangun ishaare
De jaa na, de jaa na, jaana na

Shawty mujhe dekhe, she go la la la
Dena ab mujhko bahaana na
Shawty mujhe dekhe, she go crazy-zy
Par ishq ki baaton mein lazy si
She go la la la
She go crazy-zy
Par ishq ki baaton mein lazy si""",
        "instrumental": False
    }
}

def is_valid_lyrics_match(candidate: Dict[str, Any], target_title: str, target_artist: str) -> bool:
    """
    Validates that an LRCLIB search result genuinely matches the requested track.
    Rejects false positives (e.g. 'In For The Kill' by La Roux when querying 'La La La').
    """
    if not candidate or not isinstance(candidate, dict):
        return False

    cand_title = (candidate.get("trackName") or candidate.get("name") or "").lower().strip()
    cand_artist = (candidate.get("artistName") or "").lower().strip()

    clean_target_title = re.sub(r'[\(\[].*?[\)\]]', '', target_title).strip().lower()
    clean_target_artist = clean_primary_artist(target_artist)

    cand_title_norm = re.sub(r'[^\w\s]', '', cand_title)
    target_title_norm = re.sub(r'[^\w\s]', '', clean_target_title)

    if not cand_title_norm or not target_title_norm:
        return False

    # 1. Title match check
    if cand_title_norm != target_title_norm:
        cand_words = set(cand_title_norm.split())
        target_words = set(target_title_norm.split())
        if not target_words or not cand_words:
            return False
        # If target title is short (1-3 words e.g. "La La La"), demand high similarity or exact match
        if len(target_words) <= 3:
            if cand_title_norm != target_title_norm and not cand_title_norm.startswith(target_title_norm):
                return False
        elif len(target_words & cand_words) / len(target_words) < 0.6:
            return False

    # 2. Artist match check (if target artist is not a generic placeholder)
    if clean_target_artist and clean_target_artist not in GENERIC_CHANNELS:
        cand_art_norm = re.sub(r'[^\w\s]', '', cand_artist)
        target_art_norm = re.sub(r'[^\w\s]', '', clean_target_artist)
        if target_art_norm in cand_art_norm or cand_art_norm in target_art_norm:
            return True
        cand_art_words = set(cand_art_norm.split())
        target_art_words = set(target_art_norm.split()) - {"the", "and", "feat", "ft", "&"}
        if target_art_words and not (target_art_words & cand_art_words):
            return False

    return True

def fetch_lyrics(track_title: str, artist_name: str, duration: Optional[float] = None) -> Dict[str, Any]:
    """Fetches synchronized lyrics from LRCLIB and local curated store with strict validation."""
    clean_t = track_title.strip()
    clean_a = artist_name.strip()

    # Normalize artist if generic (e.g. 'Release' or 'Release - Topic')
    norm_a = clean_primary_artist(clean_a)
    if norm_a in GENERIC_CHANNELS or clean_a.lower() in GENERIC_CHANNELS:
        if "sicklot" in clean_t.lower():
            clean_a = "SickLot"
            norm_a = "sicklot"
        else:
            clean_a = ""
            norm_a = ""

    cache_key = (clean_t.lower(), clean_a.lower())
    cached = LYRICS_CACHE.get(cache_key)
    if cached is not None:
        return cached

    # 1. Check local curated lyrics store (e.g. SickLot - La La La)
    norm_t = re.sub(r'[\(\[].*?[\)\]]', '', clean_t).strip().lower()
    for (db_t, db_a), val in LOCAL_LYRICS_DB.items():
        if (norm_t == db_t or norm_t.startswith(db_t)) and (not norm_a or norm_a in db_a or db_a in norm_a or norm_a in GENERIC_CHANNELS):
            LYRICS_CACHE.set(cache_key, val)
            return val

    # 2. Direct LRCLIB /api/get
    if clean_a:
        params: Dict[str, Any] = {
            "track_name": clean_t,
            "artist_name": clean_a
        }
        if duration:
            params["duration"] = round(duration)

        lrclib_get_url = "https://lrclib.net/api/get"
        try:
            resp = HTTP_SESSION.get(lrclib_get_url, params=params, timeout=(2.0, 4.0))
            if resp.status_code == 200:
                data = resp.json()
                if is_valid_lyrics_match(data, clean_t, clean_a):
                    result = {
                        "syncedLyrics": data.get("syncedLyrics"),
                        "plainLyrics": data.get("plainLyrics"),
                        "instrumental": data.get("instrumental", False)
                    }
                    LYRICS_CACHE.set(cache_key, result)
                    return result
        except Exception as e:
            logger.debug(f"Direct LRCLIB query failed: {e}")

    # 3. Fuzzy search on LRCLIB with strict candidate validation
    try:
        search_query = f"{clean_t} {clean_a}".strip()
        search_res = HTTP_SESSION.get("https://lrclib.net/api/search", params={"q": search_query}, timeout=(2.0, 3.0))
        if search_res.status_code == 200:
            hits = search_res.json()
            if isinstance(hits, list):
                for hit in hits:
                    if is_valid_lyrics_match(hit, clean_t, clean_a):
                        result = {
                            "syncedLyrics": hit.get("syncedLyrics"),
                            "plainLyrics": hit.get("plainLyrics"),
                            "instrumental": hit.get("instrumental", False)
                        }
                        LYRICS_CACHE.set(cache_key, result)
                        return result
    except Exception as e:
        logger.debug(f"Fuzzy LRCLIB query failed: {e}")

    empty_result = {"syncedLyrics": None, "plainLyrics": None, "instrumental": False}
    LYRICS_CACHE.set(cache_key, empty_result)
    return empty_result

def parse_lrc_to_cues(lrc_text: Optional[str]) -> List[Dict[str, Any]]:
    """Parses standard LRC synced lyrics into millisecond-accurate timeline cues."""
    if not lrc_text:
        return []
    cues = []
    regex = re.compile(r"\[(\d{2}):(\d{2})\.(\d{2,3})\](.*)")
    for line in lrc_text.splitlines():
        match = regex.match(line.strip())
        if match:
            mins = int(match.group(1))
            secs = int(match.group(2))
            ms_str = match.group(3)
            ms = float(f"0.{ms_str}")
            total_sec = round(mins * 60 + secs + ms, 3)
            text = match.group(4).strip()
            if text:
                cues.append({
                    "time": total_sec,
                    "text": text
                })
    cues.sort(key=lambda x: x["time"])
    for i in range(len(cues)):
        if i < len(cues) - 1:
            cues[i]["duration"] = round(cues[i + 1]["time"] - cues[i]["time"], 2)
        else:
            cues[i]["duration"] = 5.0
    return cues

def analyze_karaoke_profile(track_title: str, artist_name: str, duration: Optional[float] = None) -> Dict[str, Any]:
    """Analyzes track structure for karaoke readiness and vocal cancellation parameters."""
    lyrics_data = fetch_lyrics(track_title, artist_name, duration)
    cues = parse_lrc_to_cues(lyrics_data.get("syncedLyrics"))
    is_instrumental = lyrics_data.get("instrumental", False) or len(cues) == 0
    first_vocal_time = cues[0]["time"] if cues else 0.0
    total_lyric_lines = len(cues)
    return {
        "status": "ready",
        "title": track_title,
        "artist": artist_name,
        "instrumental": is_instrumental,
        "has_synced_karaoke": len(cues) > 0,
        "total_cues": total_lyric_lines,
        "first_vocal_timestamp": first_vocal_time,
        "intro_countdown_seconds": round(max(0.0, first_vocal_time), 2),
        "vocal_cancellation": {
            "dsp_profile": "center_channel_phase_inversion",
            "vocal_frequency_band_hz": [140, 7500],
            "bass_preservation_cutoff_hz": 120,
            "air_preservation_cutoff_hz": 8000,
            "estimated_attenuation_db": -24.0
        },
        "lead_vocal_difficulty": "medium" if total_lyric_lines > 25 else "easy",
        "cues": cues[:15]
    }

def _read_bounded_thumbnail(resp, max_bytes: Optional[int] = None) -> Optional[bytes]:
    """Reads a streamed response, rejecting declared or actual bodies above the cap."""
    limit = MAX_THUMBNAIL_BYTES if max_bytes is None else max_bytes
    content_length = resp.headers.get("Content-Length")
    if content_length is not None:
        try:
            declared = int(content_length)
        except (TypeError, ValueError):
            declared = None
        if declared is not None and (declared < 0 or declared > limit):
            return None
    chunks = []
    total = 0
    for chunk in resp.iter_content(chunk_size=64 * 1024):
        if not chunk:
            continue
        total += len(chunk)
        if total > limit:
            return None
        chunks.append(chunk)
    return b"".join(chunks)


def _fetch_thumbnail_bytes(url: str) -> Optional[bytes]:
    """Fetches a thumbnail from an allow-listed host with manual, re-validated redirects."""
    if not _is_allowed_thumbnail_url(url):
        raise ValueError("Invalid thumbnail URL.")

    current_url = url
    for redirect_count in range(MAX_THUMBNAIL_REDIRECTS + 1):
        resp = requests.get(
            current_url,
            headers={"User-Agent": USER_AGENT},
            timeout=THUMBNAIL_FETCH_TIMEOUT,
            stream=True,
            allow_redirects=False,
        )
        try:
            if resp.status_code in THUMBNAIL_REDIRECT_STATUSES:
                if redirect_count >= MAX_THUMBNAIL_REDIRECTS:
                    logger.warning("Thumbnail redirect limit exceeded.")
                    return None
                location = resp.headers.get("Location")
                if not location:
                    return None
                next_url = urllib.parse.urljoin(current_url, location)
                if not _is_allowed_thumbnail_url(next_url):
                    logger.warning("Blocked thumbnail redirect to a disallowed host.")
                    return None
                current_url = next_url
                continue
            if resp.status_code != 200:
                return None
            return _read_bounded_thumbnail(resp)
        finally:
            resp.close()
    return None


def _extract_color_from_thumbnail_bytes(image_bytes: bytes) -> Dict[str, Any]:
    """Validates image dimensions before decoding and extracts the dominant accent color."""
    from PIL import Image

    with Image.open(io.BytesIO(image_bytes)) as source:
        width, height = source.size
        if (
            width <= 0
            or height <= 0
            or width > MAX_THUMBNAIL_WIDTH
            or height > MAX_THUMBNAIL_HEIGHT
            or width * height > MAX_THUMBNAIL_PIXELS
        ):
            raise ValueError(f"Thumbnail dimensions exceed policy: {width}x{height}")
        img = source.convert("RGB")

    w, h = img.size
    # YouTube artwork is letterboxed; crop the top and bottom bands.
    img = img.crop((0, int(h * 0.125), w, int(h * 0.875)))
    img = img.resize((32, 32), Image.Resampling.LANCZOS)
    pixels = [img.getpixel((x, y)) for y in range(32) for x in range(32)]

    best = None
    max_score = -1.0
    r_sum = g_sum = b_sum = count = 0

    for r, g, b in pixels:
        delta = max(r, g, b) - min(r, g, b)
        sum_val = r + g + b
        r_sum += r
        g_sum += g
        b_sum += b
        count += 1
        if 40 < sum_val < 720 and delta > 18:
            score = delta * (1.0 + max(r, g, b) / 255.0)
            if score > max_score:
                max_score = score
                best = (r, g, b)

    if not best and count > 0:
        best = (int(r_sum / count), int(g_sum / count), int(b_sum / count))

    if not best:
        best = (255, 255, 255)

    r, g, b = best
    if (r + g + b) < 90:
        boost = 110.0 / max(1.0, float(r + g + b))
        r = min(255, int(r * boost))
        g = min(255, int(g * boost))
        b = min(255, int(b * boost))

    return {
        "r": r,
        "g": g,
        "b": b,
        "hex": f"#{r:02x}{g:02x}{b:02x}"
    }


def extract_thumbnail_color(video_id: str, thumb_url: Optional[str] = None) -> Dict[str, Any]:
    """Extracts dominant vibrant accent RGB from track thumbnail using Pillow."""
    default_url = f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"
    requested_url = thumb_url or default_url
    if not _is_allowed_thumbnail_url(requested_url):
        raise ValueError("Invalid thumbnail URL.")

    cache_key = _thumb_color_cache_key(video_id, requested_url)
    cached = THUMB_COLOR_CACHE.get(cache_key)
    if cached:
        return cached

    urls_to_try = [requested_url]
    if requested_url != default_url:
        urls_to_try.append(default_url)

    for url in urls_to_try:
        try:
            image_bytes = _fetch_thumbnail_bytes(url)
            if not image_bytes:
                continue
            result = _extract_color_from_thumbnail_bytes(image_bytes)
            THUMB_COLOR_CACHE.set(cache_key, result)
            return result
        except Exception as e:
            logger.warning(f"Thumbnail color extraction error for {video_id}: {e}")

    default_color = {"r": 255, "g": 255, "b": 255, "hex": "#ffffff"}
    THUMB_COLOR_CACHE.set(cache_key, default_color)
    return default_color

# System Health & Metrics Collection (Phase 1, Step 1.2)
def get_system_metrics() -> Dict[str, Any]:
    """Collect comprehensive system health and resource metrics."""
    try:
        process = psutil.Process()
        mem_info = process.memory_info()
        rss_mb = round(mem_info.rss / 1024 / 1024, 2)
        mem_percent = round(process.memory_percent(), 2)
        cpu_perc = round(process.cpu_percent(interval=0.05), 2)
    except Exception:
        rss_mb = 0.0
        mem_percent = 0.0
        cpu_perc = 0.0

    return {
        "status": "healthy",
        "timestamp": time.time(),
        "uptime_seconds": int(time.time() - SERVER_START_TIME),
        "version": "1.0.0",
        "environment": ENVIRONMENT,
        "memory": {
            "rss_mb": rss_mb,
            "percent": mem_percent
        },
        "cpu_percent": cpu_perc,
        "cache_stats": {
            "stream_cache": {
                "size": len(STREAM_CACHE._cache),
                "capacity": STREAM_CACHE.capacity
            },
            "radio_cache": {
                "size": len(RADIO_CACHE._cache),
                "capacity": RADIO_CACHE.capacity
            },
            "search_cache": {
                "size": len(SEARCH_CACHE._cache),
                "capacity": SEARCH_CACHE.capacity
            },
            "lyrics_cache": {
                "size": len(LYRICS_CACHE._cache),
                "capacity": LYRICS_CACHE.capacity
            }
        },
        "rate_limiter": {
            "tracked_clients": len(STREAM_RATE_LIMITER._clients)
        },
        "auth_storage": {
            "backend": user_store.get_backend_name(),
            "demo_account_enabled": user_store.is_demo_account_enabled(),
            "user_count": len(user_store.load_users())
        },
        "cookie_health": get_cookie_health_status(),
        "active_locks": len(VIDEO_LOCKS)
    }

# Application Request Handler with Security & Authentication Middleware
class SongBuddyHandler(SimpleHTTPRequestHandler):
    server_version = "SongBuddy"
    sys_version = ""

    def __init__(self, *args, **kwargs):
        self.request_start_time = time.time()
        super().__init__(*args, directory=str(PUBLIC_DIR), **kwargs)

    def version_string(self):
        return self.server_version

    def log_request(self, code='-', size='-'):
        """Enhanced structured request logging with latency tracking."""
        latency_ms = int((time.time() - getattr(self, "request_start_time", time.time())) * 1000)
        client_ip = self.get_client_ip()
        logger.info(
            f"HTTP {self.command} {self.path} -> {code} ({latency_ms}ms)",
            extra={
                "client_ip": client_ip,
                "method": self.command,
                "path": self.path,
                "status_code": code,
                "latency_ms": latency_ms,
                "user_agent": self.headers.get("User-Agent", "")
            }
        )

    def log_error(self, format, *args):
        """Structured error logging."""
        logger.error(f"HTTP error: {format % args}", extra={"client_ip": self.get_client_ip()})

    def _normalize_request_path(self) -> None:
        """Hook for rewrite-based deployments (for example, Vercel) to restore the public path."""
        return

    def _reject_disabled_feature(self) -> bool:
        """Return 404 when the path belongs to a disabled or retired feature."""
        self._normalize_request_path()
        path = urllib.parse.urlparse(self.path).path
        if path == "/api/user" or path.startswith("/api/user/") or _is_disabled_feature_path(path):
            self.send_error(404, "Endpoint not found.")
            return True
        return False

    def do_HEAD(self):
        if self._reject_disabled_feature():
            return
        super().do_HEAD()

    def __getattr__(self, name):
        # Catch any method without an explicit do_* handler so disabled feature
        # namespaces return 404 instead of 501 for uncommon HTTP verbs.
        if name.startswith("do_"):
            return self._handle_unsupported_method
        raise AttributeError(name)

    def _handle_unsupported_method(self):
        if self._reject_disabled_feature():
            return
        self.send_error(501, "Unsupported method (%r)" % self.command)

    def _trusts_proxy_headers(self) -> bool:
        return bool(os.getenv("VERCEL")) or os.getenv("TRUST_PROXY", "false").lower() == "true"

    def get_client_ip(self) -> str:
        """Resolves the client IP, trusting proxy headers only behind a known proxy."""
        fallback = self.client_address[0] if getattr(self, "client_address", None) else "unknown"
        if not self._trusts_proxy_headers():
            return fallback
        for header_name in ("X-Forwarded-For", "X-Real-IP"):
            raw = self.headers.get(header_name)
            if not raw:
                continue
            candidate = raw.split(",")[0].strip()
            try:
                return str(ipaddress.ip_address(candidate))
            except ValueError:
                logger.warning("Ignoring malformed %s header from %s", header_name, fallback)
        return fallback

    def _allowed_cors_origin(self) -> Optional[str]:
        origin = self.headers.get("Origin")
        if not origin:
            return None
        normalized = _normalize_origin(origin)
        if normalized and normalized in get_allowed_cors_origins():
            return normalized
        return None

    def end_headers(self):
        """Injects defense-in-depth security response headers."""
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("X-XSS-Protection", "0")
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        self.send_header("Permissions-Policy", "geolocation=(), microphone=(), camera=()")
        self.send_header("Content-Security-Policy", CSP_POLICY)
        self.send_header("Strict-Transport-Security", HSTS_HEADER_VALUE)
        self.send_header("Cross-Origin-Opener-Policy", COOP_HEADER_VALUE)
        self.send_header("Vary", "Origin")

        allowed_origin = self._allowed_cors_origin()
        if allowed_origin:
            self.send_header("Access-Control-Allow-Origin", allowed_origin)
            self.send_header("Access-Control-Allow-Methods", ", ".join(CORS_ALLOWED_METHODS))
            self.send_header("Access-Control-Allow-Headers", ", ".join(CORS_ALLOWED_HEADERS))

        has_cache_control = any(
            isinstance(b, (bytes, bytearray)) and b.lower().startswith(b"cache-control:")
            for b in getattr(self, "_headers_buffer", [])
        )
        if not has_cache_control:
            self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
            self.send_header("Pragma", "no-cache")

        super().end_headers()

    def _read_request_body(self) -> bytes:
        """Validates Content-Length and reads a capped request body.

        Rejects unsupported transfer encodings (400), missing length (411),
        malformed/non-numeric/negative lengths (400), and oversized payloads
        (413) before any bytes are read into memory.
        """
        if self.headers.get("Transfer-Encoding"):
            raise RequestBodyError(400, "Transfer-Encoding is not supported.")
        raw_length = self.headers.get("Content-Length")
        if raw_length is None or str(raw_length).strip() == "":
            raise RequestBodyError(411, "Content-Length header is required.")
        length_text = str(raw_length).strip()
        if not re.fullmatch(r"\d+", length_text):
            raise RequestBodyError(400, "Invalid Content-Length header.")
        length = int(length_text)
        if length > MAX_JSON_BODY_BYTES:
            raise RequestBodyError(413, "Request body too large.")
        if length == 0:
            return b""
        data = self.rfile.read(length)
        if data is None:
            return b""
        if len(data) != length:
            raise RequestBodyError(400, "Incomplete request body.")
        return data

    def require_authenticated_user(self, message: str = "Authentication required.") -> Optional[Dict[str, Any]]:
        """Returns the authenticated user, or sends 401 and returns None."""
        user = self.authenticate_request()
        if not user:
            self.send_auth_error(message)
            return None
        return user

    def require_authenticated_user_id(self, message: str = "Authentication required.") -> Optional[str]:
        """Returns the authenticated user's id, or sends 401 and returns None."""
        user = self.require_authenticated_user(message)
        if not user:
            return None
        uid = user.get("sub")
        if not isinstance(uid, str) or not uid.strip():
            self.send_auth_error(message)
            return None
        return uid

    def require_operator_auth(self) -> bool:
        """Verifies X-Operator-Secret against OPERATOR_SECRET (minimum 32 chars).

        Missing, unset/too-short, and mismatched secrets all receive the same
        JSON 403 response. Bearer JWTs are never accepted as a fallback.
        """
        configured = (os.getenv("OPERATOR_SECRET") or "").strip()
        provided = (self.headers.get(OPERATOR_HEADER_NAME) or "").strip()
        if len(configured) < OPERATOR_SECRET_MIN_LENGTH or not provided:
            self.send_json_error(403, OPERATOR_AUTH_ERROR_MESSAGE)
            return False
        try:
            matched = secrets.compare_digest(configured, provided)
        except TypeError:
            matched = secrets.compare_digest(
                configured.encode("utf-8"), provided.encode("utf-8")
            )
        if not matched:
            self.send_json_error(403, OPERATOR_AUTH_ERROR_MESSAGE)
            return False
        return True

    def _enforce_rate_limit(self, client_ip: str, endpoint: str) -> bool:
        """Applies the shared rate limiter. Returns False after sending 429."""
        allowed, rate_info = RATE_LIMITER.is_allowed(client_ip, endpoint=endpoint)
        if allowed:
            return True
        body = json.dumps(rate_info).encode("utf-8")
        self.send_response(429)
        self.send_header("Retry-After", str(rate_info.get("retry_after", 60)))
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass
        return False

    def _serve_local_audio_file(self, file_path: Path, content_type: str):
        """Serves a local audio file with sub-millisecond latency and full HTTP 206 Partial Content (Range) support."""
        try:
            file_size = file_path.stat().st_size
            range_header = self.headers.get("Range")

            if not range_header:
                self.send_response(200)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(file_size))
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("X-Audio-Cache-Hit", "true")
                self.send_header("Cache-Control", "public, max-age=86400")
                self.end_headers()
                with open(file_path, "rb") as f:
                    shutil.copyfileobj(f, self.wfile, length=65536)
                return

            range_match = re.match(r"bytes=(\d+)-(\d*)", range_header.strip())
            if not range_match:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{file_size}")
                self.end_headers()
                return

            start = int(range_match.group(1))
            end = int(range_match.group(2)) if range_match.group(2) else file_size - 1
            end = min(end, file_size - 1)
            length = end - start + 1

            self.send_response(206)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
            self.send_header("Content-Length", str(length))
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("X-Audio-Cache-Hit", "true")
            self.send_header("Cache-Control", "public, max-age=86400")
            self.end_headers()

            with open(file_path, "rb") as f:
                f.seek(start)
                remaining = length
                while remaining > 0:
                    chunk_to_read = min(65536, remaining)
                    chunk = f.read(chunk_to_read)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except Exception as e:
            logger.error(f"Error serving local audio file {file_path}: {e}")

    def do_OPTIONS(self):
        """Validates CORS preflight requests against the configured allow-list."""
        if self._reject_disabled_feature():
            return
        origin = self.headers.get("Origin")
        if origin:
            allowed_origin = self._allowed_cors_origin()
            if not allowed_origin:
                self.send_json_error(403, "Origin not allowed.")
                return
            requested_method = (self.headers.get("Access-Control-Request-Method") or "").strip().upper()
            if requested_method and requested_method not in CORS_ALLOWED_METHODS:
                self.send_json_error(403, "Method not allowed.")
                return
            requested_headers_raw = self.headers.get("Access-Control-Request-Headers") or ""
            allowed_headers_lower = {h.lower() for h in CORS_ALLOWED_HEADERS}
            requested_headers = [h.strip().lower() for h in requested_headers_raw.split(",") if h.strip()]
            if any(h not in allowed_headers_lower for h in requested_headers):
                self.send_json_error(403, "Request header not allowed.")
                return
            self.send_response(200)
            self.send_header("Access-Control-Max-Age", "600")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def authenticate_request(self, required_scopes: Optional[list] = None) -> Optional[Dict[str, Any]]:
        """Validates JWT bearer token from Authorization header.

        There is no environment-based bypass and no fallback identity: a missing,
        invalid, or revoked token always yields None.
        """
        auth_header = self.headers.get("Authorization")
        token = extract_bearer_token(auth_header)
        if not token:
            return None
        payload = auth_manager.verify_token(token)
        if not payload:
            return None
        if required_scopes:
            user_scopes = payload.get("scopes", [])
            if not any(s in user_scopes for s in required_scopes):
                return None
        return payload

    def send_auth_error(self, message: str = "Authentication required"):
        """Sends a structured 401 Unauthorized response."""
        body = json.dumps({"error": "unauthorized", "message": message}).encode("utf-8")
        self.send_response(401)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("WWW-Authenticate", 'Bearer realm="SongBuddy Studio"')
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def send_json_error(self, status_code: int, message: str):
        """Sends a structured JSON error response."""
        body = json.dumps({"error": message}).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def send_json_response(self, data: Any, status: int = 200):
        """Sends a structured JSON success response."""
        body = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def handle_subsonic_request(self, path: str, params: Dict[str, List[str]], http_method: str = "GET"):
        """Dispatches OpenSubsonic requests to the OpenSubsonic controller or streaming proxy."""
        method_name = path[len("/rest/"):].strip("/")
        is_json = params.get("f", ["xml"])[0].lower() == "json"

        # 1. Media streaming endpoint
        if method_name in ("stream", "stream.view"):
            from opensubsonic import authenticate_subsonic, build_subsonic_response
            is_auth, user, err = authenticate_subsonic(params, USERS_DB)
            if not is_auth:
                body, ctype, status = build_subsonic_response(error=(40, err or "Wrong username or password"), is_json=is_json)
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                except Exception:
                    pass
                return

            vid = params.get("id", [""])[0]
            if not vid:
                body, ctype, status = build_subsonic_response(error=(10, "Required parameter 'id' is missing"), is_json=is_json)
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                except Exception:
                    pass
                return
            try:
                VideoIDValidator(id=vid)
            except ValidationError:
                body, ctype, status = build_subsonic_response(error=(10, "Invalid media id"), is_json=is_json)
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                except Exception:
                    pass
                return

            try:
                stream_info = resolve_stream_url(vid, quality="high")
                stream_url = stream_info["stream_url"]
            except Exception as e:
                logger.error(f"OpenSubsonic stream resolution failure for {vid}: {e}")
                body, ctype, status = build_subsonic_response(error=(70, "Audio stream unavailable."), is_json=is_json)
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                except Exception:
                    pass
                return

            # Always redirect on Vercel or when redirect requested
            if os.getenv("VERCEL") or params.get("redirect", ["false"])[0].lower() == "true":
                safe_stream_url = stream_url if _is_allowed_http_url(stream_url, 4096) else ""
                if not safe_stream_url:
                    body, ctype, status = build_subsonic_response(error=(70, "Audio stream unavailable."), is_json=is_json)
                    self.send_response(status)
                    self.send_header("Content-Type", ctype)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    try:
                        self.wfile.write(body)
                    except Exception:
                        pass
                    return
                self.send_response(307)
                self.send_header("Location", safe_stream_url)
                self.send_header("Cache-Control", "public, max-age=3600")
                self.end_headers()
                return

            req_headers = {"User-Agent": USER_AGENT}
            if "Range" in self.headers:
                req_headers["Range"] = self.headers["Range"]

            resp = None
            try:
                resp = requests.get(stream_url, headers=req_headers, stream=True, timeout=(5.0, 20.0))
                self.send_response(resp.status_code)
                for header in ["Content-Type", "Content-Range", "Content-Length", "Accept-Ranges"]:
                    if header in resp.headers:
                        self.send_header(header, resp.headers[header])
                self.send_header("Cache-Control", "no-cache")
                self.end_headers()
                for chunk in resp.iter_content(chunk_size=65536):
                    if chunk:
                        self.wfile.write(chunk)
                return
            except Exception as e:
                logger.error(f"OpenSubsonic stream proxy error for {vid}: {e}")
                return
            finally:
                if resp is not None:
                    resp.close()

        # 2. Cover art retrieval
        if method_name in ("getCoverArt", "getCoverArt.view"):
            from opensubsonic import build_subsonic_response
            vid = params.get("id", [""])[0]
            if vid:
                try:
                    VideoIDValidator(id=vid)
                except ValidationError:
                    body, ctype, status = build_subsonic_response(error=(10, "Invalid media id"), is_json=is_json)
                    self.send_response(status)
                    self.send_header("Content-Type", ctype)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    try:
                        self.wfile.write(body)
                    except Exception:
                        pass
                    return
            thumb_url = f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg" if vid else "https://songbuddy-swart.vercel.app/logo.png"
            self.send_response(307)
            self.send_header("Location", thumb_url)
            self.send_header("Cache-Control", "public, max-age=86400")
            self.end_headers()
            return

        # 3. All other OpenSubsonic endpoints
        from opensubsonic import OpenSubsonicController
        controller = OpenSubsonicController(sys.modules[__name__])
        body, ctype, status = controller.handle_request(method_name, params, http_method=http_method)
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def handle_subsonic_post(self, path: str, params: Dict[str, List[str]], body_bytes: bytes):
        """Handles OpenSubsonic POST requests (form-encoded and JSON payloads)."""
        from opensubsonic import OpenSubsonicController, build_subsonic_response
        method_name = path[len("/rest/"):].strip("/")
        is_json = params.get("f", ["xml"])[0].lower() == "json"
        post_data = {}
        content_type = self.headers.get("Content-Type", "")
        if "application/x-www-form-urlencoded" in content_type:
            try:
                body_params = urllib.parse.parse_qs(body_bytes.decode("utf-8"))
                for k, v in body_params.items():
                    params[k] = v
            except Exception:
                body, ctype, status = build_subsonic_response(error=(10, "Invalid form body"), is_json=is_json)
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError):
                    pass
                return
        elif "application/json" in content_type:
            try:
                parsed_json = json.loads(body_bytes.decode("utf-8")) if body_bytes.strip() else {}
            except Exception:
                parsed_json = None
            if not isinstance(parsed_json, dict):
                body, ctype, status = build_subsonic_response(error=(10, "Invalid JSON body"), is_json=is_json)
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError):
                    pass
                return
            post_data = parsed_json

        from opensubsonic import OpenSubsonicController
        controller = OpenSubsonicController(sys.modules[__name__])
        body, ctype, status = controller.handle_request(method_name, params, http_method="POST", post_body=post_data)
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_POST(self):
        """Handles authentication and account management endpoints."""
        if self._reject_disabled_feature():
            return
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        client_ip = self.get_client_ip()

        try:
            body_bytes = self._read_request_body()
        except RequestBodyError as body_err:
            self.send_json_error(body_err.status, body_err.message)
            return

        # 0. OpenSubsonic POST Gateway
        if path.startswith("/rest/"):
            params = urllib.parse.parse_qs(parsed.query)
            if not self._enforce_rate_limit(client_ip, resolve_rate_limit_key("POST", path)):
                return
            self.handle_subsonic_post(path, params, body_bytes)
            return

        rl_endpoint = resolve_rate_limit_key("POST", path)
        if not self._enforce_rate_limit(client_ip, rl_endpoint):
            return

        if not body_bytes.strip():
            body_bytes = b"{}"
        try:
            post_data = json.loads(body_bytes.decode("utf-8"))
        except Exception:
            self.send_json_error(400, "Invalid JSON body.")
            return
        if not isinstance(post_data, dict):
            self.send_json_error(400, "JSON body must be an object.")
            return

        # Profile-scoped feed builder: returns a bare array with score/why/signals
        # per item so the client can render recsplanations inline.
        if path == "/api/recommendations":
            try:
                validator = RecommendationProfileValidator(**post_data)
            except ValidationError as ve:
                errors = [e["msg"] for e in ve.errors()]
                self.send_json_error(400, f"Validation error: {'; '.join(errors)}")
                return

            try:
                tracks = recommendation_engine.recommend_for_profile(
                    history_ids=validator.history_ids,
                    liked_artists=validator.liked_artists,
                    limit=12,
                    recent_tracks=[t.model_dump() for t in validator.recent_tracks],
                    facet=validator.facet or "home",
                    profile_id=validator.profile_id,
                )
                self.send_json_response(tracks)
            except Exception as e:
                logger.error(f"Profile recommendation failure: {e}")
                self.send_json_error(500, "Recommendation generation failure.")
            return

        # Batched listening telemetry (impression/click/play/complete/skip/like).
        if path == "/api/feedback":
            try:
                validator = FeedbackRequestValidator(**post_data)
            except ValidationError as ve:
                errors = [e["msg"] for e in ve.errors()]
                self.send_json_error(400, f"Validation error: {'; '.join(errors)}")
                return

            try:
                snapshot = recommendation_engine.record_feedback_events(
                    validator.profile_id,
                    [event.model_dump() for event in validator.events],
                )
                self.send_json_response({
                    "accepted": snapshot.get("accepted", 0),
                    "profile_id": snapshot.get("profile_id"),
                    "counts": snapshot.get("counts", {}),
                    "artists": recommendation_engine.feedback_store.top_artists(
                        validator.profile_id, limit=12
                    ),
                })
            except Exception as e:
                logger.error(f"Feedback ingestion failure: {e}")
                self.send_json_error(500, "Feedback ingestion failure.")
            return

        if path == "/api/auth/register":
            try:
                validator = UserCredentialsValidator(**post_data)
            except ValidationError as ve:
                errors = [e["msg"] for e in ve.errors()]
                self.send_json_error(400, f"Validation error: {'; '.join(errors)}")
                return

            username = validator.username.lower()
            if username in USERS_DB:
                self.send_json_error(409, "Username already registered.")
                return

            USERS_DB[username] = {
                "password_hash": auth_manager.hash_password(validator.password),
                "name": validator.name or validator.username,
                "email": validator.email or f"{validator.username}@songbuddy.studio",
                "created_at": datetime.now(timezone.utc).isoformat()
            }
            save_users()
            logger.info(f"Registered new user '{username}' from {client_ip}")
            self.send_json_response({"message": "User registered successfully.", "username": username}, status=201)
            return

        elif path == "/api/auth/login":
            try:
                validator = LoginCredentialsValidator(**post_data)
            except ValidationError as ve:
                errors = [e["msg"] for e in ve.errors()]
                self.send_json_error(400, f"Validation error: {'; '.join(errors)}")
                return
            username = validator.username
            password = validator.password

            user = USERS_DB.get(username)
            if not user or not auth_manager.verify_password(password, user["password_hash"]):
                logger.warning(f"Failed login attempt for '{username}' from {client_ip}")
                self.send_json_error(401, "Invalid username or password.")
                return

            token = auth_manager.create_access_token(user_id=username, scopes=["read", "stream"])
            logger.info(f"User '{username}' logged in successfully from {client_ip}")
            self.send_json_response({
                "access_token": token,
                "token_type": "bearer",
                "user": {
                    "username": username,
                    "name": user.get("name", username),
                    "email": user.get("email", "")
                }
            })
            return

        elif path == "/api/auth/logout":
            auth_header = self.headers.get("Authorization")
            token = extract_bearer_token(auth_header)
            if token:
                auth_manager.revoke_token(token)
            self.send_json_response({"message": "Successfully logged out."})
            return

        # 1. Custom User Playlists (Create / Update)
        elif path == "/api/user/playlists":
            uid = self.require_authenticated_user_id()
            if not uid:
                return
            pl = library_store.save_user_playlist(uid, post_data)
            self.send_json_response(pl, status=200)
            return

        # 2. Custom User Playlists (Delete)
        elif path == "/api/user/playlists/delete":
            uid = self.require_authenticated_user_id()
            if not uid:
                return
            pl_id = post_data.get("id", "")
            success = library_store.delete_user_playlist(uid, pl_id)
            self.send_json_response({"success": success, "deleted_id": pl_id}, status=200)
            return

        # 2b. Custom User Playlists (Spotify-grade "Exclude from Taste Profile" Toggle)
        elif path == "/api/user/playlists/toggle-taste-exclusion":
            uid = self.require_authenticated_user_id()
            if not uid:
                return
            pl_id = post_data.get("id", "")
            if not pl_id:
                self.send_json_error(400, "Missing playlist id parameter")
                return
            exclude = post_data.get("exclude_from_taste")
            res = library_store.toggle_playlist_taste_exclusion(uid, pl_id, exclude=exclude)
            self.send_json_response(res, status=200)
            return

        # 3. User Favorites (Toggle / Add / Remove)
        elif path == "/api/user/favorites":
            uid = self.require_authenticated_user_id()
            if not uid:
                return
            track = post_data.get("track", post_data)
            remove = bool(post_data.get("remove", False))
            res = library_store.toggle_user_favorite(uid, track, remove=remove)
            self.send_json_response(res, status=200)
            return

        # 4. User Listening History (Record Play)
        elif path == "/api/user/history":
            uid = self.require_authenticated_user_id()
            if not uid:
                return
            track = post_data.get("track", post_data)
            exclude_from_taste = bool(post_data.get("exclude_from_taste", False))
            res = library_store.record_user_play(uid, track, exclude_from_taste=exclude_from_taste)
            self.send_json_response(res, status=200)
            return

        # 5. Bulk Playlist Importer (Spotify, YouTube, Apple Music)
        elif path == "/api/import/playlist":
            user = self.require_authenticated_user("Authentication required for playlist import.")
            if not user:
                return
            url = post_data.get("url", "")
            if not isinstance(url, str) or not url.strip():
                self.send_json_error(400, "Missing playlist URL parameter.")
                return
            if not _is_allowed_http_url(url, max_length=2048):
                self.send_json_error(400, "Invalid playlist URL.")
                return
            try:
                imported = import_playlist_by_url(url.strip())
                self.send_json_response(imported, status=200)
            except Exception as ie:
                logger.error(f"Failed to import playlist from {url}: {ie}")
                self.send_json_error(400, "Playlist import failure.")
            return

        # 6. Anti-Bot: Dynamic Cookie Session Rotation (operator-only)
        elif path == "/api/cookies/rotate":
            if not self.require_operator_auth():
                return
            try:
                rotated = cookie_pool_manager.rotate_to_next(reason="api_manual_trigger")
                metrics = cookie_pool_manager.get_health_metrics()
            except Exception as e:
                logger.error(f"Cookie rotation failed: {e}")
                self.send_json_error(500, "Cookie rotation failed.")
                return
            self.send_json_response({"success": rotated, "metrics": metrics})
            return

        # 7. Smart Stream CDN Token Refresh
        elif path == "/api/stream/refresh":
            vid = post_data.get("id", "")
            try:
                offset = parse_json_int(
                    post_data,
                    "offset",
                    default=0,
                    min_value=0,
                    max_value=MAX_STREAM_OFFSET,
                )
            except InputValidationError as input_err:
                self.send_json_error(400, str(input_err))
                return
            try:
                VideoIDValidator(id=vid)
            except ValidationError:
                self.send_json_error(400, "Invalid YouTube video ID parameter.")
                return
            try:
                refreshed = refresh_stream_token(vid, sys.modules[__name__], byte_offset=offset)
                self.send_json_response(refreshed)
            except Exception as e:
                logger.error(f"Failed to refresh stream token for {vid}: {e}")
                self.send_json_error(500, "Stream token refresh failed.")
            return

        # 8. Jukebox: Create or Configure Room
        elif path == "/api/jukebox/room":
            uid = self.require_authenticated_user_id("Authentication required to create a jukebox room.")
            if not uid:
                return
            name = post_data.get("name", "SongBuddy VIP Lounge")
            try:
                max_songs = int(post_data.get("max_guest_songs", 5))
            except (TypeError, ValueError):
                max_songs = 5
            custom_code = post_data.get("custom_code")
            room, host_token = jukebox_manager.create_room(
                host_user_id=uid,
                name=name,
                max_guest_songs=max_songs,
                custom_code=custom_code
            )
            self.send_json_response({
                "success": True,
                "room_code": room.code,
                "host_token": host_token,
                "room": room.to_dict()
            }, status=201)
            return

        # 9. Jukebox: Enqueue Track
        elif path == "/api/jukebox/queue":
            code = post_data.get("room_code", "PARTY1")
            track = post_data.get("track", {})
            guest_id = post_data.get("guest_id") or self.headers.get("X-Guest-ID") or f"guest_{self.get_client_ip().replace('.', '_')}"
            guest_name = post_data.get("guest_name", "Party Guest")
            room = jukebox_manager.get_or_create_room(code)
            try:
                item = room.enqueue_track(track, guest_id=guest_id, guest_name=guest_name)
                self.send_json_response({
                    "success": True,
                    "item": item,
                    "queue": room.to_dict(guest_id=guest_id)["queue"]
                }, status=201)
            except ValueError:
                self.send_json_error(400, "Could not enqueue track.")
            return

        # 10. Jukebox: Vote on Track
        elif path == "/api/jukebox/vote":
            code = post_data.get("room_code", "PARTY1")
            queue_id = post_data.get("queue_id", "")
            direction = post_data.get("direction", "up")
            guest_id = post_data.get("guest_id") or self.headers.get("X-Guest-ID") or f"guest_{self.get_client_ip().replace('.', '_')}"
            room = jukebox_manager.get_or_create_room(code)
            try:
                item = room.vote_track(queue_id, guest_id=guest_id, direction=direction)
                self.send_json_response({
                    "success": True,
                    "item": item,
                    "queue": room.to_dict(guest_id=guest_id)["queue"]
                })
            except Exception:
                self.send_json_error(400, "Invalid vote.")
            return

        # 11. Jukebox: Advance to Next Highest-Voted Track
        elif path == "/api/jukebox/next":
            code = post_data.get("room_code", "PARTY1")
            host_token = post_data.get("host_token", "") or self.headers.get("X-Host-Token", "")
            room = jukebox_manager.get_or_create_room(code)
            try:
                next_track = room.pop_next_track(host_token=host_token)
                self.send_json_response({
                    "success": True,
                    "next_track": next_track,
                    "queue": room.to_dict()["queue"]
                })
            except PermissionError:
                self.send_json_error(403, "Invalid host token.")
            return

        # 12. Jukebox: Clear Queue
        elif path == "/api/jukebox/clear":
            code = post_data.get("room_code", "PARTY1")
            host_token = post_data.get("host_token", "") or self.headers.get("X-Host-Token", "")
            room = jukebox_manager.get_or_create_room(code)
            try:
                cleared_count = room.clear_queue(host_token=host_token)
                self.send_json_response({"success": True, "cleared_count": cleared_count})
            except PermissionError:
                self.send_json_error(403, "Invalid host token.")
            return

        # 13. Expirable Public Share Link Minting
        elif path == "/api/share/mint":
            uid = self.require_authenticated_user_id("Authentication required to mint share links.")
            if not uid:
                return
            item_type = post_data.get("type", "track")
            item_id = post_data.get("id") or post_data.get("track_id", "")
            title = post_data.get("title", "")
            artist = post_data.get("artist", "")
            try:
                hours = int(post_data.get("duration_hours", 24))
            except (TypeError, ValueError):
                hours = 24
            allow_dl = bool(post_data.get("allow_download", True))
            minted = share_link_manager.mint_token(
                item_type=item_type,
                item_id=item_id,
                title=title,
                artist=artist,
                duration_hours=hours,
                allow_download=allow_dl,
                created_by=uid
            )
            self.send_json_response(minted, status=201)
            return

        # 14. Buddy Feed: Broadcast Real-Time Listening Activity (Spotify Dealer Model)
        elif path == "/api/social/activity":
            uid = self.require_authenticated_user_id("Authentication required for social buddy feed.")
            if not uid:
                return
            user_rec = USERS_DB.get(uid, {})
            display_name = post_data.get("display_name")
            if not isinstance(display_name, str) or not display_name.strip():
                display_name = ""
            name = user_rec.get("name") or display_name.strip()[:80] or uid.capitalize()
            avatar = post_data.get("avatar") or "https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=100&auto=format&fit=crop&q=80"
            track = post_data.get("track", {})
            is_playing = bool(post_data.get("is_playing", True))
            try:
                progress = int(post_data.get("progress", 0))
            except (TypeError, ValueError):
                progress = 0
            activity = buddy_feed_manager.update_user_activity(
                user_id=uid,
                display_name=name,
                avatar=avatar,
                track_data=track,
                is_playing=is_playing,
                progress_seconds=progress
            )
            self.send_json_response({"status": "success", "activity": activity})
            return

        # 15. Buddy Feed: Follow / Unfollow Friend
        elif path == "/api/social/friends/follow":
            uid = self.require_authenticated_user_id("Authentication required to follow friends.")
            if not uid:
                return
            friend_id = str(post_data.get("friend_id", "") or "").strip()
            friend_name = str(post_data.get("friend_name", "") or "").strip()[:80]
            if not friend_id:
                self.send_json_error(400, "Missing friend_id.")
                return
            success = buddy_feed_manager.follow_friend(uid, friend_id, friend_name=friend_name)
            self.send_json_response({"status": "success", "followed": success, "friend_id": friend_id})
            return

        elif path == "/api/social/friends/unfollow":
            uid = self.require_authenticated_user_id("Authentication required to unfollow friends.")
            if not uid:
                return
            friend_id = str(post_data.get("friend_id", "") or "").strip()
            if not friend_id:
                self.send_json_error(400, "Missing friend_id.")
                return
            success = buddy_feed_manager.unfollow_friend(uid, friend_id)
            self.send_json_response({"status": "success", "unfollowed": success, "friend_id": friend_id})
            return

        # 16. Buddy Feed: Toggle Private Session
        elif path == "/api/social/privacy":
            uid = self.require_authenticated_user_id("Authentication required to update privacy settings.")
            if not uid:
                return
            private_session = bool(post_data.get("private_session", False))
            is_private = buddy_feed_manager.set_private_session(uid, private_session)
            self.send_json_response({"status": "success", "private_session": is_private})
            return

        # 17. Recommendation Engine: Record Implicit Feedback (BaRT Multi-Armed Bandit update)
        elif path == "/api/recommendations/feedback":
            uid = self.require_authenticated_user_id("Authentication required to record recommendation feedback.")
            if not uid:
                return
            try:
                track_id = parse_json_str(post_data, "track_id", max_length=64)
                action = parse_json_enum(
                    post_data,
                    "action",
                    allowed=FEEDBACK_ENDPOINT_ACTIONS,
                    default="stream",
                )
                listen_seconds = parse_json_int(
                    post_data,
                    "listen_seconds",
                    default=0,
                    min_value=0,
                    max_value=86400,
                )
            except InputValidationError as input_err:
                self.send_json_error(400, str(input_err))
                return
            try:
                result = recommendation_engine.record_feedback(
                    user_id=uid,
                    track_id=track_id,
                    action=action,
                    listen_seconds=listen_seconds
                )
            except Exception as e:
                logger.error(f"Recommendation feedback failure: {e}")
                self.send_json_error(500, "Recommendation feedback failure.")
                return
            self.send_json_response({"status": "success", "feedback": result})
            return

        self.send_error(404, "Endpoint not found.")

    def do_DELETE(self):
        """Handles RESTful DELETE requests for user resources."""
        if self._reject_disabled_feature():
            return
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        params = urllib.parse.parse_qs(parsed.query)

        try:
            body_bytes = self._read_request_body()
        except RequestBodyError as body_err:
            self.send_json_error(body_err.status, body_err.message)
            return
        body_data: Dict[str, Any] = {}
        if body_bytes.strip():
            try:
                parsed_body = json.loads(body_bytes.decode("utf-8"))
            except Exception:
                self.send_json_error(400, "Invalid JSON body.")
                return
            if not isinstance(parsed_body, dict):
                self.send_json_error(400, "JSON body must be an object.")
                return
            body_data = parsed_body

        if path == "/api/user/playlists":
            uid = self.require_authenticated_user_id()
            if not uid:
                return
            pl_id = params.get("id", [""])[0] or body_data.get("id", "")
            if not isinstance(pl_id, str):
                pl_id = ""
            success = library_store.delete_user_playlist(uid, pl_id)
            self.send_json_response({"success": success, "deleted_id": pl_id})
            return

        elif path == "/api/jukebox/queue":
            code = params.get("room_code", ["PARTY1"])[0]
            queue_id = params.get("queue_id", [""])[0]
            requester_id = params.get("guest_id", [""])[0] or self.headers.get("X-Guest-ID", f"guest_{self.get_client_ip().replace('.', '_')}")
            host_token = params.get("host_token", [""])[0] or self.headers.get("X-Host-Token")
            room = jukebox_manager.get_or_create_room(code)
            try:
                removed = room.remove_track(queue_id, requester_id=requester_id, host_token=host_token)
                self.send_json_response({"success": removed, "queue": room.to_dict(guest_id=requester_id)["queue"]})
            except Exception:
                self.send_json_error(403, "Not allowed to remove this track.")
            return

        self.send_error(404, "Endpoint not found.")

    def do_GET(self):
        """Handles API requests and static web client delivery."""
        if self._reject_disabled_feature():
            return
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        params = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
        client_ip = self.get_client_ip()
        # OpenSubsonic API Gateway (/rest/<method> or /rest/<method>.view)
        if path.startswith("/rest/"):
            if not self._enforce_rate_limit(client_ip, resolve_rate_limit_key("GET", path)):
                return
            self.handle_subsonic_request(path, params, http_method="GET")
            return

        # Anonymous surface: catalog/search/playback, telemetry, and guest-facing
        # party/share links. Everything else (user library, social graph, profile
        # recommendations, minting) requires a Bearer token in production.
        PUBLIC_ENDPOINTS = {
            "/", "/api/trending", "/api/health", "/api/search", "/api/radio",
            "/api/lyrics", "/api/lyrics/sse", "/api/karaoke", "/api/stream", "/api/stream/refresh", "/api/stream/prewarm",
            "/api/sponsorblock",
            "/api/jukebox/room", "/api/jukebox/queue", "/api/jukebox/qr",
            "/api/share/resolve",
            "/api/recommendations", "/api/feedback",
        }

        if path.startswith("/api/"):
            if not self._enforce_rate_limit(client_ip, resolve_rate_limit_key("GET", path)):
                return

            if path in OPERATOR_GET_ENDPOINTS:
                # Operator GET routes authenticate with X-Operator-Secret before
                # the generic JWT gate and never accept a JWT as a fallback.
                if not self.require_operator_auth():
                    return
                self.current_user = None
            elif path not in PUBLIC_ENDPOINTS:
                user = self.authenticate_request()
                if not user:
                    self.send_auth_error("Valid Bearer token required to access this endpoint.")
                    return
                self.current_user = user
            else:
                self.current_user = self.authenticate_request()

        # 0. API: Minimal Public Health Check
        if path == "/api/health":
            try:
                self.send_json_response({
                    "status": "healthy",
                    "demo_account_enabled": user_store.is_demo_account_enabled(),
                })
            except Exception:
                logger.error("Health check failed", exc_info=True)
                self.send_json_error(503, "Health check unavailable.")
            return

        # 0a. API: Detailed System Metrics (operator-only)
        elif path == "/api/health/detailed":
            try:
                metrics = get_system_metrics()
                self.send_json_response(metrics)
            except Exception:
                logger.error("Detailed health check failed", exc_info=True)
                self.send_json_error(503, "Health check unavailable.")
            return

        # 0aa. API: Cookie Pool Health Heartbeat (operator-only)
        elif path == "/api/health/cookies":
            try:
                self.send_json_response(get_cookie_health_status())
            except Exception:
                logger.error("Cookie health check failed", exc_info=True)
                self.send_json_error(503, "Cookie health unavailable.")
            return

        # 0b. API: SponsorBlock Auto-Skip Segments
        elif path == "/api/sponsorblock":
            vid = params.get("id", [""])[0]
            try:
                VideoIDValidator(id=vid)
            except ValidationError:
                self.send_json_error(400, "Invalid YouTube video ID parameter format.")
                return
            segments = fetch_sponsorblock_segments(vid)
            self.send_json_response(segments)
            return

        # 0c. API: Smart Stream Token Refresh & Byte Resumption
        elif path == "/api/stream/refresh":
            vid = params.get("id", [""])[0]
            try:
                VideoIDValidator(id=vid)
            except ValidationError:
                self.send_json_error(400, "Invalid YouTube video ID parameter format.")
                return
            try:
                byte_offset = parse_query_int(
                    params,
                    "offset",
                    default=0,
                    min_value=0,
                    max_value=MAX_STREAM_OFFSET,
                )
            except InputValidationError as input_err:
                self.send_json_error(400, str(input_err))
                return
            try:
                refreshed = refresh_stream_token(vid, sys.modules[__name__], byte_offset=byte_offset)
                self.send_json_response(refreshed)
            except Exception as e:
                logger.error(f"Failed to refresh stream token for {vid}: {e}")
                self.send_json_error(500, "Stream token refresh failed.")
            return

        # 0d. API: Ultra-Low Latency Background Stream Pre-Warming
        elif path == "/api/stream/prewarm":
            vid = params.get("id", [""])[0]
            try:
                quality = parse_query_enum(
                    params, "quality", allowed=STREAM_QUALITIES, default="high"
                )
            except InputValidationError as input_err:
                self.send_json_error(400, str(input_err))
                return
            try:
                VideoIDValidator(id=vid)
            except ValidationError:
                self.send_json_error(400, "Invalid YouTube video ID parameter format.")
                return

            def _bg_prewarm():
                try:
                    # 1. Skip network if full track already exists on disk
                    if audio_disk_cache.find_cached_file(vid):
                        return
                    # 2. Resolve stream URL
                    stream_info = resolve_stream_url(vid, quality=quality)
                    stream_url = stream_info.get("stream_url")
                    # 3. Pre-fetch first 256 KiB Track Head chunk
                    if stream_url and not audio_disk_cache.get_head_chunk(vid):
                        head_req = requests.get(
                            stream_url,
                            headers={"User-Agent": USER_AGENT, "Range": "bytes=0-262143"},
                            timeout=6.0
                        )
                        if head_req.status_code in (200, 206) and len(head_req.content) > 1024:
                            audio_disk_cache.save_head_chunk(vid, head_req.content)
                except Exception as ex:
                    logger.debug(f"Prewarm background resolution for {vid}: {ex}")

            threading.Thread(target=_bg_prewarm, daemon=True).start()
            self.send_json_response({"prewarming": True, "id": vid})
            return

        # 0d. API: Party Jukebox Room State
        elif path == "/api/jukebox/room":
            code = params.get("code", ["PARTY1"])[0]
            guest_id = params.get("guest_id", [""])[0] or self.headers.get("X-Guest-ID")
            room = jukebox_manager.get_or_create_room(code)
            self.send_json_response(room.to_dict(guest_id=guest_id))
            return

        # 0e. API: Party Jukebox Native SVG QR Code
        elif path == "/api/jukebox/qr":
            code = params.get("code", ["PARTY1"])[0]
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,32}", code):
                self.send_json_error(400, "Invalid room code.")
                return
            target_url = params.get("url", [""])[0]
            if target_url:
                if not _is_allowed_http_url(target_url, max_length=MAX_QR_URL_LENGTH):
                    self.send_json_error(400, "Invalid QR target URL.")
                    return
            else:
                target_url = f"https://songbuddy-swart.vercel.app/#party={code}"
            svg_content = generate_qr_svg(target_url)
            self.send_response(200)
            self.send_header("Content-Type", "image/svg+xml; charset=utf-8")
            self.send_header("Cache-Control", "public, max-age=86400")
            self.end_headers()
            self.wfile.write(svg_content.encode("utf-8"))
            return

        # 0f. API: Resolve Expirable Public Share Link
        elif path == "/api/share/resolve":
            token = params.get("token", [""])[0]
            res = share_link_manager.resolve_token(token)
            status_code = 200 if res.get("valid") else (410 if res.get("status") == "expired" else 400)
            self.send_json_response(res, status=status_code)
            return

        # 0g. API: Buddy Feed / Friend Activity (Spotify buddy-feed.spa)
        elif path == "/api/social/buddy-feed":
            user = getattr(self, "current_user", None) or {}
            uid = user.get("sub")
            if not uid:
                self.send_auth_error("Authentication required for social buddy feed.")
                return
            try:
                limit = int(params.get("limit", ["20"])[0])
            except (ValueError, TypeError):
                limit = 20
            limit = max(1, min(100, limit))
            feed = buddy_feed_manager.get_feed(user_id=uid, limit=limit)
            stats = buddy_feed_manager.get_summary_stats(user_id=uid)
            self.send_json_response({
                "status": "success",
                "feed": feed,
                "stats": stats
            })
            return

        # 0h. API: Buddy Feed - 1-Click "Listen Along" Playback Sync
        elif path == "/api/social/sync":
            friend_id = params.get("friend_id", [""])[0]
            if not friend_id:
                self.send_json_error(400, "Missing 'friend_id' parameter.")
                return
            sync_data = buddy_feed_manager.get_listen_along(friend_id)
            if not sync_data:
                self.send_json_error(404, "Friend activity not found.")
                return
            self.send_json_response({
                "status": "success",
                "sync": sync_data
            })
            return

        # 0i. API: Buddy Feed - Privacy Setting Status
        elif path == "/api/social/privacy":
            user = getattr(self, "current_user", None) or {}
            uid = user.get("sub")
            if not uid:
                self.send_auth_error("Authentication required to read privacy settings.")
                return
            self.send_json_response({
                "status": "success",
                "private_session": buddy_feed_manager.is_private_session(uid)
            })
            return

        # 0j. API: Buddy Feed Real-Time SSE Stream (Spotify Dealer Push Protocol)
        elif path == "/api/social/buddy-feed/stream":
            user = getattr(self, "current_user", None) or {}
            uid = user.get("sub")
            if not uid:
                self.send_auth_error("Authentication required for social buddy feed.")
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache, no-transform")
            self.send_header("Connection", "keep-alive")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()

            initial_payload = json.dumps({
                "feed": buddy_feed_manager.get_feed(user_id=uid, limit=20),
                "stats": buddy_feed_manager.get_summary_stats(user_id=uid)
            })
            try:
                self.wfile.write(f"event: buddy_feed\ndata: {initial_payload}\n\n".encode("utf-8"))
                self.wfile.flush()
                # Send periodic heartbeat
                for _ in range(2):
                    time.sleep(1.0)
                    heartbeat = json.dumps({"type": "ping", "timestamp": time.time()})
                    self.wfile.write(f"event: heartbeat\ndata: {heartbeat}\n\n".encode("utf-8"))
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, Exception):
                pass
            return

        # 1. API: Trending / Featured Tracks
        elif path == "/api/trending":
            self.send_json_response(FEATURED_TRACKS)
            return

        # 2. API: Search
        elif path == "/api/search":
            q = params.get("q", [""])[0]
            try:
                limit_val = parse_query_int(
                    params, "limit", default=16, min_value=1, max_value=50
                )
                structured_flag = parse_query_bool(params, "structured", default=False)
                format_val = parse_query_enum(
                    params, "format", allowed=("spotify",), default=None
                )
            except InputValidationError as input_err:
                self.send_json_error(400, str(input_err))
                return
            structured = structured_flag or format_val == "spotify"
            try:
                validator = SearchQueryValidator(q=q, limit=limit_val)
                user = getattr(self, "current_user", None)
                user_id = user.get("sub") if user else None
                results = search_tracks(
                    validator.q,
                    limit=validator.limit,
                    structured=structured,
                    user_id=user_id,
                )
                self.send_json_response(results)
            except ValidationError as ve:
                self.send_json_error(400, f"Search validation error: {ve.errors()[0]['msg']}")
            except Exception as e:
                logger.error(f"Search failure for '{q}': {e}")
                self.send_json_error(500, "Search query processing failure.")
            return

        # 3. API: Automix Radio / Up Next Recommendations
        elif path == "/api/radio":
            vid = params.get("id", [""])[0]
            artist = params.get("artist", [""])[0]
            title = params.get("title", [""])[0]
            exclude_raw = params.get("exclude", [""])[0]
            exclude_ids = [x.strip() for x in exclude_raw.split(",") if x.strip()]
            try:
                validator = VideoIDValidator(id=vid)
                tracks = fetch_automix_radio(
                    validator.id,
                    seed_artist=artist,
                    seed_title=title,
                    exclude_ids=exclude_ids
                )
                self.send_json_response(tracks)
            except ValidationError:
                self.send_json_error(400, "Invalid YouTube video ID parameter format.")
            except Exception as e:
                logger.error(f"Radio failure for '{vid}': {e}")
                self.send_json_error(500, "Automix queue generation error.")
            return

        # 3b. API: Hybrid Recommendations (Spotify Acoustic + YouTube Fallback + Diversity Guard)
        elif path == "/api/recommendations":
            try:
                limit_val = parse_query_int(
                    params, "limit", default=10, min_value=1, max_value=25
                )
            except InputValidationError as input_err:
                self.send_json_error(400, str(input_err))
                return
            title_raw = params.get("title", [None])[0]
            if title_raw is None or not title_raw.strip():
                self.send_json_error(400, "Missing required title query parameter.")
                return
            title = title_raw.strip()

            artist = params.get("artist", [None])[0]
            exclude_param = params.get("exclude", [""])[0]
            exclude_ids = [e.strip() for e in exclude_param.split(",") if e.strip()]

            try:
                tracks = recommendation_engine.get_recommendations(
                    title=title, artist=artist, exclude_ids=exclude_ids, limit=limit_val
                )
                self.send_json_response({
                    "status": "success",
                    "count": len(tracks),
                    "results": tracks
                })
            except Exception as e:
                logger.error(f"Recommendation generation error for '{title}': {e}")
                self.send_json_error(500, "Failed to generate track recommendations.")
            return

        # 3c. API: Flagship Spotify-Modeled Daily Mixes (Sub-Taste Clustering)
        elif path == "/api/recommendations/daily-mixes":
            user = getattr(self, "current_user", None) or {}
            user_id = user.get("sub")
            if not user_id:
                self.send_auth_error("Authentication required for personalized mixes.")
                return
            try:
                mixes = recommendation_engine.get_daily_mixes(user_id=user_id)
                self.send_json_response({
                    "status": "success",
                    "user_id": user_id,
                    "count": len(mixes),
                    "mixes": mixes
                })
            except Exception as e:
                logger.error(f"Failed to generate daily mixes: {e}")
                self.send_json_error(500, "Failed to generate daily mixes.")
            return

        # 3d. API: Discover Weekly (High-Novelty Candidates via BaRT Contextual Bandit)
        elif path == "/api/recommendations/discover-weekly":
            user = getattr(self, "current_user", None) or {}
            user_id = user.get("sub")
            if not user_id:
                self.send_auth_error("Authentication required for personalized mixes.")
                return
            try:
                discover_data = recommendation_engine.get_discover_weekly(user_id=user_id)
                self.send_json_response({
                    "status": "success",
                    "user_id": user_id,
                    "discover_weekly": discover_data
                })
            except Exception as e:
                logger.error(f"Failed to generate discover weekly: {e}")
                self.send_json_error(500, "Failed to generate discover weekly.")
            return

        # 3e. API: Flagship Spotify-Modeled Dynamic Daylist (Dayparting Station)
        elif path == "/api/recommendations/daylist":
            user = getattr(self, "current_user", None) or {}
            user_id = user.get("sub")
            if not user_id:
                self.send_auth_error("Authentication required for personalized mixes.")
                return
            try:
                hour_val = parse_query_int(
                    params, "hour", default=None, min_value=0, max_value=23
                )
                day_val = parse_query_enum(
                    params, "day", allowed=WEEKDAYS, default=None
                )
            except InputValidationError as input_err:
                self.send_json_error(400, str(input_err))
                return
            try:
                daylist_data = recommendation_engine.get_daylist(
                    user_id=user_id, hour=hour_val, day_name=day_val
                )
                self.send_json_response({
                    "status": "success",
                    "user_id": user_id,
                    "daylist": daylist_data
                })
            except Exception as e:
                logger.error(f"Failed to generate daylist: {e}")
                self.send_json_error(500, "Failed to generate daylist.")
            return

        # 3f. API: Context & BaRT Bandit State
        elif path == "/api/recommendations/context":
            user = getattr(self, "current_user", None) or {}
            user_id = user.get("sub")
            if not user_id:
                self.send_auth_error("Authentication required for recommendation context.")
                return
            try:
                ctx_state = recommendation_engine.get_context_state(user_id=user_id)
                self.send_json_response({
                    "status": "success",
                    "user_id": user_id,
                    "context": ctx_state
                })
            except Exception as e:
                logger.error(f"Failed to get recommendation context: {e}")
                self.send_json_error(500, "Failed to get recommendation context.")
            return

        # 4. API: LRCLIB Synchronized Lyrics
        elif path == "/api/lyrics":
            title = params.get("track", params.get("title", [""]))[0]
            artist = params.get("artist", [""])[0]
            vid = params.get("id", [""])[0]
            try:
                duration = parse_query_float(
                    params, "duration", default=None, min_value=0, max_value=7200
                )
            except InputValidationError as input_err:
                self.send_json_error(400, str(input_err))
                return

            # Resolve artist if placeholder or generic
            if artist.lower().strip() in GENERIC_CHANNELS or not artist:
                if vid:
                    cached_stream = (
                        STREAM_CACHE.get(vid)
                        or STREAM_CACHE.get(f"{vid}_high")
                        or STREAM_CACHE.get(f"{vid}_auto")
                        or STREAM_CACHE.get(f"{vid}_low")
                        or STREAM_CACHE.get((vid, "high"))
                        or STREAM_CACHE.get((vid, "medium"))
                    )
                    if cached_stream and isinstance(cached_stream, dict):
                        c_art = cached_stream.get("artist", "")
                        if c_art and c_art.lower().strip() not in GENERIC_CHANNELS:
                            artist = c_art
                if (artist.lower().strip() in GENERIC_CHANNELS or not artist) and "la la la" in title.lower():
                    artist = "SickLot"

            try:
                validator = LyricsQueryValidator(title=title, artist=artist, duration=duration)
                lyrics = fetch_lyrics(validator.title, validator.artist, validator.duration)
                self.send_json_response(lyrics)
            except ValidationError as ve:
                self.send_json_error(400, f"Lyrics validation error: {ve.errors()[0]['msg']}")
            except Exception as e:
                logger.error(f"Lyrics resolution failure for '{title}': {e}")
                self.send_json_error(500, "Lyrics retrieval failure.")
            return

        # 4a. API: Real-Time Timeline & Lyrics SSE Stream (Server-Sent Events)
        elif path == "/api/lyrics/sse":
            title = params.get("track", params.get("title", [""]))[0]
            artist = params.get("artist", [""])[0]
            vid = params.get("id", [""])[0]
            try:
                duration = parse_query_float(
                    params, "duration", default=None, min_value=0, max_value=7200
                )
            except InputValidationError as input_err:
                self.send_json_error(400, str(input_err))
                return

            # Resolve artist if placeholder or generic
            if artist.lower().strip() in GENERIC_CHANNELS or not artist:
                if vid:
                    cached_stream = (
                        STREAM_CACHE.get(vid)
                        or STREAM_CACHE.get(f"{vid}_high")
                        or STREAM_CACHE.get(f"{vid}_auto")
                        or STREAM_CACHE.get(f"{vid}_low")
                        or STREAM_CACHE.get((vid, "high"))
                        or STREAM_CACHE.get((vid, "medium"))
                    )
                    if cached_stream and isinstance(cached_stream, dict):
                        c_art = cached_stream.get("artist", "")
                        if c_art and c_art.lower().strip() not in GENERIC_CHANNELS:
                            artist = c_art
                if (artist.lower().strip() in GENERIC_CHANNELS or not artist) and "la la la" in title.lower():
                    artist = "SickLot"

            try:
                validator = LyricsQueryValidator(title=title, artist=artist, duration=duration)
                lyrics = fetch_lyrics(validator.title, validator.artist, validator.duration)
                cues = parse_lrc_to_cues(lyrics.get("syncedLyrics"))

                self.close_connection = True
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache, no-transform")
                self.end_headers()

                # Event 1: Manifest with metadata and millisecond cues
                init_payload = json.dumps({
                    "title": validator.title,
                    "artist": validator.artist if validator.artist.lower().strip() not in GENERIC_CHANNELS else "SickLot",
                    "instrumental": lyrics.get("instrumental", False),
                    "total_cues": len(cues),
                    "cues": cues
                })
                self.wfile.write(f"event: manifest\ndata: {init_payload}\n\n".encode("utf-8"))
                self.wfile.flush()

                # Event 2: Sync pulse
                sync_payload = json.dumps({
                    "status": "synchronized",
                    "cues_available": len(cues) > 0,
                    "mode": "realtime_sse"
                })
                self.wfile.write(f"event: sync\ndata: {sync_payload}\n\n".encode("utf-8"))
                self.wfile.flush()
            except ValidationError as ve:
                self.send_json_error(400, f"Lyrics validation error: {ve.errors()[0]['msg']}")
            except Exception as e:
                logger.error(f"SSE Lyrics stream failure for '{title}': {e}")
                self.send_json_error(500, "SSE lyrics stream error.")
            return

        # 4b. API: Dynamic Karaoke & Instrumental Analysis
        elif path == "/api/karaoke":
            title = params.get("track", params.get("title", [""]))[0]
            artist = params.get("artist", [""])[0]
            try:
                duration = parse_query_float(
                    params, "duration", default=None, min_value=0, max_value=7200
                )
            except InputValidationError as input_err:
                self.send_json_error(400, str(input_err))
                return

            try:
                validator = LyricsQueryValidator(title=title, artist=artist, duration=duration)
                profile = analyze_karaoke_profile(validator.title, validator.artist, validator.duration)
                self.send_json_response(profile)
            except ValidationError as ve:
                self.send_json_error(400, f"Karaoke validation error: {ve.errors()[0]['msg']}")
            except Exception as e:
                logger.error(f"Karaoke analysis failure for '{title}': {e}")
                self.send_json_error(500, "Karaoke profile generation failed.")
            return

        # 4b. API: Dynamic Thumbnail Accent Color Probe
        elif path == "/api/thumb_color":
            vid = params.get("id", [""])[0]
            thumb = params.get("url", [""])[0]
            try:
                validator = VideoIDValidator(id=vid)
            except ValidationError:
                self.send_json_error(400, "Invalid YouTube video ID parameter format.")
                return
            if thumb and not _is_allowed_thumbnail_url(thumb):
                self.send_json_error(400, "Invalid thumbnail URL.")
                return
            try:
                color = extract_thumbnail_color(validator.id, thumb or None)
                self.send_json_response(color)
            except Exception as e:
                logger.error(f"Thumb color failure for '{vid}': {e}")
                self.send_json_error(500, "Color extraction error.")
            return

        # 5. API: Direct In-Memory Audio Streaming Proxy
        elif path == "/api/stream":
            vid = params.get("id", [""])[0]
            try:
                quality = parse_query_enum(
                    params, "quality", allowed=STREAM_QUALITIES, default="high"
                )
                redirect_flag = parse_query_bool(
                    params, "redirect", default=bool(os.getenv("VERCEL"))
                )
            except InputValidationError as input_err:
                self.send_json_error(400, str(input_err))
                return

            try:
                VideoIDValidator(id=vid)
            except ValidationError:
                self.send_json_error(400, "Invalid YouTube video ID parameter.")
                return

            # Tier 1: Instant Local Audio Disk Cache (Spotify-style 0ms latency)
            cached_file = audio_disk_cache.find_cached_file(vid)
            if cached_file:
                file_path, content_type = cached_file
                self._serve_local_audio_file(file_path, content_type)
                return

            try:
                stream_info = resolve_stream_url(vid, quality=quality)
                stream_url = stream_info["stream_url"]
            except Exception as e:
                logger.error(f"Failed to resolve stream for {vid}: {e}")
                self.send_json_error(502, "Audio stream extraction failed.")
                return

            # Direct 307 redirect to Google Edge CDN for millisecond playback start and zero buffering delay
            # Triggered automatically on Vercel or when redirect requested, or when proxy not forced:
            if redirect_flag:
                if not _is_allowed_http_url(stream_url, max_length=4096):
                    self.send_json_error(502, "Audio stream extraction failed.")
                    return
                self.send_response(307)
                self.send_header("Location", stream_url)
                self.send_header("Cache-Control", "public, max-age=7200")
                self.end_headers()
                return

            req_headers = {"User-Agent": USER_AGENT}
            range_header = self.headers.get("Range")
            if range_header:
                req_headers["Range"] = range_header

            resp = None
            headers_sent = False
            temp_cache_path = None
            final_cache_path = None
            cache_file_handle = None
            try:
                max_retries = 1
                retry_count = 0
                while True:
                    resp = requests.get(stream_url, headers=req_headers, stream=True, timeout=(5.0, 20.0))
                    if resp.status_code == 403 and retry_count < max_retries:
                        resp.close()
                        retry_count += 1
                        STREAM_CACHE.pop(f"{vid}_{quality}", None)
                        try:
                            stream_info = resolve_stream_url(vid, quality=quality, force_refresh=True)
                            stream_url = stream_info["stream_url"]
                            continue
                        except Exception as ref_err:
                            logger.error(f"Failed to refresh CDN stream for {vid}: {ref_err}")
                            self.send_json_error(502, "Failed to refresh CDN stream.")
                            return
                    break

                self.send_response(resp.status_code)
                for header in ["Content-Type", "Content-Range", "Content-Length", "Accept-Ranges"]:
                    if header in resp.headers:
                        self.send_header(header, resp.headers[header])
                self.send_header("Cache-Control", "public, max-age=86400")
                self.end_headers()
                headers_sent = True

                # If streaming from beginning (no range or range starts at 0), capture to disk cache
                is_full_stream = (not range_header) or range_header.strip().startswith("bytes=0-")
                if is_full_stream and resp.status_code in (200, 206):
                    try:
                        temp_cache_path, final_cache_path = audio_disk_cache.get_cache_writer(vid)
                        cache_file_handle = open(temp_cache_path, "wb")
                    except Exception:
                        cache_file_handle = None

                head_captured = bytearray()
                for chunk in resp.iter_content(chunk_size=65536):
                    if chunk:
                        self.wfile.write(chunk)
                        if cache_file_handle:
                            try:
                                cache_file_handle.write(chunk)
                            except Exception:
                                pass
                        if len(head_captured) < 262144:
                            head_captured.extend(chunk[:262144 - len(head_captured)])

                if head_captured and not audio_disk_cache.get_head_chunk(vid):
                    audio_disk_cache.save_head_chunk(vid, bytes(head_captured))

                if cache_file_handle:
                    cache_file_handle.close()
                    cache_file_handle = None
                    if temp_cache_path and final_cache_path:
                        audio_disk_cache.finalize_cache_file(temp_cache_path, final_cache_path)
                return

            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                return
            except Exception as e:
                logger.error(f"Stream playback error for {vid}: {e}")
                if not headers_sent:
                    try:
                        self.send_json_error(500, "Streaming proxy error.")
                    except Exception:
                        pass
                return
            finally:
                if resp is not None:
                    resp.close()

        # 6. User Library: Custom Playlists
        elif path == "/api/user/playlists":
            user = getattr(self, "current_user", None) or {}
            uid = user.get("sub")
            if not uid:
                self.send_auth_error("Authentication required.")
                return
            playlists = library_store.get_user_playlists(uid)
            self.send_json_response(playlists)
            return

        # 7. User Library: Favorites
        elif path == "/api/user/favorites":
            user = getattr(self, "current_user", None) or {}
            uid = user.get("sub")
            if not uid:
                self.send_auth_error("Authentication required.")
                return
            favorites = library_store.get_user_favorites(uid)
            self.send_json_response(favorites)
            return

        # 8. User Library: Listening History
        elif path == "/api/user/history":
            user = getattr(self, "current_user", None) or {}
            uid = user.get("sub")
            if not uid:
                self.send_auth_error("Authentication required.")
                return
            history = library_store.get_user_history(uid)
            self.send_json_response(history)
            return

        # 9. User Library: Dynamic Smart Playlists ("On Repeat", "Recently Played", "Jump Back In")
        elif path == "/api/user/smart-playlists":
            user = getattr(self, "current_user", None) or {}
            uid = user.get("sub")
            if not uid:
                self.send_auth_error("Authentication required.")
                return
            smart = library_store.get_smart_playlists(uid)
            self.send_json_response(smart)
            return

        # 10. Fallback: Static Frontend Files
        super().do_GET()

def start_server(port: int = 8000, host: str = "127.0.0.1", use_ssl: bool = False):
    PUBLIC_DIR.mkdir(parents=True, exist_ok=True)
    server_address = (host, port)
    httpd = ThreadingHTTPServer(server_address, SongBuddyHandler)

    protocol = "http"
    if use_ssl:
        ssl_cert = os.getenv("SSL_CERT_PATH", "server-cert.pem")
        ssl_key = os.getenv("SSL_KEY_PATH", "server-key.pem")
        try:
            ssl_context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            ssl_context.load_cert_chain(certfile=ssl_cert, keyfile=ssl_key)
            httpd.socket = ssl_context.wrap_socket(httpd.socket, server_side=True)
            protocol = "https"
            logger.info(f"SSL/TLS enabled with certificate: {ssl_cert}")
        except FileNotFoundError:
            logger.error(f"SSL certificate files not found: {ssl_cert}, {ssl_key}. Reverting to HTTP.")
        except Exception as e:
            logger.error(f"SSL initialization failed: {e}. Reverting to HTTP.")

    if host == "0.0.0.0":
        logger.warning("[SECURITY WARNING] Server binding to 0.0.0.0 (all interfaces). Ensure reverse proxy & firewall isolation.")

    logger.info(f"SongBuddy Streaming Server listening at {protocol}://{host}:{port}/")
    logger.info(f"Serving static frontend from: {PUBLIC_DIR}")
    logger.info(f"Health check endpoint active at: {protocol}://{host}:{port}/api/health")

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        logger.info("Stopping SongBuddy Server...")
        httpd.server_close()
        RATE_LIMITER.stop()

if __name__ == "__main__":
    port = int(os.getenv("PORT", 8000))
    host = os.getenv("HOST", "127.0.0.1")
    use_ssl = os.getenv("USE_SSL", "false").lower() == "true"
    start_server(port=port, host=host, use_ssl=use_ssl)
