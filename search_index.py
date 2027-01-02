"""On-device search index, provider registry and YouTube Music catalog provider.

Search-side architecture notes:

* Local SQLite FTS5 (trigram) index with a ``LIKE`` fallback for short queries
  (< 3 characters) or SQLite builds without the trigram tokenizer.
* Canonical track schema shared between providers:
  ``id, title, artist, album, duration, thumbnail, provider, provider_id,
  artists, album_name, duration_ms, media_type, badge, is_official_audio``.
* A provider registry with priority ordering and enable flags.
* A YouTube Music (InnerTube ``WEB_REMIX``) candidate provider that returns
  official audio songs with clean artist/album/duration metadata instead of
  noisy video titles.
"""

from __future__ import annotations

import json
import logging
import os
import re
import sqlite3
import threading
import time
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple

import requests

logger = logging.getLogger("songbuddy.search_index")

DEFAULT_INDEX_PATH = Path(__file__).resolve().parent / "downloads" / ".search_index.db"

YTM_SEARCH_URL = "https://music.youtube.com/youtubei/v1/search?prettyPrint=false"
YTM_CLIENT_CONTEXT = {
    "client": {
        "clientName": "WEB_REMIX",
        "clientVersion": "1.20241125.01.00",
        "hl": "en",
        "gl": "US",
    }
}
# InnerTube filter: "Songs" tab (musicShelfRenderer titled "Songs").
YTM_SONGS_FILTER_PARAMS = "EgWKAQIIAWoKEAkQBRAKEAMQBA=="

VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,20}$")
_DURATION_TEXT_RE = re.compile(r"^(\d{1,3}):([0-5]\d)$")


# ---------------------------------------------------------------------------
# Text normalisation and canonical helpers
# ---------------------------------------------------------------------------

def normalize_search_text(value: Any) -> str:
    """Case/accent/punctuation-insensitive form used for indexing and matching."""
    if value is None:
        return ""
    text = unicodedata.normalize("NFKD", str(value))
    text = "".join(ch for ch in text if not unicodedata.combining(ch))
    text = text.lower().replace("&", " and ")
    text = re.sub(r"[^\w\s]", " ", text, flags=re.UNICODE)
    return re.sub(r"\s+", " ", text).strip()


def _like_escape(text: str) -> str:
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _format_duration(seconds: Optional[int]) -> str:
    if not seconds or seconds <= 0:
        return "0:00"
    return f"{int(seconds) // 60}:{int(seconds) % 60:02d}"


def canonical_track(
    *,
    video_id: str,
    title: str,
    artist: str,
    album: str = "",
    duration: Optional[int] = None,
    thumbnail: str = "",
    provider: str = "youtube_music",
    provider_id: Optional[str] = None,
    artists: Optional[List[str]] = None,
    is_official_audio: bool = True,
    is_video: bool = False,
    badge: Optional[str] = None,
) -> Dict[str, Any]:
    """Builds the canonical search candidate shape shared across providers."""
    clean_album = (album or "").strip() or "Single"
    return {
        "id": video_id,
        "title": title,
        "artist": artist or "Unknown Artist",
        "artists": artists or ([artist] if artist and artist != "Unknown Artist" else []),
        "album": clean_album,
        "album_name": clean_album,
        "duration": duration,
        "duration_ms": duration * 1000 if duration is not None else None,
        "duration_formatted": _format_duration(duration),
        "thumbnail": thumbnail or f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
        "provider": provider,
        "provider_id": provider_id or provider,
        "media_type": "video" if is_video else "song",
        "badge": badge or ("Music Video" if is_video else "Song"),
        "is_video": bool(is_video),
        "is_official_audio": bool(is_official_audio),
        "is_live": False,
    }


# ---------------------------------------------------------------------------
# Local SQLite FTS5 index
# ---------------------------------------------------------------------------

