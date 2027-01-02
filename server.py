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
from concurrent.futures import ThreadPoolExecutor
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
    ENABLE_SECONDARY_PLAYBACK,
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
from importer import is_safe_import_url
from job_queue import (
    JobQueueError,
    JobQueueUnavailable,
    get_job_queue,
    is_valid_job_id,
    job_status_view,
)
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
from search_index import (
    LocalSearchIndex,
    ProviderRegistry,
    fetch_youtube_music_candidates,
    local_search_index,
    search_provider_registry,
)
from lyrics_engine import (
    lyrics_engine,
    parse_lrc as parse_lyrics_lrc,
    track_key as _lyrics_track_key,
)
from link_resolver import resolve_music_link, LinkResolveError
from buddy_feed import buddy_feed_manager
from kv_cache import kv_get_json, kv_set_json
import secondary_playback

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
    ("/api/secondary", ENABLE_SECONDARY_PLAYBACK),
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
OPERATOR_GET_ENDPOINTS = frozenset({
    "/api/health/detailed",
    "/api/health/cookies",
    "/api/jobs/failed",
})
CRON_SECRET_MIN_LENGTH = 32
MAX_STREAM_OFFSET = 10 ** 12


def _constant_time_secret_match(configured: str, provided: str) -> bool:
    """Constant-time secret comparison with a UTF-8 fallback for non-ASCII input."""
    try:
        return secrets.compare_digest(configured, provided)
    except TypeError:
        return secrets.compare_digest(configured.encode("utf-8"), provided.encode("utf-8"))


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


def _normalize_playlist_import_url(value: str) -> str:
    """Lower-cases scheme/host, drops fragments, and strips whitespace for dedupe keys."""
    candidate = value.strip()
    try:
        parsed = urllib.parse.urlsplit(candidate)
        host = (parsed.hostname or "").lower()
        port = parsed.port
    except ValueError:
        return candidate
    if not host or parsed.username is not None or parsed.password is not None:
        return candidate
    scheme = parsed.scheme.lower()
    default_port = (scheme == "http" and port == 80) or (scheme == "https" and port == 443)
    netloc = host
    if port and not default_port:
        netloc = f"{host}:{port}"
    return urllib.parse.urlunsplit((scheme, netloc, parsed.path, parsed.query, ""))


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
    "/api/resolve": "api_stream",
    "/api/secondary/status": "api_stream",
    "/api/secondary/resolve": "api_stream",
    "/api/secondary/stream": "api_stream",
    "/api/radio": "api_radio",
    "/api/lyrics": "api_lyrics",
    "/api/lyrics/sse": "api_lyrics",
    "/api/lyrics/prefetch": "api_lyrics",
    "/api/lyrics/settings": "api_lyrics",
    "/api/lyrics/search": "api_lyrics",
    "/api/lyrics/offset": "api_lyrics",
    "/api/lyrics/save": "api_lyrics",
    "/api/karaoke": "api_lyrics",
    "/api/link/resolve": "api_search",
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

# Public Invidious companion mirrors queried only when direct extraction fails. Serverless or
# datacenter egress IPs are challenged by YouTube ("Sign in to confirm you're not a bot") across
# InnerTube and every yt-dlp client, while a public companion resolves from its own egress IP.
# The Invidious JSON API (`/api/v1/videos`) rejects some hosted egress ranges with HTTP 403, but
# `/companion/latest_version?id=...&itag=...&local=true` answers with a 302 to the mirror's own
# proxied `/videoplayback` URL. `local=true` is required: the proxied URL is CORS-enabled and
# honours Range requests (206), so browsers and the Android WebView can stream it directly after
# /api/resolve or the /api/stream redirect.
INVIDIOUS_COMPANION_HOSTS = tuple(
    f"https://yt-comp{i}.chocolatemoo53.com" for i in range(1, 7)
)
_INVIDIOUS_FALLBACK_TIMEOUT = (3.0, 9.0)
_INVIDIOUS_FALLBACK_BUDGET = 12.0
_INVIDIOUS_OEMBED_URL = "https://www.youtube.com/oembed"
_INVIDIOUS_ITAG_KBPS = {139: 50, 140: 130, 141: 256, 249: 63, 250: 80, 251: 148}
_INVIDIOUS_QUALITY_ITAGS = {
    "low": (249, 250, 140),
    "medium": (251, 140),
    "auto": (251, 140),
    "high": (251, 140),
}


def _invidious_itag_candidates(quality: str) -> Tuple[int, ...]:
    """Ordered audio itags to ask the companion mirror for, best match first."""
    return _INVIDIOUS_QUALITY_ITAGS.get(
        str(quality or "high").strip().lower(), _INVIDIOUS_QUALITY_ITAGS["high"]
    )


def _parse_invidious_companion_location(
    location: str, requested_itag: int
) -> Optional[Dict[str, Any]]:
    """Validates a companion 302 Location and extracts stream metadata from its query string."""
    loc = (location or "").strip()
    if not _is_allowed_http_url(loc, max_length=4096):
        return None
    params = urllib.parse.parse_qs(urllib.parse.urlsplit(loc).query)

    def _first(name: str) -> str:
        values = params.get(name) or []
        return values[0] if values else ""

    try:
        itag = int(_first("itag")) if _first("itag") else int(requested_itag)
    except (TypeError, ValueError):
        itag = int(requested_itag)
    mime = _first("mime").strip().lower()
    if not mime:
        mime = "audio/webm" if itag in (249, 250, 251) else "audio/mp4"
    if not mime.startswith("audio/"):
        return None
    is_webm = "webm" in mime or "opus" in mime or itag in (249, 250, 251)
    ext = "webm" if is_webm else "m4a"
    acodec = "opus" if is_webm else "aac"
    try:
        content_length = int(float(_first("clen"))) or None
    except (TypeError, ValueError):
        content_length = None
    try:
        raw_duration = float(_first("dur"))
        duration_val = int(round(raw_duration)) if raw_duration > 0 else None
    except (TypeError, ValueError):
        duration_val = None
    return {
        "stream_url": loc,
        "duration": duration_val,
        "acodec": acodec,
        "abr": _INVIDIOUS_ITAG_KBPS.get(itag, 128),
        "ext": ext,
        "itag": itag,
        "content_length": content_length,
        "expires_at": _extract_url_expire_epoch(loc),
        "range_capable": True,
    }


def _fetch_invidious_oembed(video_id: str) -> Tuple[str, str]:
    """Looks up cleaned title/artist metadata via YouTube's public oEmbed endpoint."""
    raw_title = "Unknown Track"
    raw_author = "Unknown Artist"
    try:
        resp = HTTP_SESSION.get(
            _INVIDIOUS_OEMBED_URL,
            params={"url": f"https://www.youtube.com/watch?v={video_id}", "format": "json"},
            headers={"User-Agent": _DESKTOP_UA, "Accept": "application/json"},
            timeout=_INVIDIOUS_FALLBACK_TIMEOUT,
        )
        if resp.status_code == 200:
            data = resp.json()
            if isinstance(data, dict):
                raw_title = str(data.get("title") or raw_title)
                raw_author = str(data.get("author_name") or raw_author)
    except Exception as oembed_err:
        logger.info(
            f"Invidious fallback oEmbed lookup failed for {video_id}: "
            f"{type(oembed_err).__name__}: {oembed_err}"
        )
    return clean_track_title(raw_title, raw_author)


def resolve_stream_fallback(video_id: str, quality: str = "high") -> Optional[Dict[str, Any]]:
    """Secondary audio resolver for hosts where direct YouTube extraction is blocked.

    Asks public Invidious companion mirrors for ``latest_version`` with ``local=true``. A mirror
    answers with a 302 to its own proxied, Range-capable media URL; track metadata comes from
    YouTube's public oEmbed endpoint. Returns a stream-info dict shaped like
    :func:`resolve_stream_url`, or ``None`` when every mirror fails.
    """
    headers = {"User-Agent": _DESKTOP_UA}
    deadline = time.monotonic() + _INVIDIOUS_FALLBACK_BUDGET
    for itag in _invidious_itag_candidates(quality):
        for host in INVIDIOUS_COMPANION_HOSTS:
            if time.monotonic() >= deadline:
                return None
            base = str(host).rstrip("/")
            if not _is_allowed_http_url(base):
                continue
            try:
                resp = HTTP_SESSION.get(
                    f"{base}/companion/latest_version",
                    params={"id": video_id, "itag": str(itag), "local": "true"},
                    headers=headers,
                    timeout=_INVIDIOUS_FALLBACK_TIMEOUT,
                    allow_redirects=False,
                )
                location = resp.headers.get("Location") if getattr(resp, "headers", None) else None
                if resp.status_code not in (301, 302, 303, 307, 308) or not location:
                    logger.info(f"Invidious companion {base} itag {itag} returned HTTP {resp.status_code}")
                    continue
                media = _parse_invidious_companion_location(location, itag)
                if not media:
                    logger.info(f"Invidious companion {base} itag {itag} returned an unusable media redirect")
                    continue
                title, artist = _fetch_invidious_oembed(video_id)
                media.update({"title": title, "artist": artist, "source": "invidious_fallback"})
                logger.info(
                    f"Resolved audio via Invidious companion fallback {base} for {video_id}: "
                    f"itag={media['itag']} {media['ext']}/{media['acodec']} {media['abr']}kbps"
                )
                return media
            except Exception as fe:
                logger.info(f"Invidious companion {base} failed: {type(fe).__name__}: {fe}")
                continue
    return None


# ---------------------------------------------------------------------------
# Fast direct InnerTube player resolver (primary stream resolution path)
# ---------------------------------------------------------------------------
INNERTUBE_PLAYER_URL = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false"
_VISIONOS_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 "
    "(KHTML, like Gecko) Version/26.0 Safari/605.1.15"
)
_DESKTOP_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

# VISIONOS media URLs support arbitrary/open-ended ranges and full streaming
# (IOS/ANDROID URLs are silently capped at the first ~768 KiB by googlevideo).
# VISIONOS requires a visitorData token + cookies from a YouTube watch page;
# both are cached and reused across resolves for sub-second player lookups.
_INNERTUBE_CLIENTS = (
    {
        "name": "VISIONOS",
        "version": "1.02",
        "user_agent": _VISIONOS_UA,
        "client_id": "101",
        "extra": {
            "deviceMake": "Apple",
            "deviceModel": "RealityDevice17,1",
            "osName": "visionOS",
            "osVersion": "26.5.23O471",
        },
        "needs_visitor": True,
        "referer_origin": True,
    },
    {
        "name": "IOS",
        "version": "21.26.4",
        "user_agent": "com.google.ios.youtube/21.26.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
        "client_id": "5",
        "extra": {
            "deviceMake": "Apple",
            "deviceModel": "iPhone16,2",
            "osName": "iPhone",
            "osVersion": "18.3.2.22D82",
        },
    },
    {
        "name": "ANDROID",
        "version": "20.10.38",
        "user_agent": "com.google.android.youtube/20.10.38 (Linux; U; Android 14; en_US) gzip",
        "client_id": "3",
        "extra": {
            "androidSdkVersion": 34,
            "osName": "Android",
            "osVersion": "14",
        },
    },
)
_INNERTUBE_SESSION = requests.Session()
_INNERTUBE_SESSION.headers.update({"Accept": "application/json"})
_INNERTUBE_SESSION.headers.update({"Accept-Language": "en-US,en;q=0.9"})

