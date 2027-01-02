"""Opt-in secondary playback resolver for SongBuddy.

This is a clean-room implementation of an unofficial, multi-client YouTube
InnerTube audio resolver. It follows the same high-level method as modern open
source clients such as Metrolist -- try several InnerTube clients, read
``streamingData`` audio-only formats, prefer Opus/WebM itag 251 with an AAC
fallback, handle signature/``nsig`` query parameters, cache resolved URLs, and
prefetch the next track -- without copying any GPL source or decompiled code.

SongBuddy's existing backend resolver remains the primary path. This module is
only used when ``ENABLE_SECONDARY_PLAYBACK`` is explicitly enabled and the
primary stream fails. YouTube's InnerTube endpoints are unofficial and subject
to YouTube's Terms of Service; disable the flag if that risk is unacceptable.

Pure helpers are unit-tested without network access.
"""
from __future__ import annotations

import logging
import os
import re
import threading
import time
import urllib.parse
from collections import OrderedDict
from concurrent.futures import Future
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Tuple

import requests

logger = logging.getLogger("songbuddy.secondary_playback")

PLAYER_URL = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false"
WATCH_URL = "https://www.youtube.com/watch?v=kTJczUoc26U&hl=en"

DESKTOP_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
VR_UA = (
    "com.google.android.apps.youtube.vr.oculus/1.62.27 "
    "(Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip"
)
TV_UA = (
    "Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0) AppleWebKit/537.36 "
    "(KHTML, like Gecko) 76.0.3809.146/6.0 TV Safari/537.36"
)
VISIONOS_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 "
    "(KHTML, like Gecko) Version/26.0 Safari/605.1.15"
)
IOS_UA = (
    "com.google.ios.youtube/21.26.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)"
)

DEFAULT_TIMEOUT = (4.0, 8.0)
TOTAL_BUDGET_SECONDS = 25.0
CACHE_CAPACITY = 64
CACHE_MARGIN_SECONDS = 60.0
VISITOR_TTL_SECONDS = 10 * 60
MIN_REQUEST_SECONDS = 0.4

ALLOWED_QUALITIES = ("auto", "high", "low")
_TRUTHY_VALUES = {"1", "true", "yes", "on"}
_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
_VISITOR_RE = re.compile(r'"VISITOR_DATA":\s*"([^"]+)"|"visitorData":\s*"([^"]+)"')


@dataclass(frozen=True)
class ClientProfile:
    """One InnerTube client "personality".

    Client versions can change upstream. They are kept as plain data so they
    can be updated without touching resolver logic.
    """

    name: str
    version: str
    client_id: str
    user_agent: str
    extra: Dict[str, Any] = field(default_factory=dict)
    needs_visitor: bool = False
    origin_referer: bool = True


# Ordered from the least invasive/most common Metrolist-style clients to the
# VISIONOS profile SongBuddy already uses as its primary resolver. The VISIONOS
# fallback keeps this resolver useful if the other clients are challenge-gated
# on a particular network while still keeping it strictly secondary.
CLIENT_PROFILES: Tuple[ClientProfile, ...] = (
    ClientProfile(
        name="WEB_REMIX",
        version="1.20250219.01.00",
        client_id="67",
        user_agent=DESKTOP_UA,
    ),
    ClientProfile(
        name="ANDROID_VR",
        version="1.62.27",
        client_id="28",
        user_agent=VR_UA,
        extra={
            "androidSdkVersion": 32,
            "osName": "Android",
            "osVersion": "12L",
            "deviceMake": "Oculus",
            "deviceModel": "Quest 3",
        },
    ),
    ClientProfile(
        name="TVHTML5_SIMPLY_EMBEDDED_PLAYER",
        version="2.0",
        client_id="85",
        user_agent=TV_UA,
    ),
    ClientProfile(
        name="TVHTML5",
        version="7.20250219.16.00",
        client_id="7",
        user_agent=TV_UA,
    ),
    ClientProfile(
        name="WEB_CREATOR",
        version="1.20250219.04.00",
        client_id="62",
        user_agent=DESKTOP_UA,
    ),
    ClientProfile(
        name="VISIONOS",
        version="1.02",
        client_id="101",
        user_agent=VISIONOS_UA,
        extra={
            "deviceMake": "Apple",
            "deviceModel": "RealityDevice17,1",
            "osName": "visionOS",
            "osVersion": "26.5.23O471",
        },
        needs_visitor=True,
    ),
    ClientProfile(
        name="IOS",
        version="21.26.4",
        client_id="5",
        user_agent=IOS_UA,
        extra={
            "deviceMake": "Apple",
            "deviceModel": "iPhone16,2",
            "osName": "iPhone",
            "osVersion": "18.3.2.22D82",
        },
    ),
)