class LocalSearchIndex:
    """SQLite backed local search index (FTS5 trigram with LIKE fallback)."""

    def __init__(self, db_path: Optional[Any] = None, *, allow_fts: bool = True):
        env_path = os.getenv("SEARCH_INDEX_DB")
        default_path = (
            Path("/tmp/songbuddy_search_index.db")
            if os.getenv("VERCEL")
            else DEFAULT_INDEX_PATH
        )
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
        self._init_schema(allow_fts)

    def _init_schema(self, allow_fts: bool) -> None:
        with self._lock:
            cur = self._conn.cursor()
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS search_docs (
                    doc_key TEXT PRIMARY KEY,
                    doc_id TEXT NOT NULL,
                    provider TEXT NOT NULL,
                    title TEXT NOT NULL,
                    artist TEXT NOT NULL,
                    album TEXT NOT NULL,
                    norm_content TEXT NOT NULL,
                    payload TEXT NOT NULL,
                    rank_hint INTEGER NOT NULL DEFAULT 0,
                    updated_at REAL NOT NULL
                )
                """
            )
            # Migration for index databases created before rank_hint existed.
            columns = {r["name"] for r in cur.execute("PRAGMA table_info(search_docs)").fetchall()}
            if "rank_hint" not in columns:
                cur.execute("ALTER TABLE search_docs ADD COLUMN rank_hint INTEGER NOT NULL DEFAULT 0")
            cur.execute("CREATE INDEX IF NOT EXISTS idx_search_docs_doc_id ON search_docs(doc_id)")
            cur.execute("CREATE INDEX IF NOT EXISTS idx_search_docs_provider ON search_docs(provider)")
            if allow_fts:
                try:
                    cur.execute(
                        """
                        CREATE VIRTUAL TABLE IF NOT EXISTS search_fts
                        USING fts5(doc_key UNINDEXED, content, tokenize='trigram')
                        """
                    )
                    self._fts_enabled = True
                except sqlite3.OperationalError as exc:
                    logger.debug("FTS5 trigram unavailable; falling back to LIKE: %s", exc)
                    self._fts_enabled = False
            self._conn.commit()

    def close(self) -> None:
        with self._lock:
            try:
                self._conn.close()
            except sqlite3.Error:
                pass

    # -- writes -----------------------------------------------------------
    def index_track(
        self, track: Dict[str, Any], source: Optional[str] = None, *, rank_hint: int = 0
    ) -> Optional[str]:
        if not isinstance(track, dict):
            return None
        try:
            rank_hint = max(0, int(rank_hint))
        except (TypeError, ValueError):
            rank_hint = 0
        doc_id = str(track.get("id") or "").strip()
        title = str(track.get("title") or "").strip()
        if not doc_id or not title:
            return None
        provider = str(track.get("provider") or track.get("provider_id") or source or "local").strip() or "local"
        artist = str(track.get("artist") or "").strip() or "Unknown Artist"
        album = str(track.get("album") or track.get("album_name") or "").strip() or "Single"
        payload = {k: v for k, v in track.items() if k not in ("_score", "search_score")}
        payload["id"] = doc_id
        payload["title"] = title
        payload["artist"] = artist
        payload["album"] = album
        payload["provider"] = provider
        payload.setdefault("provider_id", provider)
        content = normalize_search_text(f"{title} {artist} {album}")
        doc_key = f"{provider}:{doc_id}"
        encoded = json.dumps(payload, ensure_ascii=False)
        now = time.time()
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO search_docs(
                    doc_key, doc_id, provider, title, artist, album, norm_content, payload, rank_hint, updated_at
                ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(doc_key) DO UPDATE SET
                    doc_id=excluded.doc_id, provider=excluded.provider, title=excluded.title,
                    artist=excluded.artist, album=excluded.album, norm_content=excluded.norm_content,
                    payload=excluded.payload,
                    rank_hint=MIN(search_docs.rank_hint, excluded.rank_hint),
                    updated_at=excluded.updated_at
                """,
                (doc_key, doc_id, provider, title, artist, album, content, encoded, rank_hint, now),
            )
            if self._fts_enabled:
                try:
                    self._conn.execute("DELETE FROM search_fts WHERE doc_key = ?", (doc_key,))
                    self._conn.execute(
                        "INSERT INTO search_fts(doc_key, content) VALUES(?, ?)", (doc_key, content)
                    )
                except sqlite3.Error as exc:
                    logger.debug("search_fts update failed for %s: %s", doc_key, exc)
            self._conn.commit()
        return doc_key

    def index_tracks(self, tracks: Iterable[Dict[str, Any]], source: Optional[str] = None) -> int:
        count = 0
        for position, track in enumerate(tracks or []):
            try:
                if self.index_track(track, source=source, rank_hint=position):
                    count += 1
            except Exception as exc:  # noqa: BLE001 - index writes must never break search
                logger.debug("LocalSearchIndex.index_track failed: %s", exc)
        return count

    def remove_track(self, doc_id: str, provider: Optional[str] = None) -> int:
        doc_id = str(doc_id or "").strip()
        if not doc_id:
            return 0
        with self._lock:
            if provider:
                rows = self._conn.execute(
                    "SELECT doc_key FROM search_docs WHERE doc_id = ? AND provider = ?", (doc_id, provider)
                ).fetchall()
            else:
                rows = self._conn.execute(
                    "SELECT doc_key FROM search_docs WHERE doc_id = ?", (doc_id,)
                ).fetchall()
            keys = [r["doc_key"] for r in rows]
            for key in keys:
                self._conn.execute("DELETE FROM search_docs WHERE doc_key = ?", (key,))
                if self._fts_enabled:
                    try:
                        self._conn.execute("DELETE FROM search_fts WHERE doc_key = ?", (key,))
                    except sqlite3.Error:
                        pass
            if keys:
                self._conn.commit()
        return len(keys)

    def clear(self) -> None:
        with self._lock:
            self._conn.execute("DELETE FROM search_docs")
            if self._fts_enabled:
                try:
                    self._conn.execute("DELETE FROM search_fts")
                except sqlite3.Error:
                    pass
            self._conn.commit()

    # -- reads ------------------------------------------------------------
    def count(self) -> int:
        with self._lock:
            row = self._conn.execute("SELECT COUNT(*) AS c FROM search_docs").fetchone()
        return int(row["c"]) if row else 0

    def stats(self) -> Dict[str, Any]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT provider, COUNT(*) AS c FROM search_docs GROUP BY provider"
            ).fetchall()
        return {
            "documents": sum(int(r["c"]) for r in rows),
            "providers": {str(r["provider"]): int(r["c"]) for r in rows},
            "ftsEnabled": self._fts_enabled,
            "dbPath": str(self.db_path.name),
        }

    @staticmethod
    def _score_row(row: sqlite3.Row, norm_q: str, tokens: List[str]) -> float:
        title = normalize_search_text(row["title"])
        artist = normalize_search_text(row["artist"])
        album = normalize_search_text(row["album"])
        content = row["norm_content"]
        score = 0.0
        if title == norm_q:
            score += 120.0
        elif title.startswith(norm_q):
            score += 85.0
        elif norm_q in title:
            score += 65.0
        if artist == norm_q:
            score += 100.0
        elif artist.startswith(norm_q):
            score += 70.0
        elif norm_q in artist:
            score += 50.0
        if album and norm_q == album:
            score += 45.0
        if not tokens:
            return score
        n = len(tokens)
        score += 40.0 * sum(1 for t in tokens if t in title) / n
        score += 30.0 * sum(1 for t in tokens if t in artist) / n
        score += 20.0 * sum(1 for t in tokens if t in content) / n
        if all(t in content for t in tokens):
            score += 20.0
        return score

    def search(self, query: str, limit: int = 20, *, provider: Optional[str] = None) -> List[Dict[str, Any]]:
        norm_q = normalize_search_text(query)
        tokens = norm_q.split()
        if not tokens:
            return []
        try:
            limit = max(1, min(int(limit), 100))
        except (TypeError, ValueError):
            limit = 20
        candidate_limit = min(limit * 6, 300)
        rows: List[sqlite3.Row] = []
        long_tokens = [t for t in tokens if len(t) >= 3]
        if self._fts_enabled and long_tokens:
            match_expr = " AND ".join('"' + t.replace('"', '""') + '"' for t in long_tokens)
            sql = (
                "SELECT d.* FROM search_fts f JOIN search_docs d ON d.doc_key = f.doc_key "
                "WHERE search_fts MATCH ?"
            )
            params: List[Any] = [match_expr]
            if provider:
                sql += " AND d.provider = ?"
                params.append(provider)
            sql += " LIMIT ?"
            params.append(candidate_limit)
            try:
                with self._lock:
                    rows = self._conn.execute(sql, params).fetchall()
            except sqlite3.Error as exc:
                logger.debug("FTS query failed (%s); using LIKE fallback", exc)
                rows = []
            # Trigram tokens cannot match 1-2 character tokens, so verify them here.
            short_tokens = [t for t in tokens if len(t) < 3]
            if rows and short_tokens:
                rows = [r for r in rows if all(t in r["norm_content"] for t in short_tokens)]
        if not rows:
            clauses = ["norm_content LIKE ? ESCAPE '\\'"] * len(tokens)
            params = [f"%{_like_escape(t)}%" for t in tokens]
            sql = "SELECT * FROM search_docs WHERE " + " AND ".join(clauses)
            if provider:
                sql += " AND provider = ?"
                params.append(provider)
            sql += " LIMIT ?"
            params.append(candidate_limit)
            with self._lock:
                rows = self._conn.execute(sql, params).fetchall()

        scored: List[Tuple[float, int, sqlite3.Row]] = []
        for row in rows:
            score = self._score_row(row, norm_q, tokens)
            if score > 0:
                scored.append((score, int(row["rank_hint"] or 0), row))
        scored.sort(key=lambda item: (-item[0], item[1], item[2]["doc_key"]))
        results: List[Dict[str, Any]] = []
        for _, _, row in scored[:limit]:
            try:
                payload = json.loads(row["payload"])
            except (TypeError, ValueError):
                continue
            if isinstance(payload, dict):
                results.append(payload)
        return results