_VISITOR_LOCK = threading.Lock()
_VISITOR_STATE: Dict[str, Any] = {"value": None, "ts": 0.0}
# googlevideo silently caps VISIONOS media URLs minted from an aged visitor session
# (first ~768 KiB streams, later ranges return 403), so recycle the identity frequently.
_VISITOR_TTL_SECONDS = 10 * 60


def _clear_visitor_session_locked() -> None:
    """Drops cached visitorData AND the cookie jar bound to it. Caller must hold _VISITOR_LOCK."""
    _VISITOR_STATE["value"] = None
    _VISITOR_STATE["ts"] = 0.0
    try:
        _INNERTUBE_SESSION.cookies.clear()
    except Exception:
        pass


def _rotate_youtube_visitor_session() -> Optional[str]:
    """Forces a brand-new YouTube visitor identity (fresh visitorData + fresh watch cookies)."""
    with _VISITOR_LOCK:
        _clear_visitor_session_locked()
    return _get_youtube_visitor_data(force_refresh=True)


def _get_youtube_visitor_data(force_refresh: bool = False) -> Optional[str]:
    """Returns a cached YouTube visitorData token (fetched via a watch page load).

    A forced refresh also clears the cookie jar first: reusing the old visitor cookies makes the
    watch page hand back the same (possibly degraded) visitor identity.
    """
    now = time.time()
    with _VISITOR_LOCK:
        if (
            not force_refresh
            and _VISITOR_STATE.get("value")
            and (now - float(_VISITOR_STATE.get("ts") or 0.0)) < _VISITOR_TTL_SECONDS
        ):
            return _VISITOR_STATE["value"]
        if force_refresh:
            _clear_visitor_session_locked()
        try:
            resp = _INNERTUBE_SESSION.get(
                "https://www.youtube.com/watch?v=kTJczUoc26U&hl=en",
                headers={
                    "User-Agent": _DESKTOP_UA,
                    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                    "Accept-Language": "en-US,en;q=0.9",
                },
                timeout=(5.0, 12.0),
            )
            if resp.status_code == 200:
                m = re.search(r'"VISITOR_DATA":\s*"([^"]+)"', resp.text) or re.search(
                    r'"visitorData":\s*"([^"]+)"', resp.text
                )
                if m:
                    _VISITOR_STATE["value"] = m.group(1)
                    _VISITOR_STATE["ts"] = now
                    return m.group(1)
        except Exception as e:
            logger.debug(f"visitorData fetch failed: {e}")
        return _VISITOR_STATE.get("value")


def _extract_url_expire_epoch(url: str) -> Optional[int]:
    """Extracts the `expire` epoch-seconds query param from a googlevideo URL."""
    try:
        qs = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
        raw = (qs.get("expire") or [None])[0]
        return int(raw) if raw and str(raw).isdigit() else None
    except Exception:
        return None


def _select_innertube_audio_format(formats: List[Dict[str, Any]], quality: str = "high") -> Optional[Dict[str, Any]]:
    """Selects the best direct-URL audio-only format from an InnerTube streamingData payload."""
    audio: List[Dict[str, Any]] = []
    for fmt in formats or []:
        if not isinstance(fmt, dict):
            continue
        mime = str(fmt.get("mimeType") or "").lower()
        url = fmt.get("url")
        if not mime.startswith("audio/") or not isinstance(url, str) or not url:
            continue
        if fmt.get("type") == "FORMAT_STREAM_TYPE_OTF":
            continue
        audio.append(fmt)
    if not audio:
        return None

    def _bitrate(f: Dict[str, Any]) -> int:
        try:
            return int(f.get("bitrate") or 0)
        except (TypeError, ValueError):
            return 0

    def _is_opus_webm(f: Dict[str, Any]) -> bool:
        mime = str(f.get("mimeType") or "").lower()
        return "webm" in mime or "opus" in mime or str(f.get("itag")) == "251"

    if quality == "low":
        # Prefer ~64 kbps WebM/Opus (itag 250) or lower; keep bandwidth small.
        audio.sort(key=lambda f: (
            0 if _is_opus_webm(f) else 1,
            abs(_bitrate(f) - 64000),
            _bitrate(f),
        ))
        return audio[0]
    if quality == "high":
        # Prefer WebM/Opus (itag 251 ~138 kbps) over AAC; highest bitrate wins within each family.
        audio.sort(key=lambda f: (
            0 if _is_opus_webm(f) else 1,
            -_bitrate(f),
        ))
        return audio[0]
    # auto / medium: highest bitrate available, WebM/Opus first on ties
    audio.sort(key=lambda f: (-_bitrate(f), 0 if _is_opus_webm(f) else 1))
    return audio[0]


def _innertube_player_request(client: Dict[str, Any], video_id: str) -> Optional[Dict[str, Any]]:
    """Single InnerTube player call for one client definition. Returns parsed JSON or None."""
    visitor = _get_youtube_visitor_data() if client.get("needs_visitor") else None
    client_ctx = {
        "clientName": client["name"],
        "clientVersion": client["version"],
        "userAgent": client["user_agent"],
        "hl": "en",
        "gl": "US",
        **client["extra"],
    }
    if visitor:
        client_ctx["visitorData"] = visitor
    payload = {
        "context": {"client": client_ctx},
        "videoId": video_id,
        "contentCheckOk": True,
        "racyCheckOk": True,
    }
    headers = {
        "Content-Type": "application/json",
        "User-Agent": client["user_agent"],
        "X-YouTube-Client-Name": client["client_id"],
        "X-YouTube-Client-Version": client["version"],
        "Accept-Language": "en-US,en;q=0.9",
    }
    if client.get("referer_origin"):
        headers["Origin"] = "https://www.youtube.com"
        headers["Referer"] = f"https://www.youtube.com/watch?v={video_id}"
    if visitor:
        headers["X-Goog-Visitor-Id"] = visitor
    try:
        resp = _INNERTUBE_SESSION.post(
            INNERTUBE_PLAYER_URL, json=payload, headers=headers, timeout=(4.0, 10.0)
        )
    except requests.RequestException as e:
        logger.debug(f"InnerTube {client['name']} network error for {video_id}: {e}")
        return None
    if resp.status_code != 200:
        logger.debug(f"InnerTube {client['name']} HTTP {resp.status_code} for {video_id}")
        return None
    try:
        return resp.json()
    except ValueError:
        return None


def _innertube_result_from_data(
    data: Dict[str, Any], client: Dict[str, Any], video_id: str, quality: str
) -> Optional[Dict[str, Any]]:
    playability = data.get("playabilityStatus") or {}
    status = str(playability.get("status") or "")
    if status and status not in ("OK", "LIVE_STREAM_OFFLINE"):
        logger.debug(
            f"InnerTube {client['name']} playability={status} for {video_id}: "
            f"{str(playability.get('reason') or '')[:80]}"
        )
        return None
    streaming = data.get("streamingData") or {}
    formats = list(streaming.get("adaptiveFormats") or []) + list(streaming.get("formats") or [])
    best = _select_innertube_audio_format(formats, quality=quality)
    if not best:
        return None
    mime = str(best.get("mimeType") or "").lower()
    ext = "webm" if "webm" in mime else "m4a"
    acodec = "opus" if ("opus" in mime or "webm" in mime) else "aac"
    try:
        abr_kbps = int(round(int(best.get("bitrate") or 0) / 1000))
    except (TypeError, ValueError):
        abr_kbps = 128
    try:
        content_length = int(best.get("contentLength") or 0) or None
    except (TypeError, ValueError):
        content_length = None
    details = data.get("videoDetails") or {}
    raw_title = details.get("title") or "Unknown Track"
    raw_author = details.get("author") or "Unknown Artist"
    cleaned_title, cleaned_artist = clean_track_title(raw_title, raw_author)
    try:
        duration_val = int(details.get("lengthSeconds") or 0) or None
    except (TypeError, ValueError):
        duration_val = None
    stream_url = best["url"]
    logger.info(
        f"Resolved audio via InnerTube {client['name']} for {video_id}: "
        f"itag={best.get('itag')} {ext}/{acodec} {abr_kbps}kbps"
    )
    return {
        "stream_url": stream_url,
        "title": cleaned_title,
        "artist": cleaned_artist,
        "duration": duration_val,
        "acodec": acodec,
        "abr": abr_kbps or 128,
        "ext": ext,
        "itag": best.get("itag"),
        "content_length": content_length,
        "source": f"innertube_{client['name'].lower()}",
        "expires_at": _extract_url_expire_epoch(stream_url),
        "range_capable": client["name"] == "VISIONOS",
    }


def resolve_stream_innertube(
    video_id: str, quality: str = "high", rotate_visitor: bool = False
) -> Optional[Dict[str, Any]]:
    """Resolves a direct audio stream URL via InnerTube (VISIONOS first: full range support).

    `rotate_visitor=True` discards the cached VISIONOS visitorData + cookies before resolving.
    Forced refreshes must rotate: reusing a degraded visitor session mints another CDN-capped URL.
    """
    if rotate_visitor:
        _rotate_youtube_visitor_session()
    for client in _INNERTUBE_CLIENTS:
        try:
            data = _innertube_player_request(client, video_id)
            # VISIONOS tokens occasionally expire/challenge: rotate visitor + cookies once and retry.
            if client.get("needs_visitor") and (
                not data
                or str((data.get("playabilityStatus") or {}).get("status") or "") in ("LOGIN_REQUIRED", "ERROR")
            ):
                _rotate_youtube_visitor_session()
                data = _innertube_player_request(client, video_id)
            if not data:
                continue
            result = _innertube_result_from_data(data, client, video_id, quality)
            if result:
                return result
        except Exception as e:
            logger.debug(f"InnerTube {client['name']} resolver failed for {video_id}: {e}")
            continue
    return None


def _parse_content_range(value: Optional[str]) -> Optional[Tuple[int, int, Optional[int]]]:
    """Parses a Content-Range header (`bytes start-end/total`) into (start, end, total)."""
    if not value:
        return None
    m = re.match(r"^\s*bytes\s+(\d+)-(\d+)/(\d+|\*)\s*$", str(value), re.IGNORECASE)
    if not m:
        return None
    try:
        start = int(m.group(1))
        end = int(m.group(2))
        total = None if m.group(3) == "*" else int(m.group(3))
    except (TypeError, ValueError):
        return None
    if end < start:
        return None
    return start, end, total


def _range_is_open_from_zero(range_header: Optional[str]) -> bool:
    """True when the request either has no Range or asks for `bytes=0-` (unbounded)."""
    if not range_header:
        return True
    m = re.match(r"^\s*bytes=(\d+)-(\d*)\s*$", str(range_header).strip(), re.IGNORECASE)
    return bool(m and m.group(1) == "0" and not m.group(2))


