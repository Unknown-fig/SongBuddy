"""Lyrics finder / worker engine for SongBuddy.

Lyric subsystem design notes:

* Provider registry with configurable priority and enable flags.
* Two selection modes: ``provider_order`` (first provider that answers wins)
  and ``best_timing`` (word-synced > line-synced > plain, then closeness of
  track duration to the requested duration).
* Format parsers for LRC, enhanced LRC (word timings), TTML and the LRCLIB
  Lyricsfile YAML subset.
* SQLite cache + FTS5 (trigram, LIKE fallback) for instant repeat lookups and
  local lyrics search.
* Per-track timing offsets and persisted lyric settings.
* Bounded daemon prefetch worker (next tracks are fetched in the background).
* User supplied lyrics can be validated and saved ("add lyrics").
"""

from __future__ import annotations

import html
import json
import logging
import os
import queue
import re
import sqlite3
import threading
import time
import unicodedata
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple, Union

import requests

logger = logging.getLogger("songbuddy.lyrics_engine")

# ---------------------------------------------------------------------------
# Text / metadata matching helpers
# ---------------------------------------------------------------------------

GENERIC_ARTISTS = {
    "", "unknown", "unknown artist", "release", "release - topic", "topic",
    "various artists", "va", "artist", "official", "auto generated",
}

_BRACKET_RE = re.compile(r"[\(\[\{].*?[\)\]\}]")
_VERSION_MARKERS = (
    "remix", "live", "cover", "sped up", "speed up", "slowed", "nightcore",
    "instrumental", "karaoke", "8d", "acoustic", "demo", "reverb", "mashup",
)
_STOP_WORDS = {"the", "a", "an", "and", "of", "feat", "ft", "featuring", "with", "by", "x"}

MAX_CACHE_TEXT_CHARS = 120_000
DEFAULT_PROVIDER_ORDER = [
    "lrclib", "lyricsplus", "lrcred",
    "zarz", "paxsenix", "qqmusic", "genius",
]
DEFAULT_SETTINGS: Dict[str, Any] = {
    "timing_mode": "best_timing",
    "font_scale": 100,
    "keep_screen_on": False,
    "line_in_player": False,
    "global_offset_ms": 0,
    "multi_person": True,
    "show_translation": False,
    "show_transliteration": False,
}
OFFSET_MIN_MS = -30000
OFFSET_MAX_MS = 30000


def _norm_text(value: Any) -> str:
    if value is None:
        return ""
    text = unicodedata.normalize("NFKC", str(value)).lower().strip()
    text = _BRACKET_RE.sub(" ", text)
    text = re.sub(r"\s*[-–—|]\s*(?:remaster(?:ed)?|live|official.*|audio|video|lyrics?)\s*$", " ", text)
    text = text.replace("&", " and ")
    text = re.sub(r"[^\w\s]", " ", text, flags=re.UNICODE)
    return re.sub(r"\s+", " ", text).strip()


def norm_title(value: Any) -> str:
    text = _norm_text(value)
    # Strip trailing "feat ..." style tokens that survived bracketed cleanup.
    text = re.sub(r"\s+(?:feat|ft|featuring)\s+.+$", "", text)
    return text.strip()


def norm_artist(value: Any) -> str:
    text = _norm_text(value)
    for suffix in (" topic", " official", " vevo"):
        if text.endswith(suffix):
            text = text[: -len(suffix)].strip()
    return text


def track_key(title: str, artist: str) -> str:
    return f"{norm_title(title)}|{norm_artist(artist)}"


_TITLE_NOISE_RE = re.compile(
    r"(?:\s+|^)(?:official\s+(?:music\s+)?(?:video|audio)|official\s+lyric\s+video|lyric\s+video|lyrics?|visualizer|hd|4k)\s*$",
    re.IGNORECASE,
)


def _search_title_variants(title: Any, artist: Any) -> set:
    """Cache keys a search hit could be stored under (best-effort, punctuation tolerant)."""
    raw_title = str(title or "").strip()
    raw_artist = str(artist or "").strip()
    if not raw_title:
        return set()
    keys = {track_key(raw_title, raw_artist)}
    if raw_artist:
        keys.add(track_key(raw_title, ""))
    cleaned = raw_title
    for _ in range(3):
        nxt = _TITLE_NOISE_RE.sub("", cleaned).strip()
        if nxt == cleaned:
            break
        cleaned = nxt
    if cleaned and cleaned != raw_title:
        keys.add(track_key(cleaned, raw_artist))
        keys.add(track_key(cleaned, ""))
    base_title = cleaned or raw_title
    parts = re.split(r"\s+[-–—|]\s+", base_title, maxsplit=1)
    if len(parts) == 2 and parts[0].strip() and parts[1].strip():
        left, right = parts[0].strip(), parts[1].strip()
        keys.add(track_key(right, raw_artist or left))
        keys.add(track_key(right, left))
        keys.add(track_key(right, ""))
        keys.add(track_key(left, raw_artist or right))
    # Punctuation-insensitive fallback: "We're" vs "We re" normalize differently
    # when one side kept an apostrophe in the raw cache key title.
    stripped = re.sub(r"['’`]", "", base_title)
    if stripped != base_title:
        keys.add(track_key(stripped, raw_artist))
        keys.add(track_key(stripped, ""))
    return {k for k in keys if k and not k.startswith("|")}


def _content_tokens(normalized: str) -> List[str]:
    return [w for w in normalized.split() if w and w not in _STOP_WORDS]


def is_valid_match(
    target_title: str,
    target_artist: str,
    cand_title: Any,
    cand_artist: Any,
    target_duration: Optional[float] = None,
    cand_duration: Optional[float] = None,
) -> bool:
    """Rejects provider hits whose title/artist/duration do not match the request."""
    nt = norm_title(target_title)
    nct = norm_title(cand_title)
    if not nt or not nct:
        return False
    # Reject alternate versions (remix/live/cover/...) unless the user asked for them.
    raw_target = " " + re.sub(r"[^\w\s]", " ", str(target_title or "").lower()) + " "
    raw_cand = " " + re.sub(r"[^\w\s]", " ", str(cand_title or "").lower()) + " "
    for marker in _VERSION_MARKERS:
        if f" {marker} " in raw_cand and f" {marker} " not in raw_target:
            return False
    c_lower = " " + nt + " "
    nct_lower = " " + nct + " "
    for marker in _VERSION_MARKERS:
        if f" {marker} " in nct_lower and f" {marker} " not in c_lower:
            return False
    if nt != nct:
        target_tokens = set(_content_tokens(nt))
        cand_tokens = set(_content_tokens(nct))
        if not target_tokens:
            return False
        overlap = len(target_tokens & cand_tokens) / len(target_tokens)
        if overlap < 0.6 and nt not in nct and nct not in nt:
            return False

    na = norm_artist(target_artist)
    nca = norm_artist(cand_artist)
    if na and na not in GENERIC_ARTISTS and nca and nca not in GENERIC_ARTISTS:
        if na not in nca and nca not in na:
            a_tokens = set(_content_tokens(na))
            c_tokens = set(_content_tokens(nca))
            if not (a_tokens & c_tokens):
                return False

    if target_duration and cand_duration:
        try:
            t_dur = float(target_duration)
            c_dur = float(cand_duration)
            if c_dur > 4000:  # milliseconds accidentally passed as seconds
                c_dur /= 1000.0
            if t_dur > 0 and c_dur > 0 and abs(t_dur - c_dur) > max(12.0, t_dur * 0.10):
                return False
        except (TypeError, ValueError):
            pass
    return True


# ---------------------------------------------------------------------------
# Timestamp / format parsers
# ---------------------------------------------------------------------------

_LRC_LINE_TAG = re.compile(r"\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]")
_LRC_WORD_TAG = re.compile(r"<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>")
_LRC_OFFSET_TAG = re.compile(r"^\[offset:\s*([+-]?\d+)\s*\]$", re.IGNORECASE)
_META_TAG = re.compile(r"^\[(ti|ar|al|by|re|ve|length|lang|language|tool|offset|la|id|isrc):", re.IGNORECASE)


def _frac_seconds(frac: Optional[str]) -> float:
    if not frac:
        return 0.0
    if len(frac) == 1:
        ms = int(frac) * 100
    elif len(frac) == 2:
        ms = int(frac) * 10
    else:
        ms = int(frac[:3])
    return ms / 1000.0


def _tag_seconds(mins: str, secs: str, frac: Optional[str]) -> float:
    return int(mins) * 60 + int(secs) + _frac_seconds(frac)