# ---------------------------------------------------------------------------
# Search provider registry
# ---------------------------------------------------------------------------

@dataclass
class SearchProvider:
    id: str
    label: str
    fetcher: Callable[..., List[Dict[str, Any]]]
    kind: str = "catalog"
    description: str = ""
    priority: int = 100
    enabled: bool = True
    seq: int = 0


class ProviderRegistry:
    """Registry of search providers with priority order and enable flags."""

    def __init__(self, name: str = "search"):
        self.name = name
        self._providers: Dict[str, SearchProvider] = {}
        self._lock = threading.RLock()
        self._counter = 0

    def register(
        self,
        provider_id: str,
        label: str,
        fetcher: Callable[..., List[Dict[str, Any]]],
        *,
        kind: str = "catalog",
        description: str = "",
        priority: Optional[int] = None,
        enabled: bool = True,
    ) -> SearchProvider:
        pid = str(provider_id or "").strip()
        if not pid:
            raise ValueError("provider_id is required")
        if not callable(fetcher):
            raise TypeError("fetcher must be callable")
        with self._lock:
            if priority is None:
                current_max = max((p.priority for p in self._providers.values()), default=0)
                priority = current_max + 10 if self._providers else 10
            self._counter += 1
            existing = self._providers.get(pid)
            seq = existing.seq if existing else self._counter
            provider = SearchProvider(
                id=pid,
                label=label or pid,
                fetcher=fetcher,
                kind=kind,
                description=description,
                priority=int(priority),
                enabled=bool(enabled),
                seq=seq,
            )
            self._providers[pid] = provider
            return provider

    def unregister(self, provider_id: str) -> bool:
        with self._lock:
            return self._providers.pop(provider_id, None) is not None

    def _sorted(self) -> List[SearchProvider]:
        return sorted(self._providers.values(), key=lambda p: (p.priority, p.seq))

    def providers_status(self) -> List[Dict[str, Any]]:
        with self._lock:
            providers = self._sorted()
        return [
            {
                "id": p.id,
                "label": p.label,
                "kind": p.kind,
                "description": p.description,
                "priority": idx + 1,
                "enabled": p.enabled,
            }
            for idx, p in enumerate(providers)
        ]

    def enabled_provider_ids(self) -> List[str]:
        with self._lock:
            return [p.id for p in self._sorted() if p.enabled]

    def set_enabled(self, provider_id: str, enabled: bool) -> bool:
        with self._lock:
            provider = self._providers.get(provider_id)
            if provider is None:
                raise KeyError(f"Unknown search provider: {provider_id}")
            provider.enabled = bool(enabled)
            return provider.enabled

    def set_priority(self, order: List[str]) -> List[str]:
        if not isinstance(order, list) or any(not isinstance(pid, str) for pid in order):
            raise ValueError("order must be a list of provider ids")
        with self._lock:
            unknown = [pid for pid in order if pid not in self._providers]
            if unknown:
                raise ValueError(f"Unknown search provider(s): {', '.join(unknown)}")
            clean: List[str] = []
            for pid in order:
                if pid not in clean:
                    clean.append(pid)
            for p in self._sorted():
                if p.id not in clean:
                    clean.append(p.id)
            for idx, pid in enumerate(clean):
                self._providers[pid].priority = (idx + 1) * 10
            return [p.id for p in self._sorted()]

    def search(
        self,
        query: str,
        limit: int = 20,
        *,
        providers: Optional[List[str]] = None,
    ) -> List[Dict[str, Any]]:
        q = str(query or "").strip()
        if not q:
            return []
        with self._lock:
            if providers is None:
                ids = [p.id for p in self._sorted() if p.enabled]
            else:
                known = [p for p in self._sorted() if p.enabled and p.id in providers]
                order_index = {pid: i for i, pid in enumerate(providers)}
                known.sort(key=lambda p: (order_index.get(p.id, 10**6), p.priority, p.seq))
                ids = [p.id for p in known]
            providers_snapshot = [(pid, self._providers[pid]) for pid in ids]
        results: List[Dict[str, Any]] = []
        for pid, provider in providers_snapshot:
            try:
                fetched = provider.fetcher(q, limit=limit)
            except Exception as exc:  # noqa: BLE001 - one provider must not break the others
                logger.debug("Search provider %s failed: %s", pid, exc)
                continue
            if not isinstance(fetched, list):
                continue
            for item in fetched:
                if isinstance(item, dict):
                    copy = dict(item)
                    copy.setdefault("provider", pid)
                    results.append(copy)
        return results

    def stats(self) -> Dict[str, Any]:
        with self._lock:
            providers = self._sorted()
        return {
            "name": self.name,
            "providers": len(providers),
            "enabled": sum(1 for p in providers if p.enabled),
            "order": [p.id for p in providers],
        }