def _response_is_complete_audio(range_header: Optional[str], status_code: int, resp_headers: Any) -> bool:
    """Returns True only when the upstream response carries the complete audio file (not a bounded slice)."""
    if status_code == 200:
        # Whole representation (upstream ignored/never saw Range). Safe to cache when not a bounded request.
        return not range_header or _range_is_open_from_zero(range_header)
    if status_code != 206:
        return False
    if not _range_is_open_from_zero(range_header):
        return False
    content_range = _parse_content_range(resp_headers.get("Content-Range"))
    if content_range is None:
        # No Content-Range: trust only an explicit unbounded bytes=0- request.
        return bool(range_header)
    start, end, total = content_range
    if start != 0:
        return False
    if total is not None:
        return end == total - 1
    cl = resp_headers.get("Content-Length")
    return bool(cl and str(cl).strip().isdigit() and int(str(cl).strip()) == (end - start + 1))


def _ytdlp_js_runtime_opts() -> Dict[str, Any]:
    """Enables yt-dlp's JS challenge solver when a Node.js runtime is installed."""
    node_path = shutil.which("node")
    if not node_path:
        return {}
    return {"js_runtimes": {"node": {"path": node_path}}}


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
            # Operator escape hatch (also used to verify the hosted fallback path): when
            # FORCE_INVIDIOUS_FALLBACK is truthy, resolve through the Invidious proxy first,
            # skipping InnerTube/yt-dlp. Falls through to the normal ladder if the proxy fails.
            if str(os.getenv("FORCE_INVIDIOUS_FALLBACK", "")).strip().lower() in ("1", "true", "yes", "on"):
                try:
                    forced_info = resolve_stream_fallback(video_id, quality=quality)
                except Exception as forced_err:
                    logger.warning(f"Forced Invidious fallback failed for {video_id}: {forced_err}")
                    forced_info = None
                if forced_info:
                    STREAM_CACHE.set(cache_key, forced_info)
                    return forced_info

            # Primary: Fast direct InnerTube player API (IOS/ANDROID clients, cookie-free, ~2s cold).
            try:
                innertube_info = resolve_stream_innertube(
                    video_id, quality=quality, rotate_visitor=force_refresh
                )
                if innertube_info:
                    STREAM_CACHE.set(cache_key, innertube_info)
                    cookie_pool_manager.report_success()
                    return innertube_info
            except Exception as it_err:
                logger.warning(f"InnerTube primary resolver failed for {video_id}: {it_err}")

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

            # Hosted/serverless fast path: datacenter egress IPs are bot-checked by YouTube for
            # every yt-dlp client, so try the Invidious proxy before burning the 30 s function
            # budget on guaranteed failures. Self-hosted deployments keep yt-dlp as the second
            # tier (residential IPs often succeed) and reach the proxy only after it fails.
            hosted = bool(os.getenv("VERCEL"))
            if hosted:
                try:
                    info = resolve_stream_fallback(video_id, quality=quality)
                except Exception as fb_err:
                    logger.warning(f"Invidious fallback failed for {video_id}: {fb_err}")
                if info:
                    STREAM_CACHE.set(cache_key, info)
                    return info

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
                            'player_client': ['visionos', 'android', 'ios', 'web_safari'],
                            'skip': ['dash', 'hls', 'translated_subs', 'comments']
                        }
                    },
                    **_ytdlp_js_runtime_opts(),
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
                        },
                        **_ytdlp_js_runtime_opts(),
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
                        **_ytdlp_js_runtime_opts(),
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

            # Attempt 4: Invidious proxy fallback (already tried above on serverless hosts)
            if not info and not hosted:
                logger.warning(f"All yt-dlp tiers failed for {video_id}. Attempting Invidious fallback...")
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

            try:
                ytdlp_size = int(info.get("filesize") or info.get("filesize_approx") or 0) or None
            except (TypeError, ValueError):
                ytdlp_size = None
            result = {
                "stream_url": stream_url,
                "title": cleaned_title,
                "artist": cleaned_artist,
                "duration": info.get("duration"),
                "acodec": info.get("acodec", "aac"),
                "abr": info.get("abr", 128),
                "ext": info.get("ext", "m4a"),
                "content_length": ytdlp_size,
                "source": "ytdlp",
                "expires_at": _extract_url_expire_epoch(stream_url),
            }
            STREAM_CACHE.set(cache_key, result)
            return result
    finally:
        vlock.release()


# ---------------------------------------------------------------------------
# Background full-track downloader / prewarmer (feeds the validated disk cache)
# ---------------------------------------------------------------------------
PREWARM_LOCK = threading.Lock()
PREWARM_INFLIGHT: set = set()
PREWARM_HEAD_BYTES = 262144
PREWARM_SEMAPHORE = threading.Semaphore(2)


class _ChunkFetcher:
    """Fetches bounded byte ranges of a stream URL with single-refresh recovery on 401/403/410."""

    def __init__(self, video_id: str, quality: str, stream_info: Dict[str, Any]):
        self.video_id = video_id
        self.quality = quality
        self.stream_info = dict(stream_info or {})
        self.url = self.stream_info.get("stream_url")
        self._refresh_lock = threading.Lock()
        self._refreshed = False
        self.refresh_count = 0
        self.max_refreshes = 2
        self.saw_whole_response = False

    def refresh(self) -> bool:
        with self._refresh_lock:
            if self.refresh_count >= self.max_refreshes:
                return False
            self.refresh_count += 1
            self._refreshed = True
            try:
                STREAM_CACHE.pop(f"{self.video_id}_{self.quality}", None)
                fresh = resolve_stream_url(self.video_id, quality=self.quality, force_refresh=True)
            except Exception as e:
                logger.debug(f"Chunk fetcher refresh failed for {self.video_id}: {e}")
                return False
            new_url = fresh.get("stream_url") if isinstance(fresh, dict) else None
            if isinstance(new_url, str) and _is_allowed_http_url(new_url, max_length=8192):
                self.url = new_url
                self.stream_info = dict(fresh)
                return True
            return False

    def fetch_chunk(self, start: int, end: int, max_attempts: int = 9) -> bytes:
        """Returns bytes for [start, end]. Retries with exponential backoff on CDN throttle/403.

        googlevideo applies a temporary (~10-30s) per-IP 403 throttle if too many range requests
        arrive in a burst. A single refreshed URL is tried first, then we wait out the throttle.
        """
        want = end - start + 1
        backoff = 1.0
        last_status = 0
        for attempt in range(max_attempts):
            if not isinstance(self.url, str) or not self.url:
                raise RuntimeError("missing stream url")
            try:
                r = MEDIA_HTTP.get(
                    self.url,
                    headers=_media_upstream_headers(self.stream_info, f"bytes={start}-{end}"),
                    stream=True,
                    timeout=(6.0, 30.0),
                )
            except requests.RequestException as exc:
                logger.debug(f"Chunk fetch network error for {self.video_id} ({start}-{end}): {exc}")
                if attempt < max_attempts - 1:
                    time.sleep(min(backoff, 4.0))
                    backoff = min(backoff * 1.5, 6.0)
                    continue
                raise RuntimeError(f"chunk fetch network error: {exc}") from exc
            try:
                last_status = r.status_code
                if r.status_code == 206:
                    data = r.content
                    cr = _parse_content_range(r.headers.get("Content-Range"))
                    if cr is not None:
                        crs, cre, _crt = cr
                        if crs <= start < crs + len(data):
                            data = data[start - crs:]
                        elif crs != start:
                            data = b""
                    if data:
                        return data[:want]
                elif r.status_code == 200:
                    # Upstream ignored Range and sent the whole representation.
                    data = r.content
                    self.saw_whole_response = True
                    return data[start: end + 1]
                elif r.status_code in (401, 403, 410):
                    if not self._refreshed and self.refresh():
                        continue
                    if attempt < max_attempts - 1:
                        wait = min(backoff, 8.0)
                        logger.info(
                            f"CDN throttled chunk {start}-{end} for {self.video_id} "
                            f"(HTTP {r.status_code}); backing off {wait:.1f}s"
                        )
                        time.sleep(wait)
                        backoff = min(backoff * 1.6, 12.0)
                        continue
                    raise RuntimeError(f"upstream HTTP {r.status_code}")
                elif r.status_code in (429, 500, 502, 503, 504):
                    if attempt < max_attempts - 1:
                        time.sleep(min(backoff, 4.0))
                        backoff = min(backoff * 1.5, 6.0)
                        continue
                else:
                    raise RuntimeError(f"upstream HTTP {r.status_code}")
            finally:
                r.close()
        raise RuntimeError(f"chunk fetch failed after retries (HTTP {last_status})")