def is_feature_enabled() -> bool:
    """Reads the opt-in boolean env flag. Off unless explicitly truthy."""
    return os.getenv("ENABLE_SECONDARY_PLAYBACK", "").strip().lower() in _TRUTHY_VALUES


def normalize_quality(quality: Any) -> str:
    value = str(quality or "").strip().lower()
    if value in ("low", "high", "auto"):
        return value
    if value in ("medium", "med"):
        return "auto"
    return "high"


def is_allowed_video_id(video_id: Any) -> bool:
    return isinstance(video_id, str) and bool(_VIDEO_ID_RE.match(video_id))


def parse_expire_epoch(url: Any) -> Optional[int]:
    """Extracts googlevideo's ``expire`` query parameter (epoch seconds)."""
    if not isinstance(url, str) or not url:
        return None
    try:
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
        raw = (query.get("expire") or [None])[0]
        if raw and str(raw).isdigit():
            value = int(raw)
            if value > 0:
                return value
    except Exception:
        pass
    return None


def parse_cipher(cipher_text: Any) -> Optional[Dict[str, str]]:
    """Parses an InnerTube ``signatureCipher``/``cipher`` query string."""
    if not isinstance(cipher_text, str) or not cipher_text.strip():
        return None
    try:
        values = urllib.parse.parse_qs(
            cipher_text.strip().lstrip("?"), keep_blank_values=True
        )
    except Exception:
        return None
    parsed: Dict[str, str] = {}
    for key in ("url", "s", "sp", "n"):
        raw = values.get(key)
        if raw:
            parsed[key] = raw[0]
    if not parsed.get("url"):
        return None
    return parsed


def _remove_query_param(url: str, name: str) -> str:
    """Removes a query parameter while preserving all other URL bytes."""
    pattern = re.compile(r"([?&])" + re.escape(name) + r"=[^&#]*")
    if not pattern.search(url):
        return url
    # Keep the leading "?" when the removed parameter was first so remaining
    # parameters retain a valid separator; drop the "&" otherwise.
    cleaned = pattern.sub(lambda match: "?" if match.group(1) == "?" else "", url)
    cleaned = cleaned.replace("?&", "?").replace("&&", "&")
    cleaned = re.sub(r"[?&]+$", "", cleaned)
    return cleaned


def _replace_or_append_query_param(url: str, name: str, value: str) -> str:
    """Replaces one query parameter while preserving all other URL bytes."""
    pattern = re.compile(r"([?&])" + re.escape(name) + r"=[^&#]*")
    encoded = urllib.parse.quote(str(value), safe="")
    if pattern.search(url):
        return pattern.sub(r"\1" + name + "=" + encoded, url, count=1)
    separator = "&" if "?" in url else "?"
    return url + separator + name + "=" + encoded