# ---------------------------------------------------------------------------
# YouTube Music (InnerTube WEB_REMIX) candidates
# ---------------------------------------------------------------------------

_ytm_thread_local = threading.local()


def _ytm_session() -> requests.Session:
    session = getattr(_ytm_thread_local, "session", None)
    if session is None:
        session = requests.Session()
        session.headers.update(
            {
                "User-Agent": (
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
                ),
                "Accept": "application/json",
                "Accept-Language": "en-US,en;q=0.9",
                "Origin": "https://music.youtube.com",
                "Referer": "https://music.youtube.com/",
            }
        )
        _ytm_thread_local.session = session
    return session


def _iter_named(obj: Any, name: str, depth: int = 0):
    """Depth-first generator over every dict value stored under key ``name``."""
    if depth > 24:
        return
    if isinstance(obj, dict):
        if name in obj and isinstance(obj[name], dict):
            yield obj[name]
        for value in obj.values():
            yield from _iter_named(value, name, depth + 1)
    elif isinstance(obj, list):
        for value in obj:
            yield from _iter_named(value, name, depth + 1)


def _run_text(run: Any) -> str:
    return str(run.get("text") or "") if isinstance(run, dict) else ""


def _runs_text(runs: Any) -> str:
    if not isinstance(runs, list):
        return ""
    return "".join(_run_text(r) for r in runs).strip()