def _download_full_audio_to_cache(video_id: str, quality: str, stream_info: Dict[str, Any]) -> bool:
    """Downloads a COMPLETE track to the validated disk cache via a single resumable stream.

    Prefers one open-ended Range (`bytes=<offset>-`) GET on the pooled keep-alive session, which
    streams a full ~3 MB track in a few seconds. Premature EOF / stale URL / CDN throttle is handled
    by resuming from the last written byte, refreshing the media URL when needed.
    """
    if not isinstance(stream_info, dict):
        return False
    stream_url = stream_info.get("stream_url")
    if not isinstance(stream_url, str) or not _is_allowed_http_url(stream_url, max_length=8192):
        return False
    try:
        total = int(stream_info.get("content_length") or stream_info.get("filesize") or 0)
    except (TypeError, ValueError):
        total = 0
    ext = str(stream_info.get("ext") or "webm").lower()
    if ext not in ("webm", "m4a", "mp3"):
        ext = "webm"
    temp_p, final_p = audio_disk_cache.get_cache_writer(video_id, ext=ext, quality=quality)
    fetcher = _ChunkFetcher(video_id, quality, stream_info)
    source = stream_info.get("source", "prewarm")
    try:
        head = bytearray()
        written = 0
        raw_ctype = ""
        total_start = time.time()
        deadline = total_start + 300.0
        with open(temp_p, "wb") as fh:
            failures = 0
            while True:
                if total > 0 and written >= total:
                    break
                if time.time() > deadline:
                    raise RuntimeError("download timed out")
                rng = f"bytes={written}-" if written > 0 else "bytes=0-"
                try:
                    resp = MEDIA_HTTP.get(
                        fetcher.url,
                        headers=_media_upstream_headers(fetcher.stream_info, rng),
                        stream=True,
                        timeout=(8.0, 40.0),
                    )
                except requests.RequestException as exc:
                    failures += 1
                    if failures > 8:
                        raise RuntimeError(f"network error: {exc}") from exc
                    time.sleep(min(0.6 * failures, 4.0))
                    continue
                try:
                    status = resp.status_code
                    if status in (401, 403, 410):
                        if fetcher.refresh():
                            continue
                        failures += 1
                        if failures > 5:
                            raise RuntimeError(f"upstream HTTP {status}")
                        wait = min(1.0 * failures, 5.0)
                        logger.info(f"Prewarm {video_id} got HTTP {status}; retrying in {wait:.1f}s")
                        time.sleep(wait)
                        continue
                    if status in (429, 500, 502, 503, 504):
                        failures += 1
                        if failures > 8:
                            raise RuntimeError(f"upstream HTTP {status}")
                        time.sleep(min(0.8 * failures, 5.0))
                        continue
                    if status == 206:
                        cr = _parse_content_range(resp.headers.get("Content-Range"))
                        if not cr:
                            raise RuntimeError("upstream 206 without valid Content-Range")
                        crs, cre, crt = cr
                        if crt is not None and total <= 0:
                            total = crt
                        if crs > written:
                            raise RuntimeError(f"unexpected range start {crs} > {written}")
                        skip = written - crs
                        remainder = cre - crs + 1 - skip
                        if remainder <= 0:
                            failures += 1
                            if failures > 6:
                                raise RuntimeError("upstream returned an exhausted range")
                            time.sleep(0.4)
                            continue
                    elif status == 200:
                        # Whole representation: accept only if it starts at byte 0.
                        skip = written
                        remainder = None
                    else:
                        raise RuntimeError(f"upstream HTTP {status}")

                    if not raw_ctype:
                        raw_ctype = resp.headers.get("Content-Type") or ""
                        base_ctype = raw_ctype.split(";")[0].strip().lower()
                        if base_ctype and not base_ctype.startswith(("audio/", "video/")) and base_ctype not in (
                            "application/octet-stream", "binary/octet-stream"
                        ):
                            raise RuntimeError(f"non-audio content-type '{raw_ctype}'")
                        if total <= 0 and status == 200:
                            cl_hdr = (resp.headers.get("Content-Length") or "").strip()
                            if cl_hdr.isdigit():
                                total = int(cl_hdr)

                    progressed = False
                    skip_left = skip
                    buf = bytearray()
                    while True:
                        if total > 0 and written >= total:
                            break
                        if remainder is not None and remainder <= 0:
                            break
                        want = 65536
                        if remainder is not None:
                            want = min(want, remainder)
                        if total > 0:
                            want = min(want, max(1, total - written))
                        if skip_left > 0:
                            discard = resp.raw.read(min(65536, skip_left))
                            if not discard:
                                break
                            skip_left -= len(discard)
                            continue
                        part = resp.raw.read(want)
                        if not part:
                            break
                        fh.write(part)
                        written += len(part)
                        progressed = True
                        if remainder is not None:
                            remainder -= len(part)
                        if len(head) < PREWARM_HEAD_BYTES:
                            buf.extend(part[: PREWARM_HEAD_BYTES - len(head) - len(buf)])
                    if buf:
                        head.extend(buf)

                    if progressed:
                        failures = 0
                        if total > 0 and written >= total:
                            break
                        if status == 200 and remainder is None:
                            # Unknown-length whole body: EOF means done unless Content-Length disagrees.
                            break
                        if remainder is None and status == 206:
                            break
                        if remainder is not None and remainder <= 0:
                            continue
                    # No progress: count a failure and retry/resume.
                    failures += 1
                    if failures > 8:
                        raise RuntimeError("download stalled without progress")
                    time.sleep(min(0.5 * failures, 3.0))
                finally:
                    try:
                        resp.close()
                    except Exception:
                        pass
        if written <= audio_disk_cache.MIN_FINALIZE_BYTES or (total > 0 and written != total):
            audio_disk_cache.discard_cache_file(temp_p)
            return False
        ctype = audio_disk_cache.content_type_for_ext(ext)
        if raw_ctype and raw_ctype.split(";")[0].strip().lower().startswith("audio/"):
            ctype = raw_ctype.strip()
        meta: Dict[str, Any] = {
            "video_id": video_id,
            "quality": quality,
            "source": source,
            "content_type": ctype,
            "ext": ext,
        }
        if fetcher.stream_info.get("abr"):
            meta["abr"] = fetcher.stream_info.get("abr")
        audio_disk_cache.finalize_cache_file(temp_p, final_p, meta=meta)
        if not final_p.exists():
            return False
        if head and not audio_disk_cache.get_head_chunk(video_id):
            audio_disk_cache.save_head_chunk(video_id, bytes(head))
        logger.info(
            f"Prewarmed full audio cache for {video_id} ({written} bytes, {ext}) in "
            f"{time.time() - total_start:.1f}s"
        )
        return True
    except Exception as e:
        audio_disk_cache.discard_cache_file(temp_p)
        logger.info(f"Full audio prewarm download failed for {video_id}: {e}")
        return False


def _download_with_ytdlp(video_id: str, quality: str = "high") -> bool:
    """Last-resort prewarm path: let yt-dlp (with Node JS runtime) download straight to the cache."""
    if quality == "low":
        audio_fmt = "bestaudio[ext=webm][abr<=80]/250/249/bestaudio[ext=webm]/bestaudio"
    elif quality == "high":
        audio_fmt = "bestaudio[ext=webm][abr>=128]/251/bestaudio[ext=webm]/bestaudio[ext=m4a]/140/bestaudio/best"
    else:
        audio_fmt = "bestaudio[ext=webm]/251/250/249/bestaudio[ext=m4a]/140/bestaudio/best"
    temp_p, final_p = audio_disk_cache.get_cache_writer(video_id, ext="webm", quality=quality)
    for p in temp_p.parent.glob(temp_p.name + ".*"):
        try:
            p.unlink()
        except Exception:
            pass
    opts = {
        "format": audio_fmt,
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "socket_timeout": 30,
        "retries": 2,
        "outtmpl": str(temp_p) + ".%(ext)s",
        "youtube_include_dash_manifest": False,
        "youtube_include_hls_manifest": False,
        **_ytdlp_js_runtime_opts(),
    }
    proxy_url = os.getenv("YOUTUBE_PROXY") or os.getenv("HTTP_PROXY")
    if proxy_url:
        opts["proxy"] = proxy_url
    downloaded: Optional[Path] = None
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=True)
        candidates = sorted(temp_p.parent.glob(temp_p.name + ".*"))
        downloaded = next(
            (p for p in candidates if p.suffix.lower() in (".webm", ".m4a", ".mp3", ".opus", ".ogg")),
            None,
        )
        if downloaded is None or downloaded.stat().st_size <= audio_disk_cache.MIN_FINALIZE_BYTES:
            return False
        ext = downloaded.suffix.lower().lstrip(".")
        if ext not in ("webm", "m4a", "mp3"):
            ext = "webm"
        meta = {
            "video_id": video_id,
            "quality": quality,
            "source": "ytdlp_prewarm",
            "content_type": audio_disk_cache.content_type_for_ext(ext),
            "ext": ext,
            "complete": True,
            "size": downloaded.stat().st_size,
        }
        audio_disk_cache.finalize_cache_file(downloaded, final_p, meta=meta)
        if final_p.exists():
            logger.info(f"Prewarmed full audio cache for {video_id} via yt-dlp ({downloaded.stat().st_size} bytes)")
            return True
        return False
    except Exception as e:
        logger.info(f"yt-dlp prewarm fallback failed for {video_id}: {str(e)[:180]}")
        return False
    finally:
        for p in temp_p.parent.glob(temp_p.name + ".*"):
            try:
                p.unlink()
            except Exception:
                pass
        try:
            temp_p.unlink()
        except Exception:
            pass


def prewarm_audio_to_cache(video_id: str, quality: str = "high") -> bool:
    """Resolves and fully downloads a track to the validated disk cache. Deduplicates in-flight work."""
    key = f"{video_id}_{quality}"
    with PREWARM_LOCK:
        if key in PREWARM_INFLIGHT:
            return False
        PREWARM_INFLIGHT.add(key)
    try:
        if audio_disk_cache.find_cached_file(video_id, quality=quality):
            return True
        with PREWARM_SEMAPHORE:
            if audio_disk_cache.find_cached_file(video_id, quality=quality):
                return True
            for attempt in range(2):
                try:
                    if attempt == 0:
                        stream_info = resolve_stream_url(video_id, quality=quality)
                    else:
                        STREAM_CACHE.pop(f"{video_id}_{quality}", None)
                        stream_info = resolve_stream_url(video_id, quality=quality, force_refresh=True)
                except Exception as e:
                    logger.debug(f"Prewarm resolve attempt {attempt + 1} failed for {video_id}: {e}")
                    continue
                if not stream_info or not stream_info.get("stream_url"):
                    continue
                if _download_full_audio_to_cache(video_id, quality, stream_info):
                    return True
            # Last resort: yt-dlp's own downloader (Node JS runtime enabled) writing straight to cache.
            return _download_with_ytdlp(video_id, quality=quality)
    finally:
        with PREWARM_LOCK:
            PREWARM_INFLIGHT.discard(key)


# ---------------------------------------------------------------------------
# Chunked audio relay for direct googlevideo CDN URLs
# ---------------------------------------------------------------------------
UPSTREAM_CHUNK_SIZE = 256 * 1024

# Shared pooled HTTP client for googlevideo range reads (keep-alive reuse across chunks & requests).
MEDIA_HTTP = requests.Session()
_MEDIA_ADAPTER = requests.adapters.HTTPAdapter(pool_connections=8, pool_maxsize=24, max_retries=0)
MEDIA_HTTP.mount("https://", _MEDIA_ADAPTER)
MEDIA_HTTP.mount("http://", _MEDIA_ADAPTER)
MEDIA_HTTP.headers.update({"Accept-Encoding": "identity"})


def _media_upstream_headers(stream_info: Optional[Dict[str, Any]], range_value: str) -> Dict[str, str]:
    """Request headers for a media range GET against a resolved stream URL.

    Invidious-proxied fallback URLs sit behind an nginx proxy that rejects non-browser
    User-Agents (python-requests/curl receive HTTP 403), so present a browser UA for those.
    Other sources keep the default headers so googlevideo URLs stay bound to the InnerTube
    client that minted them.
    """
    headers = {"Range": range_value}
    if isinstance(stream_info, dict) and stream_info.get("source") == "invidious_fallback":
        headers["User-Agent"] = _DESKTOP_UA
    return headers


class _StreamFetchError(Exception):
    def __init__(self, status_code: int = 0, message: str = ""):
        super().__init__(message or f"upstream status {status_code}")
        self.status_code = status_code


def _parse_client_range(range_header: Optional[str]) -> Dict[str, Any]:
    """Parses a single-range `bytes=` request header. Multi-range/invalid syntax falls back to full."""
    if not range_header:
        return {"mode": "full"}
    m = re.match(r"^\s*bytes=(\d+)-(\d*)\s*$", str(range_header), re.IGNORECASE)
    if not m:
        return {"mode": "full"}
    try:
        start = int(m.group(1))
        end = int(m.group(2)) if m.group(2) else None
    except (TypeError, ValueError):
        return {"mode": "full"}
    if end is not None and end < start:
        return {"mode": "invalid"}
    return {"mode": "range", "start": start, "end": end}