def apply_cipher(
    fmt: Dict[str, Any],
    signature_decoder: Optional[Callable[[str], Optional[str]]] = None,
    nsig_decoder: Optional[Callable[[str], Optional[str]]] = None,
) -> Optional[Dict[str, Any]]:
    """Returns a playable URL for an InnerTube format, or None.

    ``signature_decoder(s)`` must transform the ciphered signature token; if a
    format only provides ``signatureCipher``/``cipher`` with an ``s`` value and
    no decoder is available, that format is skipped (never falls back to an
    unsigned URL). ``nsig_decoder(n)`` optionally transforms the throttling
    ``n`` parameter; when it fails the original URL is still returned because
    the parameter is a throttling hint, not a validity requirement.
    """
    if not isinstance(fmt, dict):
        return None
    raw_url = fmt.get("url")
    cipher_used = False
    parsed: Optional[Dict[str, str]] = None
    if not (isinstance(raw_url, str) and raw_url.strip()):
        cipher_text = fmt.get("signatureCipher") or fmt.get("cipher")
        parsed = parse_cipher(cipher_text)
        if not parsed or not parsed.get("url"):
            return None
        raw_url = parsed["url"]
        cipher_used = True
    raw_url = raw_url.strip()
    if not re.match(r"^https?://", raw_url, re.IGNORECASE):
        return None

    signature_applied = False
    if parsed and parsed.get("s"):
        s_value = parsed["s"]
        if not callable(signature_decoder):
            return None
        try:
            decoded_sig = signature_decoder(s_value)
        except Exception:
            decoded_sig = None
        if not isinstance(decoded_sig, str) or not decoded_sig:
            return None
        param_name = parsed.get("sp") or "sig"
        # Drop any stale signature parameter from the URL before attaching the
        # freshly decoded token (the cipher's ``sp`` may differ from a stale name).
        for stale_name in {"sig", "signature", param_name}:
            raw_url = _remove_query_param(raw_url, stale_name)
        raw_url = _replace_or_append_query_param(raw_url, param_name, decoded_sig)
        signature_applied = True

    url = raw_url
    nsig_present = False
    nsig_applied = False
    try:
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
        n_value = (query.get("n") or [None])[0]
    except Exception:
        n_value = None
    if n_value:
        nsig_present = True
        if callable(nsig_decoder):
            try:
                decoded_n = nsig_decoder(n_value)
            except Exception:
                decoded_n = None
            if isinstance(decoded_n, str) and decoded_n:
                url = _replace_or_append_query_param(url, "n", decoded_n)
                nsig_applied = True

    return {
        "url": url,
        "cipher_used": cipher_used,
        "signature_applied": signature_applied,
        "nsig_present": nsig_present,
        "nsig_applied": nsig_applied,
    }


def _format_bitrate(fmt: Dict[str, Any]) -> int:
    for key in ("bitrate", "averageBitrate"):
        try:
            value = int(fmt.get(key) or 0)
            if value > 0:
                return value
        except (TypeError, ValueError):
            continue
    return 0


def _format_itag(fmt: Dict[str, Any]) -> int:
    try:
        return int(fmt.get("itag") or 0)
    except (TypeError, ValueError):
        return 0


def _is_opus_webm(fmt: Dict[str, Any]) -> bool:
    mime = str(fmt.get("mimeType") or "").lower()
    return "webm" in mime or "opus" in mime or _format_itag(fmt) in (249, 250, 251)


def _has_format_source(fmt: Any) -> bool:
    if not isinstance(fmt, dict):
        return False
    url = fmt.get("url")
    if isinstance(url, str) and url.strip():
        return True
    cipher_text = fmt.get("signatureCipher") or fmt.get("cipher")
    return isinstance(cipher_text, str) and bool(cipher_text.strip())


def rank_audio_formats(
    formats: Any, quality: str = "high"
) -> List[Dict[str, Any]]:
    """Filters and ranks audio-only formats for the requested quality.

    ``high`` strictly prefers itag 251 (Opus/WebM) first, then AAC (itag 140
    and other m4a/AAC formats) as the fallback family, then remaining audio
    formats by bitrate. ``low`` prefers a ~64 kbps Opus stream; ``auto`` takes
    the highest available bitrate.
    """
    q = normalize_quality(quality)
    audio: List[Dict[str, Any]] = []
    if isinstance(formats, (list, tuple)):
        for fmt in formats:
            if not isinstance(fmt, dict) or not _has_format_source(fmt):
                continue
            mime = str(fmt.get("mimeType") or "").lower()
            if not mime.startswith("audio/"):
                continue
            if str(fmt.get("type") or "") == "FORMAT_STREAM_TYPE_OTF":
                continue
            audio.append(fmt)
    if not audio:
        return []

    if q == "low":
        return sorted(
            audio,
            key=lambda f: (
                0 if _is_opus_webm(f) else 1,
                abs(_format_bitrate(f) - 64000),
                _format_bitrate(f),
                _format_itag(f),
            ),
        )
    if q == "high":
        def high_key(f: Dict[str, Any]) -> Tuple[int, int, int]:
            itag = _format_itag(f)
            mime = str(f.get("mimeType") or "").lower()
            if itag == 251:
                family = 0  # Preferred Opus/WebM audio-only format.
            elif itag == 140:
                family = 1  # AAC fallback accepted by every browser/WebView.
            elif itag in (139, 141) or "mp4" in mime or "aac" in mime:
                family = 2
            elif _is_opus_webm(f):
                family = 3
            else:
                family = 4
            return family, -_format_bitrate(f), itag

        return sorted(audio, key=high_key)
    return sorted(
        audio,
        key=lambda f: (
            -_format_bitrate(f),
            0 if _is_opus_webm(f) else 1,
            _format_itag(f),
        ),
    )