def _split_runs_by_bullet(runs: Any) -> List[List[Dict[str, Any]]]:
    segments: List[List[Dict[str, Any]]] = []
    current: List[Dict[str, Any]] = []
    for run in runs or []:
        if not isinstance(run, dict):
            continue
        if _run_text(run).strip() in ("•", "·"):
            if current:
                segments.append(current)
                current = []
            continue
        current.append(run)
    if current:
        segments.append(current)
    return segments


def _parse_duration_text(text: str) -> Optional[int]:
    match = _DURATION_TEXT_RE.match((text or "").strip())
    if not match:
        return None
    return int(match.group(1)) * 60 + int(match.group(2))


def _parse_artist_names(artist_runs: List[Dict[str, Any]], artist_text: str) -> List[str]:
    names: List[str] = []
    for run in artist_runs:
        nav = run.get("navigationEndpoint") or {}
        if isinstance(nav, dict) and nav.get("browseEndpoint"):
            name = _run_text(run).strip()
            if name and name not in names:
                names.append(name)
    if not names and artist_text:
        parts = re.split(r"\s*(?:,|&|feat\.?|ft\.?)\s+", artist_text)
        names = [p.strip() for p in parts if p.strip()] or [artist_text.strip()]
    return names


def _parse_subtitle_segments(runs: Any, *, fallback_artist_runs: Optional[List[Dict[str, Any]]] = None):
    """Extracts artists, album, duration from a run-list with bullet separators."""
    segments = _split_runs_by_bullet(runs)
    seg_texts = [_runs_text(seg) for seg in segments]
    duration: Optional[int] = None
    duration_idx: Optional[int] = None
    for idx, text in enumerate(seg_texts):
        parsed = _parse_duration_text(text)
        if parsed is not None:
            duration = parsed
            duration_idx = idx
            break
    artist_seg = segments[0] if segments else []
    artist_text = seg_texts[0] if seg_texts else ""
    artists = _parse_artist_names(artist_seg or (fallback_artist_runs or []), artist_text)
    album = ""
    if duration_idx is not None and duration_idx >= 2:
        album = seg_texts[duration_idx - 1]
    return artists, album, duration