class _AudioStreamRelay:
    """Stream relay between an HTTP client (single 200/206 response) and googlevideo.

    VisionOS media URLs accept open-ended Range requests, so the relay streams the whole response
    through one keep-alive upstream connection and resumes transparently if it drops. For sources
    that reject open-ended ranges (legacy InnerTube / proxy URLs), it falls back to bounded 256 KiB
    range requests while still presenting the client one continuous, correctly framed response.
    """

    def __init__(self, handler, video_id: str, quality: str, stream_info: Dict[str, Any]):
        self.handler = handler
        self.video_id = video_id
        self.quality = quality
        self.stream_info = dict(stream_info or {})
        self.stream_url = self.stream_info.get("stream_url")
        self.refreshed = False
        self.use_bounded = False
        self.close_connection = False

    def _known_total(self) -> Optional[int]:
        for key in ("content_length", "contentLength", "filesize"):
            try:
                v = int(self.stream_info.get(key) or 0)
                if v > 0:
                    return v
            except (TypeError, ValueError):
                continue
        return None

    def _refresh_url(self) -> bool:
        if self.refreshed:
            return False
        self.refreshed = True
        try:
            STREAM_CACHE.pop(f"{self.video_id}_{self.quality}", None)
            fresh = resolve_stream_url(self.video_id, quality=self.quality, force_refresh=True)
        except Exception as e:
            logger.warning(f"CDN stream refresh failed for {self.video_id}: {e}")
            return False
        new_url = fresh.get("stream_url") if isinstance(fresh, dict) else None
        if isinstance(new_url, str) and _is_allowed_http_url(new_url, max_length=8192):
            self.stream_url = new_url
            self.stream_info = dict(fresh)
            return True
        return False

    def _open_upstream(self, start: int, end: Optional[int] = None, retries: int = 4):
        """Open an upstream GET for `bytes=start-` (open) or `bytes=start-end` (bounded)."""
        last_status = 0
        last_err: Optional[Exception] = None
        backoff = 0.4
        range_value = f"bytes={start}-{end}" if end is not None else f"bytes={start}-"
        attempts = max(1, retries)
        for attempt in range(attempts):
            if not isinstance(self.stream_url, str) or not self.stream_url:
                raise _StreamFetchError(last_status, "missing stream url")
            try:
                r = MEDIA_HTTP.get(
                    self.stream_url,
                    headers=_media_upstream_headers(self.stream_info, range_value),
                    stream=True,
                    timeout=(6.0, 25.0),
                )
            except requests.RequestException as exc:
                last_err = exc
                if attempt < attempts - 1:
                    time.sleep(min(backoff, 1.5))
                    backoff = min(backoff * 1.6, 3.0)
                    continue
                break
            if r.status_code in (200, 206):
                return r
            status = r.status_code
            last_status = status
            try:
                r.close()
            except Exception:
                pass
            if status in (401, 403, 410):
                if not self.refreshed and self._refresh_url():
                    continue
                if attempt < attempts - 1:
                    wait = min(backoff, 2.5)
                    logger.info(
                        f"CDN rejected range {range_value} for {self.video_id} "
                        f"(HTTP {status}); backing off {wait:.1f}s"
                    )
                    time.sleep(wait)
                    backoff = min(backoff * 1.8, 4.0)
                    continue
                raise _StreamFetchError(status, f"upstream HTTP {status}")
            if status in (429, 500, 502, 503, 504) and attempt < attempts - 1:
                time.sleep(min(backoff, 2.0))
                backoff = min(backoff * 1.6, 4.0)
                continue
            raise _StreamFetchError(status, f"upstream HTTP {status}")
        raise _StreamFetchError(last_status, f"upstream fetch failed: {last_err}")

    @staticmethod
    def _skip_and_read(resp, want: int, skip: int = 0) -> bytes:
        """Reads up to `want` bytes from a streamed response after discarding `skip` leading bytes."""
        remaining_skip = skip
        while remaining_skip > 0:
            try:
                part = resp.raw.read(min(65536, remaining_skip))
            except Exception:
                return b""
            if not part:
                return b""
            remaining_skip -= len(part)
        buf = bytearray()
        while len(buf) < want:
            try:
                part = resp.raw.read(min(65536, want - len(buf)))
            except Exception:
                break
            if not part:
                break
            buf.extend(part)
        return bytes(buf)

    def run(self):
        handler = self.handler
        parsed = _parse_client_range(handler.headers.get("Range"))
        if parsed.get("mode") == "invalid":
            handler.send_response(416)
            known = self._known_total()
            if known:
                handler.send_header("Content-Range", f"bytes */{known}")
            handler.send_header("Content-Length", "0")
            handler.end_headers()
            return

        known_total = self._known_total()
        is_range_request = parsed.get("mode") == "range"
        req_start = int(parsed.get("start", 0)) if is_range_request else 0
        req_end = parsed.get("end") if is_range_request else None

        if known_total is not None and is_range_request and req_start >= known_total:
            handler.send_response(416)
            handler.send_header("Content-Range", f"bytes */{known_total}")
            handler.send_header("Content-Length", "0")
            handler.end_headers()
            return

        resp = None
        cache_fh = None
        temp_path: Optional[Path] = None
        final_path: Optional[Path] = None
        finalized = False
        headers_sent = False
        client_aborted = False

        try:
            # First upstream request BEFORE sending headers so total length/content-type are known.
            try:
                resp = self._open_upstream(req_start, None, retries=1)
            except _StreamFetchError as open_err:
                if open_err.status_code in (400, 403, 416):
                    # Source rejects open-ended ranges: switch to bounded chunk mode.
                    self.use_bounded = True
                    resp = self._open_upstream(
                        req_start, req_start + UPSTREAM_CHUNK_SIZE - 1, retries=5
                    )
                else:
                    raise

            upstream_ctype = (resp.headers.get("Content-Type") or "").strip()
            base_ctype = upstream_ctype.split(";")[0].strip().lower()
            if not base_ctype or base_ctype in ("application/octet-stream", "binary/octet-stream"):
                content_type = audio_disk_cache.content_type_for_ext(
                    self.stream_info.get("ext") or audio_disk_cache.ext_for_content_type(upstream_ctype)
                )
            elif base_ctype.startswith(("audio/", "video/")):
                content_type = upstream_ctype
            else:
                raise _StreamFetchError(502, f"upstream sent non-audio content-type '{upstream_ctype}'")

            first_total = known_total
            first_skip = 0
            first_avail: Optional[int] = None
            if resp.status_code == 206:
                cr = _parse_content_range(resp.headers.get("Content-Range"))
                if not cr:
                    raise _StreamFetchError(502, "upstream 206 without valid Content-Range")
                crs, cre, crt = cr
                if crt is not None:
                    first_total = crt
                if crs > req_start:
                    raise _StreamFetchError(502, "upstream returned an unexpected range start")
                first_skip = req_start - crs
                first_avail = max(0, cre - req_start + 1)
            else:
                cl_hdr = (resp.headers.get("Content-Length") or "").strip()
                if cl_hdr.isdigit():
                    first_total = int(cl_hdr)
                first_skip = req_start
                first_avail = None

            if is_range_request and first_total is not None and req_start >= first_total:
                resp.close()
                resp = None
                handler.send_response(416)
                handler.send_header("Content-Range", f"bytes */{first_total}")
                handler.send_header("Content-Length", "0")
                handler.end_headers()
                return

            if is_range_request:
                resp_status = 206
                range_start = req_start
                if first_total is not None:
                    range_end = (first_total - 1) if req_end is None else min(req_end, first_total - 1)
                else:
                    range_end = req_end
                body_len = (range_end - range_start + 1) if range_end is not None else None
            else:
                resp_status = 200
                range_start = 0
                range_end = (first_total - 1) if first_total is not None else None
                body_len = first_total

            cache_eligible = (
                req_start == 0
                and first_total is not None
                and first_total > 0
                and (range_end is None or range_end >= first_total - 1)
                and (resp.headers.get("Content-Encoding") or "").strip().lower() in ("", "identity")
            )

            if cache_eligible:
                ext = str(self.stream_info.get("ext") or "webm").lower()
                if ext not in ("webm", "m4a", "mp3"):
                    ext = audio_disk_cache.ext_for_content_type(content_type, default="webm")
                try:
                    temp_path, final_path = audio_disk_cache.get_cache_writer(
                        self.video_id, ext=ext, quality=self.quality
                    )
                    cache_fh = open(temp_path, "wb")
                except Exception as cache_err:
                    logger.debug(f"Could not open cache writer for {self.video_id}: {cache_err}")
                    cache_fh = None
                    temp_path = None
                    final_path = None

            handler.send_response(resp_status)
            handler.send_header("Content-Type", content_type)
            handler.send_header("Accept-Ranges", "bytes")
            handler.send_header("Cache-Control", "public, max-age=86400")
            if resp_status == 206:
                if range_end is not None and first_total is not None:
                    handler.send_header("Content-Range", f"bytes {range_start}-{range_end}/{first_total}")
                    handler.send_header("Content-Length", str(body_len))
                elif range_end is not None:
                    handler.send_header("Content-Range", f"bytes {range_start}-{range_end}/*")
                    handler.send_header("Content-Length", str(body_len))
                else:
                    # Unknown total with open-ended range: delimit by connection close.
                    self.close_connection = True
            elif first_total is not None:
                handler.send_header("Content-Length", str(first_total))
            else:
                self.close_connection = True
            handler.end_headers()
            headers_sent = True
            if self.close_connection:
                handler.close_connection = True

            remaining = body_len  # bytes still owed to the client (None = until upstream EOF)
            current = req_start   # next upstream byte offset needed
            avail = first_avail
            skip = first_skip
            head = bytearray()
            bytes_written = 0
            no_progress = 0

            while True:
                if remaining is not None and remaining <= 0:
                    break
                if first_total is not None and current >= first_total:
                    break

                if resp is None:
                    # Reopen upstream at the current offset.
                    try:
                        if self.use_bounded:
                            end = current + UPSTREAM_CHUNK_SIZE - 1
                            if first_total is not None:
                                end = min(end, first_total - 1)
                            resp = self._open_upstream(current, end, retries=5)
                        else:
                            try:
                                resp = self._open_upstream(current, None, retries=2)
                            except _StreamFetchError as reopen_err:
                                if reopen_err.status_code in (400, 403, 416):
                                    self.use_bounded = True
                                    no_progress += 1
                                    if no_progress > 12:
                                        raise
                                    continue
                                raise
                    except _StreamFetchError:
                        # Try bounded mode as a last resort before giving up mid-stream.
                        if not self.use_bounded:
                            self.use_bounded = True
                            no_progress += 1
                            if no_progress > 12:
                                raise
                            continue
                        raise
                    if resp.status_code == 206:
                        cr = _parse_content_range(resp.headers.get("Content-Range"))
                        if not cr:
                            raise _StreamFetchError(502, "upstream 206 without valid Content-Range")
                        crs, cre, crt = cr
                        if crt is not None and first_total is None:
                            first_total = crt
                        if crs > current:
                            raise _StreamFetchError(502, "upstream returned an unexpected range start")
                        skip = current - crs
                        avail = max(0, cre - current + 1)
                        if avail <= 0 and first_total is not None and current < first_total:
                            resp.close()
                            resp = None
                            no_progress += 1
                            if no_progress > 12:
                                raise _StreamFetchError(502, "upstream returned an exhausted range")
                            continue
                    else:
                        cl_hdr = (resp.headers.get("Content-Length") or "").strip()
                        if first_total is None and cl_hdr.isdigit():
                            first_total = int(cl_hdr)
                        skip = current
                        avail = None

                want = 65536
                if avail is not None:
                    want = min(want, max(0, avail))
                if remaining is not None:
                    want = min(want, remaining)
                if first_total is not None:
                    want = min(want, max(0, first_total - current))
                if want <= 0:
                    try:
                        resp.close()
                    except Exception:
                        pass
                    resp = None
                    if avail is not None and avail <= 0:
                        continue
                    break

                data = self._skip_and_read(resp, want, skip=skip)
                skip = 0
                if not data:
                    try:
                        resp.close()
                    except Exception:
                        pass
                    resp = None
                    if first_total is not None and current < first_total:
                        no_progress += 1
                        if no_progress > 10:
                            break
                        time.sleep(min(0.25 * no_progress, 1.5))
                        continue
                    break

                no_progress = 0
                if avail is not None:
                    avail -= len(data)
                if cache_fh:
                    try:
                        cache_fh.write(data)
                    except Exception:
                        pass
                if len(head) < PREWARM_HEAD_BYTES:
                    head.extend(data[: PREWARM_HEAD_BYTES - len(head)])
                try:
                    handler.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    client_aborted = True
                    break
                bytes_written += len(data)
                current += len(data)
                if remaining is not None:
                    remaining -= len(data)

                if avail is not None and avail <= 0:
                    try:
                        resp.close()
                    except Exception:
                        pass
                    resp = None

            # ---- Finalize cache ONLY when the complete file (0..total-1) was relayed intact.
            complete = bool(
                not client_aborted
                and first_total is not None
                and req_start == 0
                and bytes_written == first_total
                and remaining is not None
                and remaining <= 0
            )
            if cache_fh:
                try:
                    cache_fh.close()
                except Exception:
                    pass
                cache_fh = None
            if complete and temp_path and final_path:
                meta: Dict[str, Any] = {
                    "video_id": self.video_id,
                    "quality": self.quality,
                    "source": self.stream_info.get("source", "stream_proxy"),
                    "content_type": content_type,
                }
                if self.stream_info.get("abr"):
                    meta["abr"] = self.stream_info.get("abr")
                audio_disk_cache.finalize_cache_file(temp_path, final_path, meta=meta)
                finalized = final_path.exists()
                if finalized:
                    temp_path = None
                    if head and not audio_disk_cache.get_head_chunk(self.video_id):
                        audio_disk_cache.save_head_chunk(self.video_id, bytes(head))

        except _StreamFetchError as exc:
            logger.warning(f"Audio relay failed for {self.video_id}: {exc.status_code} {exc}")
            if not headers_sent:
                try:
                    handler.send_json_error(502, "Audio stream unavailable.")
                except Exception:
                    pass
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except Exception as exc:
            logger.error(f"Stream playback error for {self.video_id}: {exc}")
            if not headers_sent:
                try:
                    handler.send_json_error(500, "Streaming proxy error.")
                except Exception:
                    pass
        finally:
            if cache_fh:
                try:
                    cache_fh.close()
                except Exception:
                    pass
            if temp_path and not finalized:
                audio_disk_cache.discard_cache_file(temp_path)
            if resp is not None:
                try:
                    resp.close()
                except Exception:
                    pass