def select_audio_format(
    formats: Any, quality: str = "high"
) -> Optional[Dict[str, Any]]:
    ranked = rank_audio_formats(formats, quality)
    return ranked[0] if ranked else None


def extract_player_result(
    data: Any,
    profile: ClientProfile,
    video_id: str,
    quality: str = "high",
    signature_decoder: Optional[Callable[[str], Optional[str]]] = None,
    nsig_decoder: Optional[Callable[[str], Optional[str]]] = None,
) -> Optional[Dict[str, Any]]:
    """Maps an InnerTube player response to SongBuddy's stream-info shape."""
    if not isinstance(data, dict):
        return None
    playability = data.get("playabilityStatus")
    status = str((playability or {}).get("status") or "") if isinstance(playability, dict) else ""
    if status and status not in ("OK", "LIVE_STREAM_OFFLINE"):
        return None
    streaming = data.get("streamingData")
    if not isinstance(streaming, dict):
        return None
    formats: List[Any] = []
    if isinstance(streaming.get("adaptiveFormats"), list):
        formats.extend(streaming["adaptiveFormats"])
    if isinstance(streaming.get("formats"), list):
        formats.extend(streaming["formats"])

    selected: Optional[Tuple[Dict[str, Any], Dict[str, Any]]] = None
    for fmt in rank_audio_formats(formats, quality):
        resolved = apply_cipher(fmt, signature_decoder, nsig_decoder)
        if resolved:
            selected = (fmt, resolved)
            break
    if selected is None:
        return None
    best, url_info = selected

    mime = str(best.get("mimeType") or "").lower()
    ext = "webm" if ("webm" in mime or "opus" in mime) else "m4a"
    acodec = "opus" if ext == "webm" else "aac"
    abr = int(round(_format_bitrate(best) / 1000.0)) or 128
    try:
        content_length = int(best.get("contentLength") or 0) or None
    except (TypeError, ValueError):
        content_length = None

    details = data.get("videoDetails") if isinstance(data.get("videoDetails"), dict) else {}
    try:
        duration = int(details.get("lengthSeconds") or 0) or None
    except (TypeError, ValueError):
        duration = None
    raw_title = details.get("title") or "Unknown Track"
    raw_artist = details.get("author") or "Unknown Artist"

    return {
        "stream_url": url_info["url"],
        "title": str(raw_title),
        "artist": str(raw_artist),
        "duration": duration,
        "ext": ext,
        "acodec": acodec,
        "abr": abr,
        "itag": best.get("itag"),
        "content_length": content_length,
        "expires_at": parse_expire_epoch(url_info["url"]),
        "source": f"secondary_innertube_{profile.name.lower()}",
        "client": profile.name,
        "video_id": video_id,
        "signature_applied": url_info["signature_applied"],
        "nsig_present": url_info["nsig_present"],
        "nsig_applied": url_info["nsig_applied"],
        "range_capable": profile.name == "VISIONOS",
    }


def is_url_entry_fresh(
    entry: Any, now: Optional[float] = None, margin_seconds: float = CACHE_MARGIN_SECONDS
) -> bool:
    """A cached URL is usable only while at least ``margin_seconds`` remain."""
    if not isinstance(entry, dict):
        return False
    url = entry.get("stream_url")
    if not isinstance(url, str) or not re.match(r"^https?://", url, re.IGNORECASE):
        return False
    try:
        expires_at = float(entry.get("expires_at"))
    except (TypeError, ValueError):
        return False
    if expires_at <= 0:
        return False
    now_value = time.time() if now is None else float(now)
    return (expires_at - now_value) >= float(margin_seconds)