def _video_type(renderer: Dict[str, Any]) -> str:
    try:
        overlay = renderer.get("overlay") or {}
        content = (overlay.get("musicItemThumbnailOverlayRenderer") or {}).get("content") or {}
        play = content.get("musicPlayButtonRenderer") or {}
        watch = (play.get("playNavigationEndpoint") or {}).get("watchEndpoint") or {}
        configs = watch.get("watchEndpointMusicSupportedConfigs") or {}
        config = configs.get("watchEndpointMusicConfig") or {}
        return str(config.get("musicVideoType") or "")
    except Exception:  # noqa: BLE001
        return ""


def _parse_responsive_item(renderer: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    if not isinstance(renderer, dict):
        return None
    cols = renderer.get("flexColumns") or []
    col_runs: List[List[Dict[str, Any]]] = []
    col_texts: List[str] = []
    for col in cols[:2]:
        if not isinstance(col, dict):
            col_runs.append([])
            col_texts.append("")
            continue
        text_obj = (col.get("musicResponsiveListItemFlexColumnRenderer") or {}).get("text") or {}
        runs = text_obj.get("runs") if isinstance(text_obj, dict) else None
        runs = runs if isinstance(runs, list) else []
        col_runs.append(runs)
        col_texts.append(_runs_text(runs))
    if not col_texts or not col_texts[0]:
        return None
    title = col_texts[0]
    video_id = str(((renderer.get("playlistItemData") or {}).get("videoId")) or "").strip()
    if not video_id:
        for run in col_runs[0]:
            vid = (((run.get("navigationEndpoint") or {}).get("watchEndpoint") or {}).get("videoId"))
            if vid:
                video_id = str(vid).strip()
                break
    if not video_id:
        overlay = renderer.get("overlay") or {}
        content = (overlay.get("musicItemThumbnailOverlayRenderer") or {}).get("content") or {}
        play = content.get("musicPlayButtonRenderer") or {}
        watch = (play.get("playNavigationEndpoint") or {}).get("watchEndpoint") or {}
        video_id = str(watch.get("videoId") or "").strip()
    if not video_id or not VIDEO_ID_RE.match(video_id):
        return None

    artists, album, duration = _parse_subtitle_segments(col_runs[1] if len(col_runs) > 1 else [])
    artist = ", ".join(artists) if artists else "Unknown Artist"

    thumbnail = ""
    try:
        thumb_obj = renderer.get("thumbnail") or {}
        thumbs = (((thumb_obj.get("musicThumbnailRenderer") or {}).get("thumbnail") or {}).get("thumbnails")) or []
        if thumbs:
            thumbnail = str(thumbs[-1].get("url") or "")
    except Exception:  # noqa: BLE001
        thumbnail = ""

    mtype = _video_type(renderer)
    is_official_audio = ("ATV" in mtype) or ("OFFICIAL_SOURCE" in mtype) or not mtype
    is_video = (not is_official_audio) and ("OMV" in mtype or "UGC" in mtype or "MUSIC_VIDEO" in mtype)
    return canonical_track(
        video_id=video_id,
        title=title,
        artist=artist,
        album=album,
        duration=duration,
        thumbnail=thumbnail,
        artists=artists,
        is_official_audio=is_official_audio,
        is_video=is_video,
    )


def _parse_card_shelf(card: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Best-effort parser for a ``musicCardShelfRenderer`` top-result card."""
    if not isinstance(card, dict):
        return None
    title_runs = (card.get("title") or {}).get("runs") or []
    title = _runs_text(title_runs)
    video_id = ""
    for run in title_runs:
        if not isinstance(run, dict):
            continue
        watch = (run.get("navigationEndpoint") or {}).get("watchEndpoint") or {}
        if watch.get("videoId"):
            video_id = str(watch["videoId"]).strip()
            break
    if not title or not video_id or not VIDEO_ID_RE.match(video_id):
        return None
    sub_runs = (card.get("subtitle") or {}).get("runs") or []
    artists, album, duration = _parse_subtitle_segments(sub_runs)
    # Cards without a duration segment are not songs (albums, artists, playlists).
    if duration is None:
        return None
    artist = ", ".join(artists) if artists else "Unknown Artist"
    thumbnail = ""
    try:
        thumbs = (((card.get("thumbnail") or {}).get("musicThumbnailRenderer") or {}).get("thumbnail") or {}).get("thumbnails") or []
        if thumbs:
            thumbnail = str(thumbs[-1].get("url") or "")
    except Exception:  # noqa: BLE001
        thumbnail = ""
    return canonical_track(
        video_id=video_id,
        title=title,
        artist=artist,
        album=album,
        duration=duration,
        thumbnail=thumbnail,
        artists=artists,
    )


def fetch_youtube_music_candidates(
    query: str,
    limit: int = 20,
    *,
    timeout: Tuple[float, float] = (2.5, 6.0),
    session: Optional[requests.Session] = None,
) -> List[Dict[str, Any]]:
    """Fetches songs from YouTube Music's InnerTube search (WEB_REMIX client)."""
    q = str(query or "").strip()
    if not q:
        return []
    try:
        limit = max(1, min(int(limit), 50))
    except (TypeError, ValueError):
        limit = 20
    body = {
        "context": YTM_CLIENT_CONTEXT,
        "query": q,
        "params": YTM_SONGS_FILTER_PARAMS,
    }
    sess = session or _ytm_session()
    try:
        resp = sess.post(YTM_SEARCH_URL, json=body, timeout=timeout)
        if resp.status_code != 200:
            logger.debug("YouTube Music search returned HTTP %s", resp.status_code)
            return []
        data = resp.json()
    except Exception as exc:  # noqa: BLE001 - provider failure must not break search
        logger.debug("YouTube Music search failed: %s", exc)
        return []
    if not isinstance(data, dict):
        return []

    results: List[Dict[str, Any]] = []
    seen: set = set()

    def _add(candidate: Optional[Dict[str, Any]]) -> None:
        if not candidate or len(results) >= limit:
            return
        vid = candidate.get("id")
        if not vid or vid in seen:
            return
        seen.add(vid)
        results.append(candidate)

    for card in _iter_named(data, "musicCardShelfRenderer"):
        _add(_parse_card_shelf(card))
        if len(results) >= limit:
            return results
    for renderer in _iter_named(data, "musicResponsiveListItemRenderer"):
        if len(results) >= limit:
            break
        try:
            _add(_parse_responsive_item(renderer))
        except Exception as exc:  # noqa: BLE001 - a malformed row is skipped
            logger.debug("Skipping malformed YouTube Music row: %s", exc)
    return results


# ---------------------------------------------------------------------------
# Module singletons
# ---------------------------------------------------------------------------

local_search_index = LocalSearchIndex()
search_provider_registry = ProviderRegistry("search")
search_provider_registry.register(
    "youtube_music",
    "YouTube Music",
    fetch_youtube_music_candidates,
    kind="catalog",
    description="Official audio songs with canonical artist/album/duration metadata",
    priority=10,
)
search_provider_registry.register(
    "local",
    "On-device index",
    lambda query, limit=20: local_search_index.search(query, limit=limit),
    kind="local",
    description="Locally cached and indexed tracks (SQLite FTS5 trigram)",
    priority=20,
)