def _proxy_audio_stream(handler, video_id: str, quality: str, stream_info: Dict[str, Any]):
    relay = _AudioStreamRelay(handler, video_id, quality, stream_info)
    relay.run()
    # Mirror close_connection decisions made by the relay.
    if getattr(relay, "close_connection", False):
        handler.close_connection = True


def _resolve_secondary_stream(
    video_id: str, quality: str = "high", force_refresh: bool = False
) -> Optional[Dict[str, Any]]:
    """Resolves a stream through the opt-in secondary InnerTube resolver.

    Kept as a module-level indirection so tests can monkeypatch it without any
    live network traffic. The primary resolve_stream_url path is untouched.
    """
    resolver = secondary_playback.get_default_resolver()
    return resolver.resolve(video_id, quality=quality, force_refresh=force_refresh)


class _SecondaryAudioStreamRelay(_AudioStreamRelay):
    """Audio relay whose CDN refresh path stays inside secondary playback."""

    def _refresh_url(self) -> bool:
        if self.refreshed:
            return False
        self.refreshed = True
        try:
            fresh = _resolve_secondary_stream(
                self.video_id, quality=self.quality, force_refresh=True
            )
        except Exception as e:
            logger.warning(f"Secondary CDN stream refresh failed for {self.video_id}: {e}")
            return False
        new_url = fresh.get("stream_url") if isinstance(fresh, dict) else None
        if isinstance(new_url, str) and _is_allowed_http_url(new_url, max_length=8192):
            self.stream_url = new_url
            self.stream_info = dict(fresh)
            return True
        return False


def _proxy_secondary_audio_stream(
    handler, video_id: str, quality: str, stream_info: Dict[str, Any]
):
    relay = _SecondaryAudioStreamRelay(handler, video_id, quality, stream_info)
    relay.run()
    if getattr(relay, "close_connection", False):
        handler.close_connection = True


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


_SEARCH_PROVIDER_POOL = ThreadPoolExecutor(max_workers=4, thread_name_prefix="search-provider")


def _fetch_combined_external_candidates(query: str, limit: int = 25) -> List[Dict[str, Any]]:
    """Merges YouTube Music (official audio songs), yt-dlp fallback and the local FTS index.

    YouTube Music is the fast primary catalog (canonical artist/album/duration
    metadata). yt-dlp is only used when the primary catalog is empty or thin, so
    the common case stays fast and free of noisy video rows. Fetched YouTube Music
    rows are indexed locally; the local SQLite FTS index is consulted as a fallback
    when fresh providers return fewer rows than requested.
    """
    q_clean = str(query or "").strip()
    if not q_clean:
        return []
    per_provider = max(limit, 12)
    youtube_music: List[Dict[str, Any]] = []
    youtube_fallback: List[Dict[str, Any]] = []
    try:
        ytm_future = _SEARCH_PROVIDER_POOL.submit(fetch_youtube_music_candidates, q_clean, per_provider)
        ytm_result = ytm_future.result(timeout=5.0)
        if isinstance(ytm_result, list):
            youtube_music = [c for c in ytm_result if isinstance(c, dict) and c.get("id")]
    except Exception as e:
        logger.debug(f"YouTube Music candidate fetch failed: {e}")

    if youtube_music:
        try:
            local_search_index.index_tracks(youtube_music)
        except Exception as e:
            logger.debug(f"Local search index write failed: {e}")

    if len(youtube_music) < max(1, min(limit, 10)):
        # Primary catalog failed or returned too few songs: use yt-dlp video search.
        try:
            yt_future = _SEARCH_PROVIDER_POOL.submit(_raw_fetch_youtube_candidates, q_clean, limit)
            yt_result = yt_future.result(timeout=12.0)
            if isinstance(yt_result, list):
                youtube_fallback = [c for c in yt_result if isinstance(c, dict) and c.get("id")]
        except Exception as e:
            logger.debug(f"yt-dlp candidate fetch failed: {e}")

    combined: List[Dict[str, Any]] = []
    seen_ids: set = set()

    def _add(bucket: List[Dict[str, Any]]) -> None:
        for cand in bucket:
            vid = str(cand.get("id") or "").strip()
            if not vid or vid in seen_ids:
                continue
            seen_ids.add(vid)
            combined.append(cand)

    _add(youtube_music)
    _add(youtube_fallback)
    if len(combined) < max(1, limit):
        try:
            local_hits = local_search_index.search(q_clean, limit=min(max(limit, 10), 40))
        except Exception as e:
            logger.debug(f"Local search index lookup failed: {e}")
            local_hits = []
        _add(local_hits)
    return combined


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
            external_fetcher=_fetch_combined_external_candidates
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
            external_fetcher=_fetch_combined_external_candidates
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


def _attach_lyrics_flags(results: Any) -> Any:
    """Returns a copy of search results annotated with cached lyrics status flags.

    Flags are cache-only (never triggers provider lookups): each track gets
    ``hasSyncedLyrics`` (bool) and ``lyricsStatus`` ("word"|"synced"|"plain"|None).
    Shared cached result objects are copied so concurrent requests never mutate them.
    """
    def _decorate(track: Dict[str, Any], status: Dict[str, Any]) -> Dict[str, Any]:
        out = dict(track)
        out["hasSyncedLyrics"] = bool(status.get("hasSyncedLyrics"))
        out["lyricsStatus"] = status.get("status")
        return out

    if isinstance(results, dict):
        top = results.get("top_result")
        tracks = results.get("tracks")
        top_dict = top if isinstance(top, dict) else None
        track_dicts = [t for t in tracks if isinstance(t, dict)] if isinstance(tracks, list) else []
        batch: List[Dict[str, Any]] = []
        if top_dict is not None:
            batch.append(top_dict)
        batch.extend(track_dicts)
        statuses = lyrics_engine.cached_lyrics_statuses(batch)
        out = dict(results)
        cursor = 0
        if top_dict is not None:
            out["top_result"] = _decorate(top_dict, statuses[cursor])
            cursor += 1
        if isinstance(tracks, list):
            new_tracks = []
            for track in tracks:
                if isinstance(track, dict):
                    new_tracks.append(_decorate(track, statuses[cursor]))
                    cursor += 1
                else:
                    new_tracks.append(track)
            out["tracks"] = new_tracks
        return out

    if isinstance(results, list):
        track_dicts = [t for t in results if isinstance(t, dict)]
        statuses = lyrics_engine.cached_lyrics_statuses(track_dicts)
        out_list = []
        cursor = 0
        for track in results:
            if isinstance(track, dict):
                out_list.append(_decorate(track, statuses[cursor]))
                cursor += 1
            else:
                out_list.append(track)
        return out_list
    return results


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
        if isinstance(cached, dict):
            cached = dict(cached)
            if "provider" in cached:
                cached["cached"] = True
            cached["offsetMs"] = lyrics_engine.get_offset(_lyrics_track_key(clean_t, clean_a))
        return cached

    # 1. Check local curated lyrics store (e.g. SickLot - La La La)
    norm_t = re.sub(r'[\(\[].*?[\)\]]', '', clean_t).strip().lower()
    for (db_t, db_a), val in LOCAL_LYRICS_DB.items():
        if (norm_t == db_t or norm_t.startswith(db_t)) and (not norm_a or norm_a in db_a or db_a in norm_a or norm_a in GENERIC_CHANNELS):
            LYRICS_CACHE.set(cache_key, val)
            return val

    # 2-3. Multi-provider lyrics engine (LRCLIB, LyricsPlus, lrc.red) with
    # word-sync detection, provider priority / best-timing selection and cache.
    try:
        result = lyrics_engine.get_lyrics(clean_t, clean_a, duration)
        if result and (result.get("syncedLyrics") or result.get("plainLyrics")):
            result.setdefault("instrumental", False)
            LYRICS_CACHE.set(cache_key, result)
            return result
    except Exception as e:
        logger.debug(f"Lyrics engine query failed: {e}")

    empty_result = {
        "syncedLyrics": None,
        "plainLyrics": None,
        "instrumental": False,
        "hasWordSync": False,
        "lines": [],
        "offsetMs": lyrics_engine.get_offset(_lyrics_track_key(clean_t, clean_a)),
    }
    LYRICS_CACHE.set(cache_key, empty_result)
    return empty_result