def should_trigger_fallback(
    status: Any = None,
    error: Any = None,
    reason: Any = None,
) -> bool:
    """Classifies primary-playback failures that justify trying secondary.

    Triggers for HTTP 502/503/504, timeouts, ORB/blocked responses, and media
    format errors. Autoplay/user-abort failures intentionally return False.
    """
    try:
        status_code = int(status) if status is not None else None
    except (TypeError, ValueError):
        status_code = None
    if status_code in (502, 503, 504):
        return True

    parts: List[str] = []
    if reason:
        parts.append(str(reason))
    if isinstance(error, Exception):
        parts.extend([type(error).__name__, str(error)])
    elif error:
        parts.append(str(error))
    text = " ".join(parts).lower()
    if not text:
        return False
    if "notallowederror" in text or "aborterror" in text:
        return False
    if re.search(r"(?:^|\D)(?:502|503|504)(?:\D|$)", text):
        return True
    patterns = (
        "timeout",
        "timed out",
        "watchdog_stall",
        "orb",
        "format error",
        "media_element_error",
        "media_err_src_not_supported",
        "notsupportederror",
        "err_blocked_by_orb",
        "err_blocked_by_response",
    )
    return any(token in text for token in patterns)


class SecondaryPlaybackResolver:
    """Thread-safe, bounded-cache multi-client resolver."""

    def __init__(
        self,
        session: Optional[requests.Session] = None,
        profiles: Optional[Tuple[ClientProfile, ...]] = None,
        timeout: Tuple[float, float] = DEFAULT_TIMEOUT,
        total_budget: float = TOTAL_BUDGET_SECONDS,
        cache_capacity: int = CACHE_CAPACITY,
        cache_margin: float = CACHE_MARGIN_SECONDS,
        visitor_ttl: float = VISITOR_TTL_SECONDS,
        clock: Callable[[], float] = time.time,
        signature_decoder: Optional[Callable[[str], Optional[str]]] = None,
        nsig_decoder: Optional[Callable[[str], Optional[str]]] = None,
    ) -> None:
        self.session = session or requests.Session()
        self.profiles = tuple(profiles) if profiles is not None else CLIENT_PROFILES
        self.timeout = timeout
        self.total_budget = max(1.0, float(total_budget))
        self.cache_capacity = max(1, int(cache_capacity))
        self.cache_margin = float(cache_margin)
        self.visitor_ttl = float(visitor_ttl)
        self.clock = clock
        self.signature_decoder = signature_decoder
        self.nsig_decoder = nsig_decoder

        self._cache: "OrderedDict[str, Dict[str, Any]]" = OrderedDict()
        self._cache_lock = threading.Lock()
        self._inflight: Dict[str, Future] = {}
        self._inflight_lock = threading.Lock()
        self._visitor_lock = threading.Lock()
        self._visitor_state: Dict[str, Any] = {"value": None, "ts": 0.0}
        self.last_attempts: List[str] = []

    @staticmethod
    def _cache_key(video_id: str, quality: str) -> str:
        return f"{video_id}:{normalize_quality(quality)}"

    def cached(self, video_id: str, quality: str = "high") -> Optional[Dict[str, Any]]:
        if not is_allowed_video_id(video_id):
            return None
        key = self._cache_key(video_id, quality)
        now = self.clock()
        with self._cache_lock:
            entry = self._cache.get(key)
            if entry is None:
                return None
            if is_url_entry_fresh(entry, now, self.cache_margin):
                self._cache.move_to_end(key)
                return entry
            self._cache.pop(key, None)
            return None

    def _store_cache(self, key: str, result: Dict[str, Any]) -> Dict[str, Any]:
        entry = dict(result)
        entry["cached_at"] = self.clock()
        if not is_url_entry_fresh(entry, entry["cached_at"], self.cache_margin):
            return result
        with self._cache_lock:
            self._cache[key] = entry
            self._cache.move_to_end(key)
            while len(self._cache) > self.cache_capacity:
                self._cache.popitem(last=False)
        return entry

    def invalidate(self, video_id: str, quality: Optional[str] = None) -> bool:
        if not isinstance(video_id, str) or not video_id:
            return False
        with self._cache_lock:
            if quality is not None:
                keys = [self._cache_key(video_id, quality)]
            else:
                prefix = f"{video_id}:"
                keys = [key for key in self._cache if key.startswith(prefix)]
            removed = False
            for key in keys:
                if self._cache.pop(key, None) is not None:
                    removed = True
            return removed

    def clear_cache(self) -> None:
        with self._cache_lock:
            self._cache.clear()

    def _clear_visitor_locked(self) -> None:
        self._visitor_state["value"] = None
        self._visitor_state["ts"] = 0.0
        try:
            self.session.cookies.clear()
        except Exception:
            pass

    def rotate_visitor(self) -> None:
        with self._visitor_lock:
            self._clear_visitor_locked()

    def _get_visitor(self, force: bool = False) -> Optional[str]:
        with self._visitor_lock:
            now = self.clock()
            value = self._visitor_state.get("value")
            age = now - float(self._visitor_state.get("ts") or 0.0)
            if not force and value and 0 <= age < self.visitor_ttl:
                return str(value)
            if force:
                self._clear_visitor_locked()
            try:
                response = self.session.get(
                    WATCH_URL,
                    headers={
                        "User-Agent": DESKTOP_UA,
                        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                        "Accept-Language": "en-US,en;q=0.9",
                    },
                    timeout=(self.timeout[0], min(10.0, max(self.timeout[1], 6.0))),
                )
            except Exception as exc:
                logger.debug("secondary playback visitor fetch failed: %s", exc)
                return str(value) if value else None
            if getattr(response, "status_code", 0) != 200:
                return str(value) if value else None
            text = getattr(response, "text", "") or ""
            match = _VISITOR_RE.search(text)
            token = next((group for group in match.groups() if group), None) if match else None
            if token:
                self._visitor_state["value"] = token
                self._visitor_state["ts"] = now
                return token
            return str(value) if value else None

    def _player_request(
        self,
        profile: ClientProfile,
        video_id: str,
        visitor: Optional[str],
        timeout: Tuple[float, float],
    ) -> Optional[Dict[str, Any]]:
        client_ctx: Dict[str, Any] = {
            "clientName": profile.name,
            "clientVersion": profile.version,
            "userAgent": profile.user_agent,
            "hl": "en",
            "gl": "US",
        }
        client_ctx.update(profile.extra)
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
            "User-Agent": profile.user_agent,
            "X-YouTube-Client-Name": profile.client_id,
            "X-YouTube-Client-Version": profile.version,
            "Accept-Language": "en-US,en;q=0.9",
        }
        if profile.origin_referer:
            headers["Origin"] = "https://www.youtube.com"
            headers["Referer"] = f"https://www.youtube.com/watch?v={video_id}"
        if visitor:
            headers["X-Goog-Visitor-Id"] = visitor
        try:
            response = self.session.post(
                PLAYER_URL, json=payload, headers=headers, timeout=timeout
            )
        except Exception as exc:
            logger.debug("secondary playback %s request failed: %s", profile.name, exc)
            return None
        if getattr(response, "status_code", 0) != 200:
            logger.debug(
                "secondary playback %s HTTP %s", profile.name, getattr(response, "status_code", "?")
            )
            return None
        try:
            data = response.json()
        except Exception:
            return None
        return data if isinstance(data, dict) else None

    def _attempt_profile(
        self,
        profile: ClientProfile,
        video_id: str,
        visitor: Optional[str],
        quality: str,
        remaining: float,
    ) -> Tuple[Optional[Dict[str, Any]], str]:
        read_timeout = max(MIN_REQUEST_SECONDS, min(self.timeout[1], remaining))
        connect_timeout = max(0.2, min(self.timeout[0], read_timeout))
        data = self._player_request(
            profile, video_id, visitor, (connect_timeout, read_timeout)
        )
        if not data:
            return None, "no_data"
        result = extract_player_result(
            data,
            profile,
            video_id,
            quality,
            signature_decoder=self.signature_decoder,
            nsig_decoder=self.nsig_decoder,
        )
        if result:
            return result, "ok"
        playability = data.get("playabilityStatus") if isinstance(data, dict) else {}
        status = str((playability or {}).get("status") or "no_audio")
        return None, status

    def _finish_attempts(
        self, result: Dict[str, Any], attempts: List[str], video_id: str, profile: ClientProfile
    ) -> Dict[str, Any]:
        attempts.append(f"{profile.name}:ok")
        result = dict(result)
        result["clients_tried"] = list(attempts)
        self.last_attempts = list(attempts)
        logger.info(
            "Secondary playback resolved %s via %s (itag=%s, source=%s)",
            video_id,
            profile.name,
            result.get("itag"),
            result.get("source"),
        )
        return result

    def _resolve_uncached(self, video_id: str, quality: str) -> Optional[Dict[str, Any]]:
        deadline = self.clock() + self.total_budget
        attempts: List[str] = []
        for profile in self.profiles:
            remaining = deadline - self.clock()
            if remaining < MIN_REQUEST_SECONDS:
                attempts.append(f"{profile.name}:budget_exhausted")
                break
            visitor = self._get_visitor() if profile.needs_visitor else None
            if profile.needs_visitor and not visitor:
                attempts.append(f"{profile.name}:no_visitor")
                continue
            result, status = self._attempt_profile(
                profile, video_id, visitor, quality, remaining
            )
            if result:
                return self._finish_attempts(result, attempts, video_id, profile)
            attempts.append(f"{profile.name}:{status}")
            # Visitor-backed profiles (VISIONOS) can get challenged on an aged
            # identity. Rotate once and retry with a fresh watch-page session.
            if profile.needs_visitor:
                remaining = deadline - self.clock()
                if remaining >= MIN_REQUEST_SECONDS:
                    fresh_visitor = self._get_visitor(force=True)
                    if fresh_visitor and fresh_visitor != visitor:
                        result, retry_status = self._attempt_profile(
                            profile, video_id, fresh_visitor, quality, remaining
                        )
                        if result:
                            return self._finish_attempts(result, attempts, video_id, profile)
                        attempts.append(f"{profile.name}:{retry_status}")
        self.last_attempts = list(attempts)
        logger.debug("Secondary playback failed for %s: %s", video_id, ", ".join(attempts))
        return None

    def resolve(
        self, video_id: str, quality: str = "high", force_refresh: bool = False
    ) -> Optional[Dict[str, Any]]:
        if not is_allowed_video_id(video_id):
            return None
        q = normalize_quality(quality)
        if force_refresh:
            self.invalidate(video_id, q)
        hit = self.cached(video_id, q)
        if hit is not None:
            return hit

        key = self._cache_key(video_id, q)
        owner = False
        with self._inflight_lock:
            future = self._inflight.get(key)
            if future is None:
                future = Future()
                self._inflight[key] = future
                owner = True
        if not owner:
            try:
                return future.result(timeout=self.total_budget + 5.0)
            except Exception:
                return None

        result: Optional[Dict[str, Any]] = None
        try:
            result = self._resolve_uncached(video_id, q)
            if result is not None:
                result = self._store_cache(key, result)
        except Exception as exc:
            logger.debug("Secondary playback resolve crashed for %s: %s", video_id, exc)
            result = None
        finally:
            try:
                future.set_result(result)
            except Exception:
                pass
            with self._inflight_lock:
                if self._inflight.get(key) is future:
                    self._inflight.pop(key, None)
        return result

    def prefetch(self, video_id: str, quality: str = "high") -> Optional[threading.Thread]:
        """Starts a background resolve (no-op when a fresh URL is cached)."""
        if not is_allowed_video_id(video_id) or self.cached(video_id, quality) is not None:
            return None

        def _run() -> None:
            try:
                self.resolve(video_id, quality)
            except Exception:
                pass

        thread = threading.Thread(
            target=_run,
            daemon=True,
            name=f"secondary-prefetch-{video_id}",
        )
        thread.start()
        return thread


_DEFAULT_RESOLVER: Optional[SecondaryPlaybackResolver] = None
_DEFAULT_RESOLVER_LOCK = threading.Lock()


def get_default_resolver() -> SecondaryPlaybackResolver:
    global _DEFAULT_RESOLVER
    with _DEFAULT_RESOLVER_LOCK:
        if _DEFAULT_RESOLVER is None:
            _DEFAULT_RESOLVER = SecondaryPlaybackResolver()
        return _DEFAULT_RESOLVER


def reset_default_resolver() -> None:
    """Drops the module singleton (primarily for tests)."""
    global _DEFAULT_RESOLVER
    with _DEFAULT_RESOLVER_LOCK:
        _DEFAULT_RESOLVER = None