def _finalize_words(words: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    cleaned: List[Dict[str, Any]] = []
    for w in words:
        try:
            t = float(w.get("time"))
        except (TypeError, ValueError):
            continue
        raw = str(w.get("text") or "")
        raw = re.sub(r"[ \t\r\n]+", " ", raw)
        if not raw.strip():
            continue
        cleaned.append({"time": round(t, 3), "text": raw})
    cleaned.sort(key=lambda w: w["time"])
    if len(cleaned) < 2:
        return []
    out: List[Dict[str, Any]] = []
    for idx, w in enumerate(cleaned):
        stripped = w["text"].strip()
        had_trailing = w["text"].endswith(" ")
        nxt = cleaned[idx + 1]["text"].strip() if idx + 1 < len(cleaned) else ""
        nxt_ascii = bool(nxt) and ord(nxt[0]) < 128 and (nxt[0].isalnum() or nxt[0] in "'\"([" )
        cur_ascii = bool(stripped) and ord(stripped[-1]) < 128 and (stripped[-1].isalnum() or stripped[-1] in ".,!?;:'\")]")
        needs_space = bool(nxt) and (had_trailing or (cur_ascii and nxt_ascii))
        out.append({"time": w["time"], "text": stripped + (" " if needs_space and nxt else "")})
    return out


def _finalize_line(time_s: float, text: str, words: Optional[List[Dict[str, Any]]] = None) -> Optional[Dict[str, Any]]:
    clean_words = _finalize_words(words or [])
    if clean_words:
        line_text = "".join(w["text"] for w in clean_words).strip()
    else:
        line_text = re.sub(r"\s+", " ", (text or "").replace("\u200b", "")).strip()
    if not line_text:
        return None
    if line_text in {"♪", "♫", "♬", "..."}:
        return None
    return {"time": round(max(0.0, float(time_s)), 3), "text": line_text, "words": clean_words}


def parse_lrc(text: Optional[str]) -> List[Dict[str, Any]]:
    """Parses LRC and enhanced LRC (``<mm:ss.xx>`` word timestamps) into lines."""
    if not text or not isinstance(text, str):
        return []
    text = text.replace("\ufeff", "").replace("\r\n", "\n").replace("\r", "\n")
    offset_seconds = 0.0
    parsed: List[Dict[str, Any]] = []
    for raw in text.split("\n"):
        raw = raw.strip()
        if not raw:
            continue
        m_off = _LRC_OFFSET_TAG.match(raw)
        if m_off:
            # LRC [offset:+ms] means lyrics should appear ms earlier.
            offset_seconds = -int(m_off.group(1)) / 1000.0
            continue
        times: List[float] = []
        rest = raw
        while True:
            m = _LRC_LINE_TAG.match(rest)
            if not m:
                break
            times.append(_tag_seconds(m.group(1), m.group(2), m.group(3)))
            rest = rest[m.end():]
        if not times:
            continue  # metadata tag or unsupported line
        if _META_TAG.match(raw) and not rest.strip():
            continue
        rest = rest.strip()
        words: List[Dict[str, Any]] = []
        first_word = _LRC_WORD_TAG.search(rest)
        if first_word:
            # Keep any text before the first word tag attached to the line start.
            pieces: List[Tuple[float, str]] = []
            if first_word.start() > 0:
                lead = rest[: first_word.start()].strip()
                if lead:
                    pieces.append((times[0], lead + " "))
            pos = first_word.start()
            while True:
                m = _LRC_WORD_TAG.search(rest, pos)
                if not m:
                    break
                wt = _tag_seconds(m.group(1), m.group(2), m.group(3))
                next_m = _LRC_WORD_TAG.search(rest, m.end())
                seg = rest[m.end(): next_m.start() if next_m else len(rest)]
                pieces.append((wt, seg))
                if not next_m:
                    break
                pos = next_m.start()
            words = [{"time": t, "text": seg} for t, seg in pieces]
            plain_line = re.sub(r"<[^>]+>", "", rest).strip()
        else:
            plain_line = rest
        for t in times:
            line = _finalize_line(t + offset_seconds, plain_line, words)
            if line:
                parsed.append(line)
    parsed.sort(key=lambda l: (l["time"], l["text"]))
    # Drop exact duplicates caused by repeated timestamps.
    deduped: List[Dict[str, Any]] = []
    seen = set()
    for line in parsed:
        key = (round(line["time"], 2), line["text"])
        if key in seen:
            continue
        seen.add(key)
        deduped.append(line)
    return deduped


def _unquote_yaml(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
        inner = value[1:-1]
        if value[0] == '"':
            try:
                return json.loads(value)
            except Exception:
                return inner.replace('\\"', '"').replace("\\n", "\n")
        return inner.replace("''", "'")
    return value


def parse_lyricsfile(text: Optional[str]) -> List[Dict[str, Any]]:
    """Parses the YAML-ish ``lyricsfile`` payload returned by LRCLIB (word timings)."""
    if not text or not isinstance(text, str):
        return []
    lines: List[Dict[str, Any]] = []
    current: Optional[Dict[str, Any]] = None
    in_words = False
    current_word: Optional[Dict[str, Any]] = None
    for raw in text.replace("\r\n", "\n").split("\n"):
        if not raw.strip() or raw.strip().startswith("#"):
            continue
        indent = len(raw) - len(raw.lstrip(" "))
        stripped = raw.strip()
        if indent == 0:
            in_words = False
            current_word = None
            if stripped.startswith("- text:"):
                if current is not None:
                    lines.append(current)
                current = {"text": _unquote_yaml(stripped[len("- text:"):]), "start_ms": None, "end_ms": None, "words": []}
            elif stripped in ("lines:", "metadata:") or stripped.startswith(("version:", "metadata:")):
                continue
            else:
                continue
            continue
        if current is None:
            continue
        if indent == 2:
            if stripped == "words:" or stripped.startswith("words:"):
                in_words = True
                current_word = None
            elif stripped.startswith("- text:"):
                in_words = True
                current_word = {"text": _unquote_yaml(stripped[len("- text:"):]), "start_ms": None}
                current["words"].append(current_word)
            elif stripped.startswith("start_ms:"):
                if in_words and current_word is not None:
                    current_word["start_ms"] = _safe_int(stripped.split(":", 1)[1])
                else:
                    current["start_ms"] = _safe_int(stripped.split(":", 1)[1])
            elif stripped.startswith("end_ms:"):
                if not in_words:
                    current["end_ms"] = _safe_int(stripped.split(":", 1)[1])
            elif not stripped.startswith(("words", "start_ms", "end_ms")):
                in_words = False
        elif indent >= 4 and in_words and current_word is not None:
            if stripped.startswith("start_ms:"):
                current_word["start_ms"] = _safe_int(stripped.split(":", 1)[1])
    if current is not None:
        lines.append(current)

    out: List[Dict[str, Any]] = []
    for item in lines:
        start_ms = item.get("start_ms")
        if start_ms is None and item.get("words"):
            start_ms = item["words"][0].get("start_ms")
        if start_ms is None:
            continue
        words = [
            {"time": (w.get("start_ms") or start_ms) / 1000.0, "text": w.get("text") or ""}
            for w in item.get("words", [])
            if w.get("start_ms") is not None
        ]
        line = _finalize_line(start_ms / 1000.0, item.get("text") or "", words)
        if line:
            out.append(line)
    out.sort(key=lambda l: l["time"])
    return out


def _safe_int(value: Any) -> Optional[int]:
    try:
        return int(float(str(value).strip()))
    except (TypeError, ValueError):
        return None


def _local_tag(tag: Any) -> str:
    return str(tag).split("}")[-1].lower()


def _parse_ttml_time(value: Any) -> Optional[float]:
    if value is None:
        return None
    raw = str(value).strip()
    if not raw:
        return None
    try:
        if raw.endswith("s") and ":" not in raw:
            return float(raw[:-1])
        if raw.endswith("ms"):
            return float(raw[:-2]) / 1000.0
        parts = raw.split(":")
        total = 0.0
        for part in parts:
            total = total * 60.0 + float(part)
        return total
    except (TypeError, ValueError):
        return None


def parse_ttml(text: Optional[str]) -> List[Dict[str, Any]]:
    """Parses Apple Music style TTML into timed lines with optional word spans."""
    if not text or not isinstance(text, str):
        return []
    cleaned = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", text.replace("\ufeff", "")).strip()
    cleaned = re.sub(r"^<\?xml[^>]*\?>", "", cleaned).strip()
    if not cleaned:
        return []
    try:
        root = ET.fromstring(cleaned)
    except ET.ParseError:
        return []
    lines: List[Dict[str, Any]] = []
    for p in root.iter():
        if _local_tag(p.tag) != "p":
            continue
        begin = _parse_ttml_time(p.attrib.get("begin") or p.attrib.get("t"))
        if begin is None:
            continue
        spans = []
        for sp in p.iter():
            if _local_tag(sp.tag) != "span":
                continue
            if any(_local_tag(child.tag) == "span" for child in list(sp)):
                continue  # parent span; leaf spans carry the word timings
            spans.append(sp)
        words: List[Dict[str, Any]] = []
        if spans:
            last_t = begin
            for sp in spans:
                wt = _parse_ttml_time(sp.attrib.get("begin") or sp.attrib.get("t"))
                if wt is None:
                    wt = last_t
                last_t = wt
                wtxt = "".join(sp.itertext())
                if wtxt.strip():
                    words.append({"time": wt, "text": wtxt})
            plain = "".join("".join(sp.itertext()) for sp in spans)
        else:
            plain = "".join(p.itertext())
        line = _finalize_line(begin, plain, words)
        if line:
            lines.append(line)
    lines.sort(key=lambda l: l["time"])
    return lines


def parse_lyricsplus(data: Any) -> List[Dict[str, Any]]:
    """Parses the LyricsPlus /v2/lyrics/get JSON payload (syllable/word timings in ms)."""
    if not isinstance(data, dict):
        return []
    items = data.get("lyrics")
    if not isinstance(items, list):
        return []
    lines: List[Dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        t_ms = _safe_int(item.get("time"))
        if t_ms is None:
            continue
        line_time = t_ms / 1000.0
        raw_words = item.get("syllabus") or item.get("syllables") or item.get("words") or []
        words: List[Dict[str, Any]] = []
        if isinstance(raw_words, list):
            for w in raw_words:
                if not isinstance(w, dict):
                    continue
                w_ms = _safe_int(w.get("time") if w.get("time") is not None else w.get("start"))
                if w_ms is None:
                    continue
                wt = w_ms / 1000.0
                if wt + 0.5 < line_time:
                    wt += line_time  # relative word time
                wtxt = str(w.get("text") or w.get("word") or w.get("syllable") or "")
                if wtxt.strip():
                    words.append({"time": wt, "text": wtxt})
        line = _finalize_line(line_time, str(item.get("text") or ""), words)
        if line:
            lines.append(line)
    lines.sort(key=lambda l: l["time"])
    return lines


def plain_text_from_lines(lines: Iterable[Dict[str, Any]]) -> str:
    return "\n".join(str(line.get("text") or "").strip() for line in lines if str(line.get("text") or "").strip())


def _fmt_ts(seconds: float, decimals: int = 2) -> str:
    seconds = max(0.0, float(seconds))
    mins = int(seconds // 60)
    secs = seconds - mins * 60
    width = 3 + decimals  # "SS." + decimals
    return f"{mins:02d}:{secs:0{width}.{decimals}f}"


def lines_to_lrc(lines: List[Dict[str, Any]], enhanced: bool = True) -> str:
    """Serialises parsed lines to LRC (or enhanced LRC when word timings exist)."""
    out: List[str] = []
    for line in lines:
        t = float(line.get("time") or 0.0)
        words = line.get("words") or []
        if enhanced and isinstance(words, list) and len(words) >= 2:
            parts = [f"[{_fmt_ts(t, 2)}]"]
            for w in words:
                parts.append(f"<{_fmt_ts(float(w.get('time') or t), 3)}>{w.get('text') or ''}")
            out.append("".join(parts).rstrip())
        else:
            out.append(f"[{_fmt_ts(t, 2)}]{line.get('text') or ''}")
    return "\n".join(out)


def lines_have_word_sync(lines: List[Dict[str, Any]]) -> bool:
    return any(isinstance(l.get("words"), list) and len(l["words"]) >= 2 for l in lines)


_OPTIONAL_LINE_TEXT_FIELDS = (
    "agent", "agentLabel", "agentType", "structure", "key",
    "translation", "transliteration", "translationLang",
    "transliterationLang", "language",
)


def _normalize_lines_for_storage(lines: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for line in lines:
        if not isinstance(line, dict):
            continue
        try:
            t = float(line.get("time"))
        except (TypeError, ValueError):
            continue
        text = str(line.get("text") or "").strip()
        if not text:
            continue
        words = _finalize_words([
            {"time": w.get("time"), "text": w.get("text")}
            for w in (line.get("words") or [])
            if isinstance(w, dict)
        ])
        item: Dict[str, Any] = {"time": round(max(0.0, t), 3), "text": text, "words": words}
        for field in _OPTIONAL_LINE_TEXT_FIELDS:
            raw = line.get(field)
            if raw is None:
                continue
            val = str(raw).strip()
            if val:
                item[field] = val
        if line.get("background"):
            item["background"] = True
        out.append(item)
    out.sort(key=lambda l: l["time"])
    return out


def _derive_language_meta(lines: Iterable[Dict[str, Any]]) -> Dict[str, Any]:
    """Summarises speaker / translation / transliteration metadata from stored lines."""
    language = ""
    translation_lang = ""
    transliteration_lang = ""
    has_translation = False
    has_transliteration = False
    agents: List[Dict[str, str]] = []
    seen_agents: set = set()
    for line in lines or []:
        if not isinstance(line, dict):
            continue
        if not language:
            lang = str(line.get("language") or "").strip()
            if lang:
                language = lang
        if line.get("translation"):
            has_translation = True
            if not translation_lang:
                translation_lang = str(line.get("translationLang") or "").strip()
        if line.get("transliteration"):
            has_transliteration = True
            if not transliteration_lang:
                transliteration_lang = str(line.get("transliterationLang") or "").strip()
        aid = str(line.get("agent") or "").strip()
        if aid and aid not in seen_agents:
            seen_agents.add(aid)
            label = str(line.get("agentLabel") or "").strip() or aid
            atype = str(line.get("agentType") or "").strip()
            agents.append({"id": aid, "label": label, "type": atype})
    return {
        "language": language,
        "translationLang": translation_lang,
        "transliterationLang": transliteration_lang,
        "agents": agents,
        "hasMultiPerson": len(agents) >= 2,
        "hasTranslation": has_translation,
        "hasTransliteration": has_transliteration,
    }


# ---------------------------------------------------------------------------
# HTTP layer and providers
# ---------------------------------------------------------------------------

_thread_local = threading.local()
_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0 Safari/537.36 SongBuddyLyrics/1.0"
)


def _http() -> requests.Session:
    session = getattr(_thread_local, "session", None)
    if session is None:
        session = requests.Session()
        session.headers.update({"User-Agent": _UA, "Accept": "application/json, text/plain, */*"})
        _thread_local.session = session
    return session


def _provider_result(
    provider: str,
    fmt: str,
    lines: List[Dict[str, Any]],
    *,
    title: str,
    artist: str,
    album: str = "",
    duration: Optional[float] = None,
    plain: str = "",
) -> Optional[Dict[str, Any]]:
    lines = _normalize_lines_for_storage(lines)
    if not lines and not plain.strip():
        return None
    has_words = lines_have_word_sync(lines)
    if not lines and plain.strip():
        fmt = "plain"
    elif has_words:
        fmt = "elrc"
    else:
        fmt = "lrc"
    payload = {
        "provider": provider,
        "format": fmt,
        "hasWordSync": has_words,
        "lines": lines,
        "plainLyrics": plain_text_from_lines(lines) if lines else plain.strip(),
        "syncedLyrics": lines_to_lrc(lines, enhanced=True) if lines else None,
        "title": title,
        "artist": artist,
        "album": album,
        "duration": float(duration) if duration else None,
    }
    payload.update(_derive_language_meta(lines))
    return payload


def _fetch_lrclib(title: str, artist: str, duration: Optional[float]) -> Optional[Dict[str, Any]]:
    session = _http()
    data: Optional[Dict[str, Any]] = None
    if artist:
        params: Dict[str, Any] = {"track_name": title, "artist_name": artist}
        if duration:
            params["duration"] = int(round(duration))
        try:
            resp = session.get("https://lrclib.net/api/get", params=params, timeout=(2.5, 6.0))
            if resp.status_code == 200:
                cand = resp.json()
                if isinstance(cand, dict) and is_valid_match(
                    title, artist,
                    cand.get("trackName") or cand.get("name"), cand.get("artistName"),
                    duration, cand.get("duration"),
                ):
                    data = cand
        except Exception as exc:  # noqa: BLE001 - provider failures must not break the chain
            logger.debug("lrclib /get failed: %s", exc)

    if data is None:
        q = f"{title} {artist}".strip()
        if q:
            try:
                resp = session.get("https://lrclib.net/api/search", params={"q": q}, timeout=(2.5, 6.0))
                if resp.status_code == 200:
                    hits = resp.json()
                    if isinstance(hits, list):
                        for hit in hits[:8]:
                            if not isinstance(hit, dict):
                                continue
                            if is_valid_match(
                                title, artist,
                                hit.get("trackName") or hit.get("name"), hit.get("artistName"),
                                duration, hit.get("duration"),
                            ):
                                data = hit
                                break
            except Exception as exc:  # noqa: BLE001
                logger.debug("lrclib /search failed: %s", exc)
    if data is None:
        return None

    lines: List[Dict[str, Any]] = []
    lyricsfile = data.get("lyricsfile")
    if isinstance(lyricsfile, str) and lyricsfile.strip():
        lines = parse_lyricsfile(lyricsfile)
    if not lines and data.get("syncedLyrics"):
        lines = parse_lrc(data.get("syncedLyrics"))
    plain = str(data.get("plainLyrics") or "")
    return _provider_result(
        "lrclib", "lrc", lines,
        title=str(data.get("trackName") or title),
        artist=str(data.get("artistName") or artist),
        album=str(data.get("albumName") or ""),
        duration=data.get("duration") or duration,
        plain=plain,
    )


def _fetch_lyricsplus(title: str, artist: str, duration: Optional[float]) -> Optional[Dict[str, Any]]:
    session = _http()
    params: Dict[str, Any] = {"title": title, "artist": artist}
    if duration:
        params["duration"] = int(round(duration * 1000))
    try:
        resp = session.get("https://lyricsplus.binimum.org/v2/lyrics/get", params=params, timeout=(2.5, 7.0))
        if resp.status_code != 200:
            return None
        data = resp.json()
    except Exception as exc:  # noqa: BLE001
        logger.debug("lyricsplus failed: %s", exc)
        return None
    if not isinstance(data, dict):
        return None
    meta = data.get("metadata") if isinstance(data.get("metadata"), dict) else {}
    meta_title = meta.get("title") or title
    meta_artist = meta.get("artist") or artist
    total = meta.get("totalDuration")
    cand_dur: Optional[float] = None
    if isinstance(total, (int, float)) and total > 0:
        cand_dur = float(total) / 1000.0 if total > 4000 else float(total)
    if not is_valid_match(title, artist, meta_title, meta_artist, duration, cand_dur):
        return None
    lines = parse_lyricsplus(data)
    return _provider_result(
        "lyricsplus", "lrc", lines,
        title=str(meta_title), artist=str(meta_artist),
        album=str(meta.get("album") or ""), duration=cand_dur or duration,
    )


def _fetch_lrcred(title: str, artist: str, duration: Optional[float]) -> Optional[Dict[str, Any]]:
    session = _http()
    try:
        resp = session.get("https://lrc.red/search.json", params={"q": f"{title} {artist}".strip()}, timeout=(2.5, 6.0))
        if resp.status_code != 200:
            return None
        payload = resp.json()
    except Exception as exc:  # noqa: BLE001
        logger.debug("lrc.red search failed: %s", exc)
        return None
    hits = payload.get("hits") if isinstance(payload, dict) else None
    if not isinstance(hits, list):
        return None
    for hit in hits[:6]:
        if not isinstance(hit, dict):
            continue
        isrc = str(hit.get("isrc") or "").strip()
        if not isrc or not re.fullmatch(r"[A-Za-z0-9]{6,20}", isrc):
            continue
        if not is_valid_match(title, artist, hit.get("title"), hit.get("artist"), duration, hit.get("duration")):
            continue
        lines: List[Dict[str, Any]] = []
        try:
            lrc_resp = session.get(f"https://lrc.red/s/{isrc}.lrc", timeout=(2.5, 6.0))
            if lrc_resp.status_code == 200:
                lines = parse_lrc(lrc_resp.text)
        except Exception as exc:  # noqa: BLE001
            logger.debug("lrc.red lrc fetch failed: %s", exc)
        if not lines:
            try:
                ttml_resp = session.get(f"https://lrc.red/s/{isrc}.ttml", timeout=(2.5, 6.0))
                if ttml_resp.status_code == 200:
                    lines = parse_ttml(ttml_resp.text)
            except Exception as exc:  # noqa: BLE001
                logger.debug("lrc.red ttml fetch failed: %s", exc)
        if lines:
            return _provider_result(
                "lrcred", "lrc", lines,
                title=str(hit.get("title") or title),
                artist=str(hit.get("artist") or artist),
                album=str(hit.get("album") or ""),
                duration=hit.get("duration") or duration,
            )
    return None


# --- Apple Music catalog providers (Zarz-LRC / Paxsenix) -------------------

_ITUNES_SEARCH_URL = "https://itunes.apple.com/search"
_ITUNES_CACHE: Dict[Tuple[str, str, int], Tuple[float, Optional[Dict[str, Any]]]] = {}
_ITUNES_CACHE_LOCK = threading.Lock()
_ITUNES_CACHE_TTL = 300.0
_ITUNES_CACHE_MAX = 64


def _ms_to_seconds(value: Any) -> Optional[float]:
    if value in (None, ""):
        return None
    try:
        num = float(str(value).strip())
    except (TypeError, ValueError):
        return None
    if num <= 0:
        return None
    # Accept either milliseconds (e.g. 200040) or already-seconds (e.g. 200.0).
    return num / 1000.0 if num > 4000 else num


def _itunes_search_song(
    title: str, artist: str, duration: Optional[float],
) -> Optional[Dict[str, Any]]:
    """Resolves the best matching Apple Music song id via the iTunes Search API.

    The top iTunes hit is frequently a remix/live version, so candidates are
    filtered through ``is_valid_match`` (title, artist and duration). Results
    are cached briefly in-process because both Apple Music lyric providers use
    the same lookup for a track.
    """
    dur_key = 0
    if duration:
        try:
            dur_key = int(round(float(duration)))
        except (TypeError, ValueError):
            dur_key = 0
    cache_key = (norm_title(title), norm_artist(artist), dur_key)
    now = time.time()
    with _ITUNES_CACHE_LOCK:
        cached = _ITUNES_CACHE.get(cache_key)
        if cached and now - cached[0] < _ITUNES_CACHE_TTL:
            return dict(cached[1]) if cached[1] else None

    term = f"{title} {artist}".strip()
    match: Optional[Dict[str, Any]] = None
    if term:
        try:
            resp = _http().get(
                _ITUNES_SEARCH_URL,
                params={"term": term, "entity": "song", "limit": 8},
                timeout=(2.0, 4.5),
            )
            if resp.status_code == 200:
                payload = resp.json()
                results = payload.get("results") if isinstance(payload, dict) else None
                if isinstance(results, list):
                    for item in results[:8]:
                        if not isinstance(item, dict):
                            continue
                        if item.get("wrapperType") not in (None, "track"):
                            continue
                        if item.get("kind") not in (None, "song"):
                            continue
                        track_id = str(item.get("trackId") or "").strip()
                        if not track_id.isdigit():
                            continue
                        cand_dur = _ms_to_seconds(item.get("trackTimeMillis"))
                        if not is_valid_match(
                            title, artist, item.get("trackName"), item.get("artistName"),
                            duration, cand_dur,
                        ):
                            continue
                        match = {
                            "id": track_id,
                            "title": str(item.get("trackName") or title),
                            "artist": str(item.get("artistName") or artist),
                            "album": str(item.get("collectionName") or ""),
                            "duration": cand_dur,
                        }
                        break
        except Exception as exc:  # noqa: BLE001 - provider failures must not break the chain
            logger.debug("itunes search failed: %s", exc)

    with _ITUNES_CACHE_LOCK:
        if len(_ITUNES_CACHE) >= _ITUNES_CACHE_MAX:
            for key in [k for k, v in _ITUNES_CACHE.items() if now - v[0] >= _ITUNES_CACHE_TTL]:
                _ITUNES_CACHE.pop(key, None)
            if len(_ITUNES_CACHE) >= _ITUNES_CACHE_MAX:
                oldest = min(_ITUNES_CACHE.items(), key=lambda kv: kv[1][0])[0]
                _ITUNES_CACHE.pop(oldest, None)
        _ITUNES_CACHE[cache_key] = (now, dict(match) if match else None)
    return dict(match) if match else None


def _clean_agent_type(value: Any) -> str:
    atype = str(value or "").strip().lower()
    return atype if atype in ("person", "group", "other") else "other"


def _guess_agent_type(agent_id: str) -> str:
    aid = str(agent_id or "").strip().lower()
    if aid == "v1000":
        return "group"
    if aid == "v2000":
        return "other"
    return "person"


def _build_agent_labels(
    raw_agents: Any, line_agent_ids: List[str]
) -> Dict[str, Dict[str, str]]:
    """Builds stable speaker labels for Apple ``metadata.agents`` entries.

    People become ``Vocal 1``, ``Vocal 2``...; a single group is ``Group``
    (several groups become ``Group 1``...), and ``other`` agents are ``Other``
    or ``Other 1``... when there are several.
    """
    specs: List[Tuple[str, str]] = []
    seen: set = set()
    if isinstance(raw_agents, list):
        for entry in raw_agents:
            if not isinstance(entry, dict):
                continue
            aid = str(entry.get("id") or "").strip()
            if not aid or aid in seen:
                continue
            seen.add(aid)
            specs.append((aid, _clean_agent_type(entry.get("type"))))
    for aid in line_agent_ids:
        if aid and aid not in seen:
            seen.add(aid)
            specs.append((aid, _guess_agent_type(aid)))
    counts = {"person": 0, "group": 0, "other": 0}
    for _, atype in specs:
        counts[atype] += 1
    labels: Dict[str, Dict[str, str]] = {}
    running = {"person": 0, "group": 0, "other": 0}
    for aid, atype in specs:
        running[atype] += 1
        idx = running[atype]
        if atype == "person":
            label = f"Vocal {idx}"
        elif atype == "group":
            label = "Group" if counts["group"] == 1 else f"Group {idx}"
        else:
            label = "Other" if counts["other"] == 1 else f"Other {idx}"
        labels[aid] = {"label": label, "type": atype}
    return labels


def _lang_lines_map(entries: Any) -> Tuple[str, Dict[str, str]]:
    """Returns ``(lang, {line_key: text})`` for the first usable translation block."""
    if not isinstance(entries, list):
        return "", {}
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        lang = str(entry.get("lang") or "").strip()
        raw_lines = entry.get("lines")
        mapping: Dict[str, str] = {}
        if isinstance(raw_lines, list):
            for item in raw_lines:
                if not isinstance(item, dict):
                    continue
                key = str(item.get("key") or "").strip()
                text = re.sub(r"\s+", " ", str(item.get("text") or "")).strip()
                if key and text:
                    mapping[key] = text
        if mapping:
            return lang, mapping
    return "", {}


def _apple_structured_lines(payload: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Parses Apple Music's structured line arrays (Zarz ``lyrics`` /
    Paxsenix ``content``) including agents and translations.

    Timestamps in this structure are always milliseconds, so they are divided
    by 1000 directly instead of using the duration heuristics elsewhere.
    """
    raw_lines = payload.get("lyrics")
    if not isinstance(raw_lines, list) or not raw_lines:
        raw_lines = payload.get("content")
    if not isinstance(raw_lines, list) or not raw_lines:
        return []
    metadata = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
    language = str(metadata.get("language") or "").strip()
    translation_lang, translation_map = _lang_lines_map(metadata.get("translations"))
    transliteration_lang, transliteration_map = _lang_lines_map(metadata.get("transliterations"))

    line_agent_ids: List[str] = []
    for item in raw_lines:
        if not isinstance(item, dict):
            continue
        aid = str(item.get("agent") or "").strip()
        if aid and aid not in line_agent_ids:
            line_agent_ids.append(aid)
    labels = _build_agent_labels(metadata.get("agents"), line_agent_ids)

    lines: List[Dict[str, Any]] = []
    for item in raw_lines:
        if not isinstance(item, dict):
            continue
        raw_start = item.get("timestamp")
        if raw_start is None:
            raw_start = item.get("time")
        try:
            start_s = float(raw_start) / 1000.0
        except (TypeError, ValueError):
            continue
        raw_parts = item.get("text")
        if not isinstance(raw_parts, list):
            raw_parts = item.get("textparts")
        if not isinstance(raw_parts, list):
            raw_parts = []
        words: List[Dict[str, Any]] = []
        pieces: List[str] = []
        for part in raw_parts:
            if isinstance(part, str):
                if part.strip():
                    pieces.append(part)
                continue
            if not isinstance(part, dict):
                continue
            ptxt = str(part.get("text") or "")
            if not ptxt.strip():
                continue
            pieces.append(ptxt)
            try:
                wt = float(part.get("timestamp")) / 1000.0
            except (TypeError, ValueError):
                wt = start_s
            if wt + 0.5 < start_s:
                wt = start_s
            words.append({"time": wt, "text": ptxt})
        fallback_text = re.sub(r"\s+", " ", " ".join(p.strip() for p in pieces)).strip()
        if not fallback_text and not words:
            continue
        line = _finalize_line(start_s, fallback_text, words)
        if not line:
            continue
        key = str(item.get("key") or "").strip()
        aid = str(item.get("agent") or "").strip()
        if aid:
            line["agent"] = aid
            info = labels.get(aid)
            if info:
                line["agentLabel"] = info["label"]
                line["agentType"] = info["type"]
        if key:
            line["key"] = key
            translated = translation_map.get(key)
            if translated:
                line["translation"] = translated
                if translation_lang:
                    line["translationLang"] = translation_lang
            transliterated = transliteration_map.get(key)
            if transliterated:
                line["transliteration"] = transliterated
                if transliteration_lang:
                    line["transliterationLang"] = transliteration_lang
        structure = str(item.get("structure") or "").strip()
        if structure:
            line["structure"] = structure
        if item.get("background"):
            line["background"] = True
        if language:
            line["language"] = language
        lines.append(line)
    lines.sort(key=lambda l: l["time"])
    return lines


def _apple_music_lines(payload: Dict[str, Any]) -> Tuple[List[Dict[str, Any]], str]:
    """Extracts structured lines (agents/translations), then enhanced LRC ->
    TTML -> LRC, or plain text from a Zarz-LRC / Paxsenix Apple Music payload."""
    structured = _apple_structured_lines(payload)
    if structured:
        return structured, ""
    elrc = payload.get("elrc")
    if isinstance(elrc, str) and elrc.strip() and elrc.strip().lower() != "none":
        lines = parse_lrc(elrc)
        if lines:
            return lines, ""
    ttml = payload.get("ttmlContent") or payload.get("ttml")
    if isinstance(ttml, str) and ttml.strip():
        lines = parse_ttml(ttml)
        if lines:
            return lines, ""
    lrc = payload.get("lrc")
    if isinstance(lrc, str) and lrc.strip() and lrc.strip().lower() != "none":
        lines = parse_lrc(lrc)
        if lines:
            return lines, ""
    plain = payload.get("plain")
    if isinstance(plain, str) and plain.strip():
        return [], plain
    return [], ""


def _fetch_zarz(title: str, artist: str, duration: Optional[float]) -> Optional[Dict[str, Any]]:
    match = _itunes_search_song(title, artist, duration)
    if not match:
        return None
    try:
        resp = _http().get(
            "https://api.zarz.moe/apple-music/lyrics",
            params={"id": match["id"], "format": "json", "v": 2, "variant": "auto"},
            timeout=(2.0, 6.0),
        )
        if resp.status_code != 200:
            return None
        data = resp.json()
    except Exception as exc:  # noqa: BLE001
        logger.debug("zarz failed: %s", exc)
        return None
    if not isinstance(data, dict):
        return None
    info = data.get("trackInfo") if isinstance(data.get("trackInfo"), dict) else {}
    cand_title = str(info.get("name") or match["title"])
    cand_artist = str(info.get("artistName") or match["artist"])
    cand_dur = _ms_to_seconds(info.get("durationInMillis")) or match.get("duration")
    if not is_valid_match(title, artist, cand_title, cand_artist, duration, cand_dur):
        return None
    lines, plain = _apple_music_lines(data)
    return _provider_result(
        "zarz", "lrc", lines,
        title=cand_title, artist=cand_artist,
        album=str(info.get("albumName") or match.get("album") or ""),
        duration=cand_dur or duration,
        plain=plain,
    )


def _fetch_paxsenix(title: str, artist: str, duration: Optional[float]) -> Optional[Dict[str, Any]]:
    match = _itunes_search_song(title, artist, duration)
    if not match:
        return None
    try:
        resp = _http().get(
            "https://lyrics.paxsenix.org/apple-music/lyrics",
            params={"id": match["id"]},
            timeout=(2.0, 6.0),
        )
        if resp.status_code != 200:
            return None
        data = resp.json()
    except Exception as exc:  # noqa: BLE001
        logger.debug("paxsenix failed: %s", exc)
        return None
    if not isinstance(data, dict):
        return None
    meta = data.get("metadata") if isinstance(data.get("metadata"), dict) else {}
    cand_dur = _ms_to_seconds(meta.get("duration")) or match.get("duration")
    lines, plain = _apple_music_lines(data)
    return _provider_result(
        "paxsenix", "lrc", lines,
        title=match["title"], artist=match["artist"],
        album=str(match.get("album") or ""),
        duration=cand_dur or duration,
        plain=plain,
    )


# --- QQ Music ---------------------------------------------------------------

def _fetch_qqmusic(title: str, artist: str, duration: Optional[float]) -> Optional[Dict[str, Any]]:
    query = f"{title} {artist}".strip()
    if not query:
        return None
    session = _http()
    try:
        resp = session.get(
            "https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg",
            params={"format": "json", "inCharset": "utf8", "outCharset": "utf-8", "key": query},
            headers={"Referer": "https://y.qq.com/"},
            timeout=(2.0, 5.0),
        )
        if resp.status_code != 200:
            return None
        payload = resp.json()
    except Exception as exc:  # noqa: BLE001
        logger.debug("qqmusic search failed: %s", exc)
        return None
    items = None
    if isinstance(payload, dict):
        items = (((payload.get("data") or {}).get("song") or {}).get("itemlist"))
    if not isinstance(items, list):
        return None
    fetched = 0
    for item in items[:8]:
        if not isinstance(item, dict):
            continue
        mid = str(item.get("mid") or "").strip()
        name = str(item.get("name") or "").strip()
        singer = str(item.get("singer") or "").strip()
        if not mid or not name:
            continue
        if not is_valid_match(title, artist, name, singer, duration, None):
            continue
        fetched += 1
        try:
            lr = session.get(
                "https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg",
                params={
                    "format": "json", "nobase64": 1, "songmid": mid, "g_tk": 5381,
                    "loginUin": 0, "hostUin": 0, "inCharset": "utf8", "outCharset": "utf-8",
                    "notice": 0, "platform": "yqq.json", "needNewCode": 0,
                },
                headers={"Referer": "https://y.qq.com/portal/player.html"},
                timeout=(2.0, 5.0),
            )
            if lr.status_code != 200:
                continue
            lyric_payload = lr.json()
        except Exception as exc:  # noqa: BLE001
            logger.debug("qqmusic lyric fetch failed: %s", exc)
            continue
        if not isinstance(lyric_payload, dict) or _safe_int(lyric_payload.get("retcode")) != 0:
            continue
        raw = lyric_payload.get("lyric")
        if not isinstance(raw, str) or not raw.strip():
            continue
        lines = parse_lrc(html.unescape(raw))
        if lines:
            return _provider_result(
                "qqmusic", "lrc", lines,
                title=name, artist=singer or artist, duration=duration,
            )
        if fetched >= 3:
            break
    return None


# --- Genius (plain text) ----------------------------------------------------

class _GeniusLyricsParser(HTMLParser):
    """Collects text from Genius ``data-lyrics-container`` blocks, skipping
    ``data-exclude-from-selection`` chrome and turning ``<br>`` into newlines."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._stack: List[Tuple[bool, bool]] = []  # (is_container, is_excluded) per <div>
        self._container_depth = 0
        self._excluded_depth = 0
        self._current: Optional[List[str]] = None
        self._blocks: List[str] = []

    def _emitting(self) -> bool:
        return self._current is not None and self._excluded_depth == 0

    def handle_starttag(self, tag: str, attrs: Any) -> None:
        if tag == "br":
            if self._emitting():
                self._current.append("\n")
            return
        if tag != "div":
            return
        attr = dict(attrs)
        is_container = attr.get("data-lyrics-container") == "true"
        is_excluded = attr.get("data-exclude-from-selection") == "true"
        self._stack.append((is_container, is_excluded))
        if is_excluded:
            self._excluded_depth += 1
        if is_container:
            self._container_depth += 1
            if self._container_depth == 1:
                self._current = []

    def handle_startendtag(self, tag: str, attrs: Any) -> None:
        if tag == "br" and self._emitting():
            self._current.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag != "div" or not self._stack:
            return
        is_container, is_excluded = self._stack.pop()
        if is_excluded and self._excluded_depth > 0:
            self._excluded_depth -= 1
        if is_container:
            self._container_depth = max(0, self._container_depth - 1)
            if self._container_depth == 0 and self._current is not None:
                self._blocks.append("".join(self._current))
                self._current = None

    def handle_data(self, data: str) -> None:
        if self._emitting():
            self._current.append(data)

    def text(self) -> str:
        blocks: List[str] = []
        for block in self._blocks:
            text = block.replace("\r", "").replace("\xa0", " ").replace("\u200b", "")
            lines = [ln.strip() for ln in text.split("\n")]
            cleaned = re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip("\n")
            if cleaned.strip():
                blocks.append(cleaned)
        return "\n\n".join(blocks).strip()


def _fetch_genius(title: str, artist: str, duration: Optional[float]) -> Optional[Dict[str, Any]]:
    query = f"{title} {artist}".strip()
    if not query:
        return None
    session = _http()
    try:
        resp = session.get(
            "https://genius.com/api/search/multi",
            params={"q": query},
            timeout=(2.0, 5.0),
        )
        if resp.status_code != 200:
            return None
        payload = resp.json()
    except Exception as exc:  # noqa: BLE001
        logger.debug("genius search failed: %s", exc)
        return None
    sections = []
    if isinstance(payload, dict):
        sections = ((payload.get("response") or {}).get("sections") or [])
    if not isinstance(sections, list):
        return None
    seen_urls: set = set()
    checked = 0
    for section in sections:
        if not isinstance(section, dict):
            continue
        for hit in section.get("hits") or []:
            if not isinstance(hit, dict):
                continue
            result = hit.get("result")
            if not isinstance(result, dict):
                continue
            if hit.get("type") != "song" and result.get("_type") != "song":
                continue
            url = str(result.get("url") or "").strip()
            if not url.startswith("https://genius.com/") or url in seen_urls:
                continue
            seen_urls.add(url)
            cand_title = str(result.get("title") or "")
            primary = result.get("primary_artist") if isinstance(result.get("primary_artist"), dict) else {}
            cand_artist = str(result.get("artist_names") or primary.get("name") or "")
            if not is_valid_match(title, artist, cand_title, cand_artist, duration, None):
                continue
            checked += 1
            try:
                page = session.get(url, timeout=(2.0, 6.0))
            except Exception as exc:  # noqa: BLE001
                logger.debug("genius page fetch failed: %s", exc)
                continue
            if page.status_code != 200 or not page.text:
                continue
            parser = _GeniusLyricsParser()
            try:
                parser.feed(page.text)
                parser.close()
            except Exception as exc:  # noqa: BLE001
                logger.debug("genius page parse failed: %s", exc)
                continue
            text = parser.text()
            if text.strip():
                return _provider_result(
                    "genius", "plain", [],
                    title=cand_title, artist=cand_artist,
                    duration=duration, plain=text,
                )
            if checked >= 3:
                break
    return None


PROVIDERS: Dict[str, Dict[str, Any]] = {
    "lrclib": {
        "id": "lrclib",
        "label": "LRCLIB",
        "kind": "word-sync",
        "description": "Synced, word-synced (Lyricsfile) and plain lyrics with strict metadata matching",
        "fetch": _fetch_lrclib,
    },
    "lyricsplus": {
        "id": "lyricsplus",
        "label": "LyricsPlus",
        "kind": "word-sync",
        "description": "Word/syllable or line synced lyrics aggregator",
        "fetch": _fetch_lyricsplus,
    },
    "lrcred": {
        "id": "lrcred",
        "label": "lrc.red",
        "kind": "word-sync",
        "description": "TTML / enhanced LRC community library",
        "fetch": _fetch_lrcred,
    },
    "zarz": {
        "id": "zarz",
        "label": "Apple Music (Zarz)",
        "kind": "word-sync",
        "description": "Apple Music syllable/word-synced lyrics via Zarz-LRC",
        "fetch": _fetch_zarz,
    },
    "paxsenix": {
        "id": "paxsenix",
        "label": "Apple Music (Paxsenix)",
        "kind": "word-sync",
        "description": "Apple Music syllable/word-synced lyrics via Paxsenix",
        "fetch": _fetch_paxsenix,
    },
    "qqmusic": {
        "id": "qqmusic",
        "label": "QQ Music",
        "kind": "line-sync",
        "description": "QQ Music line-synced LRC lyrics",
        "fetch": _fetch_qqmusic,
    },
    "genius": {
        "id": "genius",
        "label": "Genius",
        "kind": "plain",
        "description": "Genius community lyrics (plain text, no timestamps)",
        "fetch": _fetch_genius,
    },
}


def _quality(result: Optional[Dict[str, Any]]) -> int:
    if not result:
        return 0
    if result.get("hasWordSync") and result.get("syncedLyrics"):
        return 3
    if result.get("syncedLyrics"):
        return 2
    if result.get("plainLyrics"):
        return 1
    return 0


# ---------------------------------------------------------------------------
# Engine (cache, settings, offsets, prefetch worker)
# ---------------------------------------------------------------------------

class LyricsEngine:
    def __init__(self, db_path: Optional[Union[str, Path]] = None):
        default_path = (
            Path("/tmp/songbuddy_lyrics_engine.db")
            if os.getenv("VERCEL")
            else Path(__file__).resolve().parent / "downloads" / ".lyrics_engine.db"
        )
        env_path = os.getenv("LYRICS_ENGINE_DB")
        self.db_path = Path(db_path or env_path or default_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(str(self.db_path), check_same_thread=False, timeout=10.0)
        self._conn.row_factory = sqlite3.Row
        try:
            self._conn.execute("PRAGMA journal_mode=WAL")
            self._conn.execute("PRAGMA synchronous=NORMAL")
        except sqlite3.Error:
            pass
        self._fts_enabled = False
        self._init_schema()
        self._prefetch_queue: "queue.Queue[Optional[Tuple[str, str, Optional[float]]]]" = queue.Queue(maxsize=64)
        self._prefetch_pending: set = set()
        self._prefetch_lock = threading.Lock()
        self._prefetch_workers: List[threading.Thread] = []
        self._providers: Dict[str, Dict[str, Any]] = PROVIDERS

    # -- schema -----------------------------------------------------------
    def _init_schema(self) -> None:
        with self._lock:
            cur = self._conn.cursor()
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS lyrics_cache (
                    track_key TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    artist TEXT NOT NULL,
                    duration REAL,
                    provider TEXT,
                    format TEXT,
                    has_word_sync INTEGER NOT NULL DEFAULT 0,
                    quality INTEGER NOT NULL DEFAULT 0,
                    synced_lrc TEXT,
                    plain TEXT,
                    lines_json TEXT,
                    instrumental INTEGER NOT NULL DEFAULT 0,
                    fetched_at REAL NOT NULL
                )
                """
            )
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS lyrics_offsets (
                    track_key TEXT PRIMARY KEY,
                    offset_ms INTEGER NOT NULL DEFAULT 0,
                    updated_at REAL NOT NULL
                )
                """
            )
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS lyrics_prefs (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                )
                """
            )
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS lyrics_history (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    track_key TEXT NOT NULL,
                    title TEXT NOT NULL,
                    artist TEXT NOT NULL,
                    duration REAL,
                    requested_at REAL NOT NULL
                )
                """
            )
            try:
                cur.execute(
                    """
                    CREATE VIRTUAL TABLE IF NOT EXISTS lyrics_fts
                    USING fts5(track_key UNINDEXED, title, artist, plain, tokenize='trigram')
                    """
                )
                self._fts_enabled = True
            except sqlite3.OperationalError:
                self._fts_enabled = False
            self._conn.commit()

    # -- preferences / provider registry ----------------------------------
    def _pref_get(self, key: str, default: Any = None) -> Any:
        with self._lock:
            row = self._conn.execute("SELECT value FROM lyrics_prefs WHERE key = ?", (key,)).fetchone()
        if not row:
            return default
        try:
            return json.loads(row["value"])
        except Exception:
            return default

    def _pref_set(self, key: str, value: Any) -> None:
        with self._lock:
            self._conn.execute(
                "INSERT INTO lyrics_prefs(key, value) VALUES(?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (key, json.dumps(value)),
            )
            self._conn.commit()

    def provider_order(self) -> List[str]:
        order = self._pref_get("provider_order")
        valid = [p for p in (order if isinstance(order, list) else []) if p in self._providers]
        for pid in DEFAULT_PROVIDER_ORDER:
            if pid not in valid:
                valid.append(pid)
        return valid

    def provider_enabled_map(self) -> Dict[str, bool]:
        raw = self._pref_get("provider_enabled")
        enabled = {pid: True for pid in self._providers}
        if isinstance(raw, dict):
            for pid in self._providers:
                if pid in raw:
                    enabled[pid] = bool(raw[pid])
        if not any(enabled.values()):
            # Never leave the user with zero providers.
            enabled[self.provider_order()[0]] = True
        return enabled

    def enabled_providers(self) -> List[str]:
        enabled = self.provider_enabled_map()
        return [pid for pid in self.provider_order() if enabled.get(pid)]

    def providers_status(self) -> List[Dict[str, Any]]:
        enabled = self.provider_enabled_map()
        order = self.provider_order()
        out = []
        for idx, pid in enumerate(order):
            spec = self._providers[pid]
            out.append({
                "id": pid,
                "label": spec["label"],
                "kind": spec["kind"],
                "description": spec["description"],
                "enabled": enabled.get(pid, True),
                "priority": idx + 1,
            })
        return out

    def get_settings(self) -> Dict[str, Any]:
        settings = dict(DEFAULT_SETTINGS)
        for key in DEFAULT_SETTINGS:
            val = self._pref_get(f"setting:{key}", None)
            if val is not None:
                settings[key] = val
        settings["provider_order"] = self.provider_order()
        settings["provider_enabled"] = self.provider_enabled_map()
        return settings

    def update_settings(self, updates: Dict[str, Any]) -> Dict[str, Any]:
        if not isinstance(updates, dict):
            raise ValueError("Settings payload must be an object.")
        for key in (
            "timing_mode", "font_scale", "keep_screen_on", "line_in_player",
            "global_offset_ms", "multi_person", "show_translation", "show_transliteration",
        ):
            if key not in updates:
                continue
            val = updates[key]
            if key == "timing_mode":
                if val not in ("best_timing", "provider_order"):
                    raise ValueError("timing_mode must be 'best_timing' or 'provider_order'.")
                self._pref_set("setting:timing_mode", val)
            elif key == "global_offset_ms":
                if isinstance(val, str) or val is None:
                    raise ValueError("global_offset_ms must be an integer.")
                self._pref_set("setting:global_offset_ms", self._clean_offset(val))
            elif key == "font_scale":
                if isinstance(val, bool) or not isinstance(val, (int, float)) or int(val) != val:
                    raise ValueError("font_scale must be an integer between 70 and 200.")
                val = int(val)
                if not 70 <= val <= 200:
                    raise ValueError("font_scale must be an integer between 70 and 200.")
                self._pref_set("setting:font_scale", val)
            else:
                if not isinstance(val, bool):
                    raise ValueError(f"{key} must be a boolean.")
                self._pref_set(f"setting:{key}", val)
        if "provider_order" in updates:
            order = updates["provider_order"]
            if not isinstance(order, list) or any(not isinstance(p, str) for p in order):
                raise ValueError("provider_order must be a list of provider ids.")
            unknown = [p for p in order if p not in self._providers]
            if unknown:
                raise ValueError(f"Unknown provider(s): {', '.join(unknown)}")
            clean: List[str] = []
            for p in order:
                if p not in clean:
                    clean.append(p)
            for pid in DEFAULT_PROVIDER_ORDER:
                if pid not in clean:
                    clean.append(pid)
            self._pref_set("provider_order", clean)
        if "provider_enabled" in updates:
            enabled = updates["provider_enabled"]
            if not isinstance(enabled, dict):
                raise ValueError("provider_enabled must be an object.")
            current = self.provider_enabled_map()
            for pid, flag in enabled.items():
                if pid not in self._providers:
                    raise ValueError(f"Unknown provider: {pid}")
                if not isinstance(flag, bool):
                    raise ValueError("provider_enabled values must be booleans.")
                current[pid] = flag
            if not any(current.values()):
                raise ValueError("At least one lyrics provider must stay enabled.")
            self._pref_set("provider_enabled", current)
        return self.get_settings()

    # -- offsets ----------------------------------------------------------
    @staticmethod
    def _clean_offset(offset_ms: Any) -> int:
        if isinstance(offset_ms, bool):
            raise ValueError("offsetMs must be an integer.")
        try:
            val = int(offset_ms)
        except (TypeError, ValueError):
            raise ValueError("offsetMs must be an integer.")
        if float(offset_ms) != val:
            raise ValueError("offsetMs must be an integer.")
        return max(OFFSET_MIN_MS, min(OFFSET_MAX_MS, val))

    def get_offset(self, key: str) -> int:
        with self._lock:
            row = self._conn.execute("SELECT offset_ms FROM lyrics_offsets WHERE track_key = ?", (key,)).fetchone()
        return int(row["offset_ms"]) if row else 0

    def set_offset(self, key: str, offset_ms: Any) -> int:
        offset = self._clean_offset(offset_ms)
        with self._lock:
            self._conn.execute(
                "INSERT INTO lyrics_offsets(track_key, offset_ms, updated_at) VALUES(?, ?, ?) "
                "ON CONFLICT(track_key) DO UPDATE SET offset_ms = excluded.offset_ms, updated_at = excluded.updated_at",
                (key, offset, time.time()),
            )
            self._conn.commit()
        return offset

    # -- cache ------------------------------------------------------------
    def _row_to_payload(
        self,
        row: sqlite3.Row,
        *,
        cached: bool,
        timing_mode: str,
        providers_tried: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        key = row["track_key"]
        try:
            lines = json.loads(row["lines_json"] or "[]")
        except Exception:
            lines = []
        has_words = bool(row["has_word_sync"]) and lines_have_word_sync(lines)
        synced = row["synced_lrc"] if row["synced_lrc"] else None
        if synced and not has_words:
            # Strip any leftover word tags when word sync was disabled/invalid.
            synced = re.sub(r"<[^>]+>", "", synced)
        return {
            "title": row["title"],
            "artist": row["artist"],
            "duration": row["duration"],
            "provider": row["provider"],
            "format": row["format"] or ("plain" if not synced else "lrc"),
            "hasWordSync": has_words,
            "syncedLyrics": synced,
            "plainLyrics": row["plain"] or "",
            "instrumental": bool(row["instrumental"]),
            "lines": lines,
            "offsetMs": self.get_offset(key),
            "timingMode": timing_mode,
            "trackKey": key,
            "cached": cached,
            "providersTried": providers_tried or ([row["provider"]] if row["provider"] and row["provider"] != "user" else []),
            "wordSynced": has_words,
            **_derive_language_meta(lines),
        }

    def _cache_get_row(self, key: str) -> Optional[sqlite3.Row]:
        with self._lock:
            return self._conn.execute("SELECT * FROM lyrics_cache WHERE track_key = ?", (key,)).fetchone()

    def _cache_store(self, key: str, result: Dict[str, Any], title: str, artist: str, duration: Optional[float]) -> None:
        lines = _normalize_lines_for_storage(result.get("lines") or [])
        has_words = lines_have_word_sync(lines)
        synced = result.get("syncedLyrics")
        if synced:
            synced = str(synced)[:MAX_CACHE_TEXT_CHARS]
        plain = str(result.get("plainLyrics") or "")[:MAX_CACHE_TEXT_CHARS]
        if lines:
            plain = plain_text_from_lines(lines)[:MAX_CACHE_TEXT_CHARS]
            if not synced:
                synced = lines_to_lrc(lines, enhanced=has_words)
        provider = str(result.get("provider") or "unknown")
        quality = 3 if has_words and synced else (2 if synced else (1 if plain else 0))
        fmt = "elrc" if quality == 3 else ("lrc" if quality == 2 else "plain")
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO lyrics_cache(
                    track_key, title, artist, duration, provider, format, has_word_sync, quality,
                    synced_lrc, plain, lines_json, instrumental, fetched_at
                ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(track_key) DO UPDATE SET
                    title=excluded.title, artist=excluded.artist, duration=excluded.duration,
                    provider=excluded.provider, format=excluded.format, has_word_sync=excluded.has_word_sync,
                    quality=excluded.quality, synced_lrc=excluded.synced_lrc, plain=excluded.plain,
                    lines_json=excluded.lines_json, instrumental=excluded.instrumental, fetched_at=excluded.fetched_at
                """,
                (
                    key, title, artist, duration, provider, fmt, 1 if has_words else 0, quality,
                    synced, plain, json.dumps(lines, ensure_ascii=False), 1 if result.get("instrumental") else 0,
                    time.time(),
                ),
            )
            if self._fts_enabled:
                try:
                    self._conn.execute("DELETE FROM lyrics_fts WHERE track_key = ?", (key,))
                    self._conn.execute(
                        "INSERT INTO lyrics_fts(track_key, title, artist, plain) VALUES(?, ?, ?, ?)",
                        (key, title, artist, plain[:20000]),
                    )
                except sqlite3.Error as exc:
                    logger.debug("lyrics_fts update failed: %s", exc)
            self._conn.execute(
                "INSERT INTO lyrics_history(track_key, title, artist, duration, requested_at) VALUES(?, ?, ?, ?, ?)",
                (key, title, artist, duration, time.time()),
            )
            self._conn.commit()

    # -- retrieval --------------------------------------------------------
    def _call_provider(self, pid: str, title: str, artist: str, duration: Optional[float]) -> Optional[Dict[str, Any]]:
        spec = self._providers.get(pid)
        if not spec:
            return None
        try:
            result = spec["fetch"](title, artist, duration)
        except Exception as exc:  # noqa: BLE001
            logger.debug("Lyrics provider %s failed: %s", pid, exc)
            return None
        if not isinstance(result, dict):
            return None
        if _quality(result) <= 0:
            return None
        result.setdefault("provider", pid)
        result["provider"] = pid
        return result

    def get_lyrics(
        self,
        title: str,
        artist: str = "",
        duration: Optional[float] = None,
        *,
        timing_mode: Optional[str] = None,
        refresh: bool = False,
        providers: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        title = str(title or "").strip()
        artist = str(artist or "").strip()
        settings = self.get_settings()
        mode = timing_mode if timing_mode in ("best_timing", "provider_order") else settings["timing_mode"]
        if not title:
            return {
                "title": "", "artist": artist, "duration": duration, "provider": None, "format": "none",
                "hasWordSync": False, "syncedLyrics": None, "plainLyrics": "", "instrumental": False,
                "lines": [], "offsetMs": 0, "timingMode": mode, "trackKey": "", "cached": False,
                "providersTried": [], "wordSynced": False, **_derive_language_meta([]),
            }
        key = track_key(title, artist)
        if not refresh:
            row = self._cache_get_row(key)
            if row is not None:
                return self._row_to_payload(row, cached=True, timing_mode=mode)

        order = [p for p in (providers or self.enabled_providers()) if p in self._providers]
        tried: List[str] = []
        chosen: Optional[Dict[str, Any]] = None
        if mode == "provider_order":
            for pid in order:
                tried.append(pid)
                res = self._call_provider(pid, title, artist, duration)
                if res and _quality(res) > 0:
                    chosen = res
                    break
        else:
            candidates: List[Tuple[int, float, int, Dict[str, Any]]] = []
            for idx, pid in enumerate(order):
                tried.append(pid)
                res = self._call_provider(pid, title, artist, duration)
                if not res:
                    continue
                q = _quality(res)
                cand_dur = res.get("duration")
                dur_gap = 9999.0
                try:
                    if duration and cand_dur:
                        dur_gap = abs(float(duration) - float(cand_dur))
                except (TypeError, ValueError):
                    pass
                candidates.append((q, dur_gap, idx, res))
                if q >= 3 and dur_gap <= 3.0:
                    break  # cannot beat word-sync at the same duration
            if candidates:
                candidates.sort(key=lambda item: (-item[0], item[1], item[2]))
                chosen = candidates[0][3]

        if chosen is not None:
            self._cache_store(key, chosen, title, artist, duration)
            row = self._cache_get_row(key)
            if row is not None:
                payload = self._row_to_payload(row, cached=False, timing_mode=mode, providers_tried=tried)
                payload["provider"] = chosen.get("provider")
                return payload

        # Nothing found: do not cache misses indefinitely, return an empty compatible payload.
        return {
            "title": title, "artist": artist, "duration": duration, "provider": None, "format": "none",
            "hasWordSync": False, "syncedLyrics": None, "plainLyrics": "", "instrumental": False,
            "lines": [], "offsetMs": self.get_offset(key), "timingMode": mode, "trackKey": key,
            "cached": False, "providersTried": tried, "wordSynced": False, **_derive_language_meta([]),
        }

    def get_cached(self, title: str, artist: str = "", duration: Optional[float] = None) -> Optional[Dict[str, Any]]:
        key = track_key(title, artist)
        row = self._cache_get_row(key)
        if row is None:
            return None
        return self._row_to_payload(row, cached=True, timing_mode=self.get_settings()["timing_mode"])

    def cached_lyrics_statuses(self, tracks: Iterable[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """Batch cache-only lyric availability for search results (never hits providers).

        Returns a list aligned with ``tracks``; each item is
        ``{"cached": bool, "hasSyncedLyrics": bool, "hasWordSync": bool, "status": "word"|"synced"|"plain"|None}``.
        """
        items = list(tracks or [])
        if not items:
            return []
        variants: List[set] = []
        title_norms: List[str] = []
        all_keys: set = set()
        for track in items:
            if isinstance(track, dict):
                keys = _search_title_variants(track.get("title"), track.get("artist"))
                tnorm = norm_title(track.get("title")) if track.get("title") else ""
            else:
                keys = set()
                tnorm = ""
            variants.append(keys)
            title_norms.append(tnorm)
            all_keys.update(keys)

        ranks = {"plain": 1, "synced": 2, "word": 3}

        def _row_status(row: sqlite3.Row) -> str:
            has_synced = bool(row["synced_lrc"])
            has_word = bool(row["has_word_sync"])
            if has_word and has_synced:
                return "word"
            if has_synced:
                return "synced"
            return "plain"

        def _payload(status: Optional[str]) -> Dict[str, Any]:
            if status is None:
                return {"cached": False, "hasSyncedLyrics": False, "hasWordSync": False, "status": None}
            return {
                "cached": True,
                "hasSyncedLyrics": status in ("word", "synced"),
                "hasWordSync": status == "word",
                "status": status,
            }

        found: Dict[str, Tuple[int, str]] = {}
        key_list = list(all_keys)
        for start in range(0, len(key_list), 400):
            chunk = key_list[start:start + 400]
            placeholders = ",".join("?" for _ in chunk)
            with self._lock:
                rows = self._conn.execute(
                    f"SELECT track_key, has_word_sync, synced_lrc FROM lyrics_cache WHERE track_key IN ({placeholders})",
                    chunk,
                ).fetchall()
            for row in rows:
                status = _row_status(row)
                found[row["track_key"]] = (ranks[status], status)

        out: List[Optional[Dict[str, Any]]] = [None] * len(items)
        pending: List[Tuple[int, str]] = []
        for idx, keys in enumerate(variants):
            best: Optional[Tuple[int, str]] = None
            for key in keys:
                hit = found.get(key)
                if hit is not None and (best is None or hit[0] > best[0]):
                    best = hit
            if best is not None:
                out[idx] = _payload(best[1])
            elif title_norms[idx]:
                pending.append((idx, title_norms[idx]))
            else:
                out[idx] = _payload(None)

        # Title-only fallback when the search hit's artist differs from the cached
        # artist (channels like "DrakeVEVO", "Unknown Artist", region suffixes...).
        title_cache: Dict[str, Optional[str]] = {}
        for idx, tnorm in pending:
            if tnorm not in title_cache:
                best_status: Optional[str] = None
                best_rank = 0
                with self._lock:
                    rows = self._conn.execute(
                        "SELECT has_word_sync, synced_lrc FROM lyrics_cache WHERE track_key >= ? AND track_key < ?",
                        (tnorm + "|", tnorm + "}"),
                    ).fetchall()
                for row in rows:
                    status = _row_status(row)
                    if ranks[status] > best_rank:
                        best_rank, best_status = ranks[status], status
                title_cache[tnorm] = best_status
            out[idx] = _payload(title_cache[tnorm])
        return out  # type: ignore[return-value]

    # -- user supplied lyrics ("add lyrics") ------------------------------
    def save_user_lyrics(
        self,
        title: str,
        artist: str = "",
        *,
        lyrics_text: Optional[str] = None,
        synced_lyrics: Optional[str] = None,
        plain_lyrics: Optional[str] = None,
        duration: Optional[float] = None,
        provider: str = "user",
    ) -> Dict[str, Any]:
        title = str(title or "").strip()
        artist = str(artist or "").strip()
        if not title:
            raise ValueError("title is required.")
        lines: List[Dict[str, Any]] = []
        plain = ""
        synced: Optional[str] = None
        raw_synced = synced_lyrics if synced_lyrics is not None else lyrics_text
        if raw_synced and isinstance(raw_synced, str) and raw_synced.strip():
            if len(raw_synced) > MAX_CACHE_TEXT_CHARS:
                raise ValueError("Lyrics text is too large.")
            stripped = raw_synced.strip()
            if stripped.lower().startswith(("<?xml", "<tt")) or "<tt " in stripped[:200] or "<tt>" in stripped[:200]:
                lines = parse_ttml(stripped)
            else:
                lines = parse_lrc(stripped)
            if lines:
                synced = lines_to_lrc(lines, enhanced=lines_have_word_sync(lines))
            elif not plain_lyrics and not lyrics_text:
                raise ValueError("No timed lyric lines could be parsed.")
            elif not plain_lyrics:
                # Timestamp tags were present but nothing parsed: treat as plain text.
                plain = stripped
        if plain_lyrics is not None and str(plain_lyrics).strip():
            if len(str(plain_lyrics)) > MAX_CACHE_TEXT_CHARS:
                raise ValueError("Lyrics text is too large.")
            plain = str(plain_lyrics).strip()
        if not lines and not plain and synced:
            plain = re.sub(r"\[[^\]]+\]|<[^>]+>", "", synced).strip()
        if not lines and not plain:
            raise ValueError("Provide syncedLyrics, lyrics or plainLyrics text.")
        result = {
            "provider": provider or "user",
            "format": "elrc" if lines_have_word_sync(lines) else ("lrc" if lines else "plain"),
            "hasWordSync": lines_have_word_sync(lines),
            "lines": lines,
            "plainLyrics": plain_text_from_lines(lines) if lines else plain,
            "syncedLyrics": synced,
            "instrumental": False,
        }
        key = track_key(title, artist)
        self._cache_store(key, result, title, artist, duration)
        row = self._cache_get_row(key)
        if row is None:  # pragma: no cover - sqlite write failure
            raise RuntimeError("Failed to persist lyrics.")
        return self._row_to_payload(row, cached=False, timing_mode=self.get_settings()["timing_mode"], providers_tried=["user"])

    # -- search -----------------------------------------------------------
    def search(self, query: str, limit: int = 20) -> List[Dict[str, Any]]:
        q = str(query or "").strip()
        if not q:
            return []
        limit = max(1, min(int(limit), 50))
        keys: List[str] = []
        if self._fts_enabled and len(q) >= 3:
            match = '"' + q.replace('"', '""') + '"'
            try:
                with self._lock:
                    rows = self._conn.execute(
                        "SELECT track_key FROM lyrics_fts WHERE lyrics_fts MATCH ? LIMIT ?", (match, limit)
                    ).fetchall()
                keys = [r["track_key"] for r in rows]
            except sqlite3.Error:
                keys = []
        if not keys:
            like = "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
            with self._lock:
                rows = self._conn.execute(
                    "SELECT track_key FROM lyrics_cache WHERE title LIKE ? ESCAPE '\\' OR artist LIKE ? ESCAPE '\\' "
                    "OR plain LIKE ? ESCAPE '\\' LIMIT ?",
                    (like, like, like, limit),
                ).fetchall()
            keys = [r["track_key"] for r in rows]
        out: List[Dict[str, Any]] = []
        for key in keys[:limit]:
            row = self._cache_get_row(key)
            if row is None:
                continue
            plain = row["plain"] or ""
            idx = plain.lower().find(q.lower())
            snippet = ""
            if idx >= 0:
                start = max(0, idx - 40)
                snippet = ("…" if start > 0 else "") + plain[start: idx + len(q) + 60].replace("\n", " / ") + "…"
            out.append({
                "trackKey": key,
                "title": row["title"],
                "artist": row["artist"],
                "provider": row["provider"],
                "hasWordSync": bool(row["has_word_sync"]),
                "format": row["format"],
                "snippet": snippet,
            })
        return out

    def stats(self) -> Dict[str, Any]:
        with self._lock:
            total = self._conn.execute("SELECT COUNT(*) AS c FROM lyrics_cache").fetchone()["c"]
            word = self._conn.execute("SELECT COUNT(*) AS c FROM lyrics_cache WHERE has_word_sync = 1").fetchone()["c"]
            offsets = self._conn.execute("SELECT COUNT(*) AS c FROM lyrics_offsets WHERE offset_ms != 0").fetchone()["c"]
        return {
            "cachedTracks": int(total),
            "wordSyncedTracks": int(word),
            "customOffsets": int(offsets),
            "ftsEnabled": self._fts_enabled,
            "dbPath": str(self.db_path.name),
        }

    # -- prefetch worker --------------------------------------------------
    def _ensure_workers(self) -> None:
        with self._prefetch_lock:
            alive = [t for t in self._prefetch_workers if t.is_alive()]
            self._prefetch_workers = alive
            while len(self._prefetch_workers) < 2:
                idx = len(self._prefetch_workers)
                t = threading.Thread(target=self._worker_loop, name=f"lyrics-prefetch-{idx}", daemon=True)
                t.start()
                self._prefetch_workers.append(t)

    def _worker_loop(self) -> None:
        while True:
            item = self._prefetch_queue.get()
            if item is None:
                self._prefetch_queue.task_done()
                return
            key, title, artist, duration = item
            try:
                if self._cache_get_row(key) is None:
                    self.get_lyrics(title, artist, duration)
            except Exception as exc:  # noqa: BLE001
                logger.debug("Lyrics prefetch failed for %s: %s", key, exc)
            finally:
                with self._prefetch_lock:
                    self._prefetch_pending.discard(key)
                self._prefetch_queue.task_done()

    def prefetch(self, entries: Iterable[Dict[str, Any]]) -> Dict[str, Any]:
        """Queues background lyric lookups. Returns which entries were queued/skipped."""
        self._ensure_workers()
        queued: List[str] = []
        skipped_cached: List[str] = []
        skipped_duplicate: List[str] = []
        for entry in entries or []:
            if not isinstance(entry, dict):
                continue
            title = str(entry.get("title") or "").strip()
            artist = str(entry.get("artist") or "").strip()
            if not title:
                continue
            duration = entry.get("duration")
            try:
                duration = float(duration) if duration not in (None, "") else None
            except (TypeError, ValueError):
                duration = None
            key = track_key(title, artist)
            if self._cache_get_row(key) is not None:
                skipped_cached.append(key)
                continue
            with self._prefetch_lock:
                if key in self._prefetch_pending:
                    skipped_duplicate.append(key)
                    continue
                self._prefetch_pending.add(key)
            try:
                self._prefetch_queue.put_nowait((key, title, artist, duration))
                queued.append(key)
            except queue.Full:
                with self._prefetch_lock:
                    self._prefetch_pending.discard(key)
                skipped_duplicate.append(key)
        return {"queued": queued, "cached": skipped_cached, "duplicate": skipped_duplicate}


# Module level singleton used by server.py.
lyrics_engine = LyricsEngine()