def parse_lrc_to_cues(lrc_text: Optional[str]) -> List[Dict[str, Any]]:
    """Parses LRC / enhanced LRC into millisecond-accurate timeline cues."""
    if not lrc_text:
        return []
    parsed = parse_lyrics_lrc(lrc_text)
    if not parsed:
        return []
    cues = [{"time": round(line["time"], 3), "text": line["text"]} for line in parsed]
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
            self._drain_small_request_body()
            self.send_error(404, "Endpoint not found.")
            return True
        return False

    def _drain_small_request_body(self) -> None:
        """Consume a small request body before closing early-error responses.

        Closing a socket while request bytes are still unread makes the OS send a TCP RST
        (notably on Windows), which can discard the 404 before the client reads it.
        """
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except (TypeError, ValueError):
            return
        if length <= 0 or length > 65536:
            return
        try:
            self.rfile.read(length)
        except Exception:
            pass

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
        if not _constant_time_secret_match(configured, provided):
            self.send_json_error(403, OPERATOR_AUTH_ERROR_MESSAGE)
            return False
        return True

    def require_processor_auth(self) -> bool:
        """Verifies operator secret or Bearer CRON_SECRET for job processing.

        ``X-Operator-Secret`` must match ``OPERATOR_SECRET`` (>= 32 chars) or
        ``Authorization: Bearer`` must match ``CRON_SECRET`` (>= 32 chars).
        JWTs are never accepted as a fallback. Every failure returns the same
        JSON 403 response.
        """
        operator_secret = (os.getenv("OPERATOR_SECRET") or "").strip()
        provided_operator = (self.headers.get(OPERATOR_HEADER_NAME) or "").strip()
        if (
            len(operator_secret) >= OPERATOR_SECRET_MIN_LENGTH
            and provided_operator
            and _constant_time_secret_match(operator_secret, provided_operator)
        ):
            return True
        cron_secret = (os.getenv("CRON_SECRET") or "").strip()
        token = extract_bearer_token(self.headers.get("Authorization")) or ""
        if (
            len(cron_secret) >= CRON_SECRET_MIN_LENGTH
            and token
            and _constant_time_secret_match(cron_secret, token)
        ):
            return True
        self.send_json_error(403, OPERATOR_AUTH_ERROR_MESSAGE)
        return False

    def _handle_jobs_process(self, params: Dict[str, List[str]], post_data: Optional[Dict[str, Any]] = None):
        """Processes a bounded batch of due jobs and returns a report + summary."""
        try:
            queue = get_job_queue()
        except JobQueueError:
            logger.warning("Job processing requested but queue backend is unavailable.")
            self.send_json_error(503, "Job queue unavailable.")
            return
        try:
            if isinstance(post_data, dict) and "limit" in post_data:
                limit = parse_json_int(
                    post_data, "limit", default=queue.process_batch, min_value=1, max_value=20
                )
            else:
                limit = parse_query_int(
                    params, "limit", default=queue.process_batch, min_value=1, max_value=20
                )
        except InputValidationError as input_err:
            self.send_json_error(400, str(input_err))
            return
        try:
            report = queue.process_due(limit=limit)
            summary = queue.summary()
        except JobQueueError:
            logger.warning("Job processing failed: queue backend unavailable.")
            self.send_json_error(503, "Job queue unavailable.")
            return
        except Exception:
            logger.error("Unexpected job processing failure", exc_info=True)
            self.send_json_error(500, "Job processing failed.")
            return
        response = dict(report)
        response["summary"] = summary
        self.send_json_response(response)

    def _handle_job_summary(self):
        """Returns public aggregate queue counts for the UI status indicator."""
        try:
            summary = get_job_queue().summary()
        except JobQueueError:
            logger.warning("Job queue summary requested but queue backend is unavailable.")
            self.send_json_error(503, "Job queue unavailable.")
            return
        except Exception:
            logger.error("Unexpected job queue summary failure", exc_info=True)
            self.send_json_error(503, "Job queue unavailable.")
            return
        self.send_json_response(summary)

    def _handle_failed_jobs(self, params: Dict[str, List[str]]):
        """Operator-only listing of terminal failures (no payloads or owner ids)."""
        try:
            limit = parse_query_int(params, "limit", default=50, min_value=1, max_value=200)
        except InputValidationError as input_err:
            self.send_json_error(400, str(input_err))
            return
        try:
            queue = get_job_queue()
            jobs = queue.list_failed(limit)
        except JobQueueError:
            logger.warning("Failed jobs requested but queue backend is unavailable.")
            self.send_json_error(503, "Job queue unavailable.")
            return
        except Exception:
            logger.error("Unexpected failed jobs listing failure", exc_info=True)
            self.send_json_error(503, "Job queue unavailable.")
            return
        self.send_json_response({
            "jobs": jobs,
            "count": len(jobs),
            "limit": limit,
            "backend": queue.backend,
        })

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

        # Background job processor (operator secret or Bearer CRON_SECRET).
        if path == "/api/jobs/process":
            if not self.require_processor_auth():
                return
            params = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
            self._handle_jobs_process(params, post_data=post_data)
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

        # 5. Bulk Playlist Importer (Spotify, YouTube, Apple Music) — async job
        elif path == "/api/import/playlist":
            user = self.require_authenticated_user("Authentication required for playlist import.")
            if not user:
                return
            uid = user.get("sub")
            if not isinstance(uid, str) or not uid.strip():
                self.send_auth_error("Authentication required for playlist import.")
                return
            url = post_data.get("url", "")
            if not isinstance(url, str) or not url.strip():
                self.send_json_error(400, "Missing playlist URL parameter.")
                return
            if not _is_allowed_http_url(url, max_length=2048):
                self.send_json_error(400, "Invalid playlist URL.")
                return
            normalized_url = _normalize_playlist_import_url(url)
            if len(normalized_url) > 2048 or not is_safe_import_url(normalized_url):
                self.send_json_error(400, "Unsupported playlist URL.")
                return
            dedupe_key = f"playlist.import:{uid}:{normalized_url}"
            try:
                queue = get_job_queue()
                job, duplicate = queue.enqueue(
                    "playlist.import",
                    {"url": normalized_url, "user_id": uid},
                    owner_id=uid,
                    dedupe_key=dedupe_key,
                )
            except JobQueueError:
                logger.warning("Playlist import enqueue failed: job queue unavailable.")
                self.send_json_error(503, "Job queue unavailable.")
                return
            response = {
                "job_id": job["job_id"],
                "type": job["type"],
                "status": job["status"],
                "duplicate": duplicate,
                "attempts": job["attempts"],
                "max_attempts": job["max_attempts"],
                "created_at": job["created_at"],
                "status_url": f"/api/jobs/{job['job_id']}",
                "summary_url": "/api/jobs/summary",
            }
            if duplicate and job.get("result") is not None:
                response["result"] = job["result"]
            self.send_json_response(response, status=202)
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

        # 18. Lyrics engine: per-track timing offset, settings and user supplied lyrics ("add lyrics").
        elif path == "/api/lyrics/offset":
            try:
                offset_ms = lyrics_engine._clean_offset(post_data.get("offsetMs", 0))
            except ValueError as val_err:
                self.send_json_error(400, str(val_err))
                return
            key_in = post_data.get("trackKey")
            if isinstance(key_in, str) and "|" in key_in and len(key_in) <= 320:
                key = key_in
            else:
                title_in = post_data.get("title")
                artist_in = post_data.get("artist", "")
                if not isinstance(title_in, str) or not title_in.strip():
                    self.send_json_error(400, "title or trackKey is required.")
                    return
                if not isinstance(artist_in, str):
                    artist_in = ""
                key = _lyrics_track_key(title_in, artist_in)
            offset = lyrics_engine.set_offset(key, offset_ms)
            self.send_json_response({"trackKey": key, "offsetMs": offset})
            return

        elif path == "/api/lyrics/settings":
            try:
                settings = lyrics_engine.update_settings(post_data)
            except ValueError as val_err:
                self.send_json_error(400, str(val_err))
                return
            self.send_json_response({"settings": settings, "providers": lyrics_engine.providers_status()})
            return

        elif path == "/api/lyrics/save":
            title_in = post_data.get("title")
            artist_in = post_data.get("artist", "")
            if not isinstance(title_in, str) or not title_in.strip() or len(title_in) > 200:
                self.send_json_error(400, "title is required and must be at most 200 characters.")
                return
            if not isinstance(artist_in, str) or len(artist_in) > 200:
                self.send_json_error(400, "artist must be a string of at most 200 characters.")
                return
            text_fields: Dict[str, Optional[str]] = {}
            for field in ("syncedLyrics", "lyrics", "plainLyrics"):
                val = post_data.get(field)
                if val is not None and not isinstance(val, str):
                    self.send_json_error(400, f"{field} must be a string.")
                    return
                text_fields[field] = val
            duration_in = post_data.get("duration")
            if duration_in is not None:
                try:
                    duration_in = float(duration_in)
                except (TypeError, ValueError):
                    self.send_json_error(400, "duration must be a number.")
                    return
                if not (0 <= duration_in <= 7200):
                    self.send_json_error(400, "duration must be between 0 and 7200 seconds.")
                    return
            try:
                saved = lyrics_engine.save_user_lyrics(
                    title_in,
                    artist_in,
                    synced_lyrics=text_fields.get("syncedLyrics"),
                    lyrics_text=text_fields.get("lyrics"),
                    plain_lyrics=text_fields.get("plainLyrics"),
                    duration=duration_in,
                )
            except ValueError as val_err:
                self.send_json_error(400, str(val_err))
                return
            except Exception as e:
                logger.error(f"Lyrics save failure for '{title_in}': {e}")
                self.send_json_error(500, "Lyrics save failure.")
                return
            self.send_json_response(saved)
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
            "/api/resolve",
            "/api/secondary/status", "/api/secondary/resolve", "/api/secondary/stream",
            "/api/lyrics/prefetch", "/api/lyrics/settings", "/api/lyrics/search",
            "/api/sponsorblock",
            "/api/jukebox/room", "/api/jukebox/queue", "/api/jukebox/qr",
            "/api/share/resolve",
            "/api/link/resolve",
            "/api/recommendations", "/api/feedback",
            "/api/jobs/summary",
        }

        if path.startswith("/api/"):
            if not self._enforce_rate_limit(client_ip, resolve_rate_limit_key("GET", path)):
                return

            if path == "/api/jobs/process":
                # Processor route authenticates with X-Operator-Secret or a
                # Bearer CRON_SECRET before the generic JWT gate.
                if not self.require_processor_auth():
                    return
                self.current_user = None
                self._handle_jobs_process(params)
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

        # 0ab. API: Background Job Queue Status (public aggregate counts)
        elif path == "/api/jobs/summary":
            self._handle_job_summary()
            return

        # 0ac. API: Failed Background Jobs Log (operator-only)
        elif path == "/api/jobs/failed":
            self._handle_failed_jobs(params)
            return

        # 0ad. API: Background Job Status (owner-scoped, Bearer JWT)
        elif path.startswith("/api/jobs/"):
            job_id = path[len("/api/jobs/"):]
            if not is_valid_job_id(job_id):
                self.send_json_error(400, "Invalid job ID.")
                return
            user = getattr(self, "current_user", None) or {}
            uid = user.get("sub")
            if not isinstance(uid, str) or not uid.strip():
                self.send_auth_error("Authentication required.")
                return
            try:
                job = get_job_queue().get(job_id)
            except JobQueueError:
                logger.warning("Job status requested but queue backend is unavailable.")
                self.send_json_error(503, "Job queue unavailable.")
                return
            if job is None or job.get("owner_id") != uid:
                self.send_json_error(404, "Job not found.")
                return
            self.send_json_response(job_status_view(job))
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

            # Instant cache hit -> nothing to do.
            if audio_disk_cache.find_cached_file(vid, quality=quality):
                self.send_json_response({"prewarming": False, "cached": True, "id": vid, "quality": quality})
                return

            prewarm_key = f"{vid}_{quality}"
            with PREWARM_LOCK:
                already_inflight = prewarm_key in PREWARM_INFLIGHT

            if not already_inflight:
                def _bg_prewarm():
                    try:
                        # Resolve + download the COMPLETE track into the validated disk cache
                        # so the next playback starts from local disk (0ms TTFB) with full quality.
                        prewarm_audio_to_cache(vid, quality=quality)
                    except Exception as ex:
                        logger.debug(f"Prewarm background download for {vid}: {ex}")

                threading.Thread(target=_bg_prewarm, daemon=True, name=f"prewarm-{vid}").start()

            self.send_json_response({
                "prewarming": True,
                "cached": False,
                "in_flight": already_inflight,
                "id": vid,
                "quality": quality,
            })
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

        # 0f2. API: Resolve Pasted Music Links (Step B search surface)
        elif path == "/api/link/resolve":
            raw_url = params.get("url", [""])[0]
            if not str(raw_url).strip():
                self.send_json_error(400, "Missing 'url' parameter.")
                return
            try:
                resolved = resolve_music_link(raw_url)
            except LinkResolveError as err:
                self.send_json_error(err.status_code, err.message)
                return
            except Exception as e:
                logger.error(f"Link resolve failure: {e}")
                self.send_json_error(502, "Couldn't resolve that link right now.")
                return
            self.send_json_response(resolved)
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
                try:
                    results = _attach_lyrics_flags(results)
                except Exception as flag_err:  # pragma: no cover - flags are best-effort
                    logger.debug(f"Lyrics flag enrichment skipped: {flag_err}")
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

        # 4a-pre. API: Lyrics engine (prefetch worker, settings, local lyrics search)
        elif path == "/api/lyrics/prefetch":
            title = re.sub(r'[<>"\'\x00-\x1f]', "", params.get("title", [""])[0]).strip()
            artist = re.sub(r'[<>"\'\x00-\x1f]', "", params.get("artist", [""])[0]).strip()
            try:
                duration = parse_query_float(params, "duration", default=None, min_value=0, max_value=7200)
            except InputValidationError as input_err:
                self.send_json_error(400, str(input_err))
                return
            if not title or len(title) > 200 or len(artist) > 200:
                self.send_json_error(400, "title is required and title/artist must be at most 200 characters.")
                return
            result = lyrics_engine.prefetch([{"title": title, "artist": artist, "duration": duration}])
            self.send_json_response({"prefetch": result})
            return

        elif path == "/api/lyrics/settings":
            self.send_json_response({
                "settings": lyrics_engine.get_settings(),
                "providers": lyrics_engine.providers_status(),
                "stats": lyrics_engine.stats(),
            })
            return

        elif path == "/api/lyrics/search":
            q = params.get("q", [""])[0].strip()
            try:
                limit = parse_query_int(params, "limit", default=20, min_value=1, max_value=50)
            except InputValidationError as input_err:
                self.send_json_error(400, str(input_err))
                return
            if not q or len(q) > 200:
                self.send_json_error(400, "q is required and must be at most 200 characters.")
                return
            self.send_json_response({"query": q, "results": lyrics_engine.search(q, limit)})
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

        # 4b2. API: Opt-in Secondary Playback (capability probe, resolver, proxy relay)
        elif path == "/api/secondary/status":
            self.send_json_response({"enabled": True, "version": 1})
            return

        elif path == "/api/secondary/resolve":
            raw_ids = params.get("id", [])
            vid = raw_ids[0] if len(raw_ids) == 1 else ""
            try:
                quality = parse_query_enum(
                    params, "quality", allowed=STREAM_QUALITIES, default="high"
                )
            except InputValidationError as input_err:
                self.send_json_error(400, str(input_err))
                return

            try:
                validator = VideoIDValidator(id=vid)
            except ValidationError:
                self.send_json_error(400, "Invalid YouTube video ID parameter.")
                return

            try:
                stream_info = _resolve_secondary_stream(validator.id, quality=quality)
            except Exception as e:
                logger.error(f"Secondary stream resolve failed for {vid}: {e}")
                self.send_json_error(502, "Audio stream extraction failed.")
                return

            if not isinstance(stream_info, dict) or not isinstance(stream_info.get("stream_url"), str):
                self.send_json_error(502, "Audio stream extraction failed.")
                return

            stream_url = stream_info["stream_url"]
            if not _is_allowed_http_url(stream_url, max_length=8192):
                self.send_json_error(502, "Audio stream extraction failed.")
                return

            expires_at = stream_info.get("expires_at")
            if expires_at is None:
                expires_at = _extract_url_expire_epoch(stream_url)

            self.send_json_response({
                "id": validator.id,
                "stream_url": stream_url,
                "title": stream_info.get("title"),
                "artist": stream_info.get("artist"),
                "duration": stream_info.get("duration"),
                "ext": stream_info.get("ext"),
                "acodec": stream_info.get("acodec"),
                "abr": stream_info.get("abr"),
                "itag": stream_info.get("itag"),
                "content_length": stream_info.get("content_length"),
                "source": stream_info.get("source"),
                "expires_at": expires_at,
                "quality": quality,
            })
            return

        elif path == "/api/secondary/stream":
            raw_ids = params.get("id", [])
            vid = raw_ids[0] if len(raw_ids) == 1 else ""
            try:
                quality = parse_query_enum(
                    params, "quality", allowed=STREAM_QUALITIES, default="high"
                )
            except InputValidationError as input_err:
                self.send_json_error(400, str(input_err))
                return

            try:
                validator = VideoIDValidator(id=vid)
            except ValidationError:
                self.send_json_error(400, "Invalid YouTube video ID parameter.")
                return

            try:
                stream_info = _resolve_secondary_stream(validator.id, quality=quality)
            except Exception as e:
                logger.error(f"Secondary stream resolve failed for {vid}: {e}")
                self.send_json_error(502, "Audio stream extraction failed.")
                return

            if not isinstance(stream_info, dict) or not isinstance(stream_info.get("stream_url"), str):
                self.send_json_error(502, "Audio stream extraction failed.")
                return

            if not _is_allowed_http_url(stream_info["stream_url"], max_length=8192):
                self.send_json_error(502, "Audio stream extraction failed.")
                return

            _proxy_secondary_audio_stream(self, validator.id, quality, stream_info)
            return

        # 4c. API: JSON-only Stream Resolution (on-device / client-side direct CDN playback)
        elif path == "/api/resolve":
            raw_ids = params.get("id", [])
            vid = raw_ids[0] if len(raw_ids) == 1 else ""
            try:
                quality = parse_query_enum(
                    params, "quality", allowed=STREAM_QUALITIES, default="high"
                )
            except InputValidationError as input_err:
                self.send_json_error(400, str(input_err))
                return

            try:
                validator = VideoIDValidator(id=vid)
            except ValidationError:
                self.send_json_error(400, "Invalid YouTube video ID parameter.")
                return

            try:
                stream_info = resolve_stream_url(validator.id, quality=quality)
            except Exception as e:
                logger.error(f"Failed to resolve stream for {vid}: {e}")
                self.send_json_error(502, "Audio stream extraction failed.")
                return

            if not isinstance(stream_info, dict) or not isinstance(stream_info.get("stream_url"), str):
                self.send_json_error(502, "Audio stream extraction failed.")
                return

            stream_url = stream_info["stream_url"]
            if not _is_allowed_http_url(stream_url, max_length=4096):
                self.send_json_error(502, "Audio stream extraction failed.")
                return

            expires_at = stream_info.get("expires_at")
            if expires_at is None:
                expires_at = _extract_url_expire_epoch(stream_url)

            self.send_json_response({
                "id": validator.id,
                "stream_url": stream_url,
                "title": stream_info.get("title"),
                "artist": stream_info.get("artist"),
                "duration": stream_info.get("duration"),
                "ext": stream_info.get("ext"),
                "acodec": stream_info.get("acodec"),
                "abr": stream_info.get("abr"),
                "itag": stream_info.get("itag"),
                "content_length": stream_info.get("content_length"),
                "source": stream_info.get("source"),
                "expires_at": expires_at,
                "quality": quality,
            })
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

            # Tier 1: Instant Local Audio Disk Cache (complete, size-validated tracks only)
            cached_file = audio_disk_cache.find_cached_file(vid, quality=quality)
            if cached_file:
                file_path, content_type = cached_file
                self._serve_local_audio_file(file_path, content_type)
                return

            try:
                stream_info = resolve_stream_url(vid, quality=quality)
            except Exception as e:
                logger.error(f"Failed to resolve stream for {vid}: {e}")
                self.send_json_error(502, "Audio stream extraction failed.")
                return

            if not isinstance(stream_info, dict) or not isinstance(stream_info.get("stream_url"), str):
                self.send_json_error(502, "Audio stream extraction failed.")
                return

            # Direct 307 redirect to the CDN only when explicitly requested (e.g. Vercel serverless).
            if redirect_flag:
                if not _is_allowed_http_url(stream_info["stream_url"], max_length=4096):
                    self.send_json_error(502, "Audio stream extraction failed.")
                    return
                self.send_response(307)
                self.send_header("Location", stream_info["stream_url"])
                self.send_header("Cache-Control", "public, max-age=7200")
                self.end_headers()
                return

            # Chunked, refresh-aware proxy relay (handles googlevideo bounded-range requirements,
            # validates content type, and tees complete tracks into the validated disk cache).
            _proxy_audio_stream(self, vid, quality, stream_info)
            return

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

    queue = None
    try:
        queue = get_job_queue()
        if queue.should_start_local_worker():
            queue.start_worker()
            logger.info(f"Background job worker started (backend: {queue.backend}).")
        else:
            logger.info(
                f"Background job worker not started for {queue.backend} backend; "
                "invoke /api/jobs/process from a scheduler."
            )
    except JobQueueUnavailable as exc:
        logger.warning(f"Background job queue unavailable at startup: {exc}")
    except Exception as exc:
        logger.warning(f"Background job worker failed to start: {exc}")

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        logger.info("Stopping SongBuddy Server...")
    finally:
        httpd.server_close()
        if queue is not None:
            try:
                queue.stop_worker()
            except Exception:
                pass
        RATE_LIMITER.stop()

if __name__ == "__main__":
    port = int(os.getenv("PORT", 8000))
    host = os.getenv("HOST", "127.0.0.1")
    use_ssl = os.getenv("USE_SSL", "false").lower() == "true"
    start_server(port=port, host=host, use_ssl=use_ssl)
