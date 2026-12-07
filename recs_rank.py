"""
Taste ranking, explanation and feedback layer for SongBuddy.

The ranking model mirrors the pieces of Spotify's recommendation surface that
are observable from the music client:

* every feed request is scoped to a facet (home, radio, smart shuffle, discover)
  and answered from a per-profile candidate pool,
* each returned item carries a "recsplanation" (why this track was picked),
* impression / click / play / complete / skip / like events feed back into
  artist and track affinity, and
* final ordering is diversified with a marginal-relevance pass instead of a
  plain artist cap.

Nothing here is a copy of Spotify's server-side model; it is a small, explicit
scorer built from the same signals the client collects.
"""

import json
import logging
import math
import os
import re
import threading
import time
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

logger = logging.getLogger("songbuddy.recs_rank")

BASE_DIR = Path(__file__).parent.resolve()

FACETS = ("home", "radio", "smart_shuffle", "discover")

# Comma / semicolon / "feat." split. Deliberately conservative: hyphens,
# ampersands and slashes stay intact so names like "Sachin-Jigar" survive.
PRIMARY_ARTIST_SPLIT_RE = re.compile(
    r"\s*(?:,|;|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b)\s*",
    re.IGNORECASE,
)

MAX_FEEDBACK_PROFILES = 5000
MAX_ARTIST_ENTRIES = 500
MAX_TRACK_ENTRIES = 3000
FEEDBACK_SCORE_CEILING = 5.0
FEEDBACK_SCORE_FLOOR = -5.0

ACTION_WEIGHTS: Dict[str, float] = {
    "impression": 0.0,
    "click": 0.15,
    "play": 0.10,
    "complete": 0.35,
    "skip": -0.40,
    "like": 1.00,
    "unlike": -1.20,
    "dislike": -1.20,
}

TRACK_ACTIONS = {"play", "complete", "skip", "like", "unlike", "dislike"}

SOURCE_TRUST = {
    "spotify": 1.0,
    "annoy_artist_match": 0.92,
    "annoy_nearest_neighbors": 0.88,
    "annoy_latent_index": 0.88,
    "youtube": 0.72,
    "youtube_radio": 0.72,
    "recommender": 0.65,
    "generic": 0.6,
}

# Facet weights: same signals, different balance per surface. Radio leans on
# acoustic continuity, Discover leans on novelty, the home feed stays balanced.
FACET_WEIGHTS: Dict[str, Dict[str, float]] = {
    "home": {"affinity": 0.36, "taste": 0.22, "novelty": 0.10, "feedback": 0.16, "source": 0.08, "position": 0.08},
    "radio": {"affinity": 0.34, "taste": 0.26, "novelty": 0.14, "feedback": 0.12, "source": 0.08, "position": 0.06},
    "smart_shuffle": {"affinity": 0.38, "taste": 0.24, "novelty": 0.12, "feedback": 0.16, "source": 0.05, "position": 0.05},
    "discover": {"affinity": 0.18, "taste": 0.24, "novelty": 0.34, "feedback": 0.10, "source": 0.06, "position": 0.08},
}

DEFAULT_CENTROID = (0.6, 0.58, 0.62, 0.38, 0.55)


def primary_artist(raw: Any) -> str:
    """Returns the top-billed artist from a free-form artist string."""
    if not isinstance(raw, str):
        return ""
    text = raw.strip()
    if not text:
        return ""
    head = PRIMARY_ARTIST_SPLIT_RE.split(text, maxsplit=1)[0].strip()
    return head or text


def artist_tokens(raw: Any) -> List[str]:
    """Returns every normalized artist token in a credit string."""
    if not isinstance(raw, str):
        return []
    parts = PRIMARY_ARTIST_SPLIT_RE.split(raw)
    tokens = []
    for part in parts:
        token = part.strip().lower()
        if token and len(token) <= 100:
            tokens.append(token)
    return tokens


def cosine_similarity(a: Sequence[float], b: Sequence[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    mag_a = math.sqrt(sum(x * x for x in a)) or 1e-6
    mag_b = math.sqrt(sum(y * y for y in b)) or 1e-6
    return max(0.0, min(1.0, dot / (mag_a * mag_b)))


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def _default_feedback_path() -> Path:
    override = os.getenv("SONGBUDDY_FEEDBACK_PATH")
    if override:
        return Path(override)
    if os.getenv("VERCEL"):
        return Path("/tmp/recs_feedback.json")
    return BASE_DIR / "recs_feedback.json"


class FeedbackStore:
    """
    Per-profile affinity store fed by listening telemetry.

    Scores are exponential-moving averages keyed by artist and track, bounded to
    a fixed ceiling/floor and trimmed to a fixed size so a single profile can
    never grow the file without limit.
    """

    VERSION = 1
    SAVE_INTERVAL_SECONDS = 2.0
    INACTIVE_DECAY_DAYS = 7
    INACTIVE_DECAY_FACTOR = 0.75
    STALE_PROFILE_DAYS = 45

    def __init__(self, path: Optional[Path] = None, auto_load: bool = True):
        self._lock = threading.RLock()
        self._profiles: Dict[str, Dict[str, Any]] = {}
        self._path = Path(path) if path is not None else _default_feedback_path()
        self._last_save = 0.0
        self._dirty = False
        if auto_load:
            self._load()

    # ------------------------------------------------------------------
    # Persistence
    # ------------------------------------------------------------------
    def _load(self) -> None:
        if not self._path.exists():
            return
        try:
            with open(self._path, "r", encoding="utf-8") as handle:
                payload = json.load(handle)
        except (OSError, json.JSONDecodeError) as exc:
            logger.warning("Feedback state could not be read: %s", exc)
            return

        profiles = payload.get("profiles") if isinstance(payload, dict) else None
        if not isinstance(profiles, dict):
            return

        now = time.time()
        fresh_profiles: Dict[str, Dict[str, Any]] = {}
        for profile_id, entry in profiles.items():
            if not isinstance(profile_id, str) or not isinstance(entry, dict):
                continue
            updated = entry.get("updated")
            if not isinstance(updated, (int, float)):
                updated = now
            age_days = max(0.0, (now - float(updated)) / 86400.0)
            if age_days > self.STALE_PROFILE_DAYS:
                continue
            factor = 1.0
            if age_days > self.INACTIVE_DECAY_DAYS:
                factor = self.INACTIVE_DECAY_FACTOR
            fresh_profiles[profile_id[:128]] = {
                "artists": self._decay_scores(entry.get("artists"), factor),
                "tracks": self._decay_scores(entry.get("tracks"), factor),
                "counts": entry.get("counts") if isinstance(entry.get("counts"), dict) else {},
                "updated": updated,
            }
        self._profiles = fresh_profiles

    @staticmethod
    def _decay_scores(raw: Any, factor: float) -> Dict[str, float]:
        if not isinstance(raw, dict):
            return {}
        scores: Dict[str, float] = {}
        for key, value in raw.items():
            if not isinstance(key, str) or not isinstance(value, (int, float)):
                continue
            score = float(value) * factor
            if abs(score) >= 0.01:
                scores[key[:100]] = _clamp(score, FEEDBACK_SCORE_FLOOR, FEEDBACK_SCORE_CEILING)
        return scores

    def flush(self, force: bool = False) -> None:
        with self._lock:
            if not self._dirty and not force:
                return
            now = time.time()
            if not force and (now - self._last_save) < self.SAVE_INTERVAL_SECONDS:
                return
            payload = {
                "version": self.VERSION,
                "updated": now,
                "profiles": self._profiles,
            }
            try:
                self._path.parent.mkdir(parents=True, exist_ok=True)
                tmp_path = self._path.with_suffix(self._path.suffix + ".tmp")
                with open(tmp_path, "w", encoding="utf-8") as handle:
                    json.dump(payload, handle, separators=(",", ":"))
                os.replace(tmp_path, self._path)
                self._last_save = now
                self._dirty = False
            except OSError as exc:
                logger.warning("Feedback state could not be written: %s", exc)

    # ------------------------------------------------------------------
    # Recording
    # ------------------------------------------------------------------
    def record(self, profile_id: str, events: Iterable[Dict[str, Any]]) -> Dict[str, Any]:
        """Applies a batch of telemetry events and returns the updated snapshot."""
        key = self._normalize_profile_id(profile_id)
        accepted = 0
        with self._lock:
            entry = self._profiles.get(key)
            if entry is None:
                entry = {"artists": {}, "tracks": {}, "counts": {}, "updated": time.time()}
                self._profiles[key] = entry

            for event in events:
                action = str(event.get("action") or "").strip().lower()
                weight = ACTION_WEIGHTS.get(action)
                if weight is None:
                    continue
                artists = event.get("artist")
                track_id = str(event.get("track_id") or "").strip()
                if weight and isinstance(artists, str) and artists.strip():
                    for token in artist_tokens(artists):
                        self._bump(entry["artists"], token, weight)
                if weight and track_id and action in TRACK_ACTIONS:
                    self._bump(entry["tracks"], track_id[:64], weight * 0.75)
                entry["counts"][action] = int(entry["counts"].get(action, 0)) + 1
                accepted += 1

            entry["updated"] = time.time()
            self._trim(entry["artists"], MAX_ARTIST_ENTRIES)
            self._trim(entry["tracks"], MAX_TRACK_ENTRIES)
            self._trim_profiles()
            self._dirty = True
        self.flush()
        return self.snapshot(key) | {"accepted": accepted}

    @staticmethod
    def _bump(scores: Dict[str, float], key: str, delta: float) -> None:
        current = float(scores.get(key, 0.0))
        scores[key] = _clamp(current + delta, FEEDBACK_SCORE_FLOOR, FEEDBACK_SCORE_CEILING)

    @staticmethod
    def _trim(scores: Dict[str, float], cap: int) -> None:
        if len(scores) <= cap:
            return
        ordered = sorted(scores.items(), key=lambda kv: abs(kv[1]), reverse=True)[:cap]
        scores.clear()
        scores.update(ordered)

    def _trim_profiles(self) -> None:
        if len(self._profiles) <= MAX_FEEDBACK_PROFILES:
            return
        ordered = sorted(
            self._profiles.items(),
            key=lambda kv: kv[1].get("updated", 0.0),
            reverse=True,
        )[:MAX_FEEDBACK_PROFILES]
        self._profiles = dict(ordered)

    @staticmethod
    def _normalize_profile_id(profile_id: Any) -> str:
        if not isinstance(profile_id, str):
            return "anonymous"
        cleaned = re.sub(r"[^A-Za-z0-9_.:-]", "", profile_id.strip())
        return cleaned[:128] or "anonymous"

    # ------------------------------------------------------------------
    # Reads
    # ------------------------------------------------------------------
    def snapshot(self, profile_id: str) -> Dict[str, Any]:
        key = self._normalize_profile_id(profile_id)
        with self._lock:
            entry = self._profiles.get(key) or {}
            return {
                "profile_id": key,
                "artists": dict(entry.get("artists") or {}),
                "tracks": dict(entry.get("tracks") or {}),
                "counts": dict(entry.get("counts") or {}),
                "updated": entry.get("updated"),
            }

    def top_artists(self, profile_id: str, limit: int = 3, minimum: float = 0.35) -> List[Tuple[str, float]]:
        """Returns positively reinforced artists, strongest first."""
        snapshot = self.snapshot(profile_id)
        ranked = [
            (name, score)
            for name, score in snapshot["artists"].items()
            if score >= minimum
        ]
        ranked.sort(key=lambda item: item[1], reverse=True)
        return ranked[: max(0, limit)]

    def reset(self, profile_id: Optional[str] = None) -> None:
        with self._lock:
            if profile_id is None:
                self._profiles.clear()
            else:
                self._profiles.pop(self._normalize_profile_id(profile_id), None)
            self._dirty = True
        self.flush(force=True)


EMPTY_FEEDBACK = {"profile_id": "anonymous", "artists": {}, "tracks": {}, "counts": {}, "updated": None}


class TasteProfile:
    """Normalized view of who the listener is, for one feed request."""

    def __init__(
        self,
        artist_weights: Dict[str, float],
        centroid: Sequence[float],
        indian_ratio: float,
        exploration: float,
        feedback_artists: Dict[str, float],
        feedback_tracks: Dict[str, float],
        history_ids: Sequence[str],
        seed_artists: Sequence[str],
    ):
        self.artist_weights = artist_weights
        self.centroid = tuple(centroid)
        self.indian_ratio = indian_ratio
        self.exploration = exploration
        self.feedback_artists = feedback_artists
        self.feedback_tracks = feedback_tracks
        self.history_ids = list(history_ids)
        self.seed_artists = list(seed_artists)

    def artist_affinity(self, artist: Any) -> float:
        best = 0.0
        for token in artist_tokens(artist):
            weight = self.artist_weights.get(token, 0.0)
            if weight > best:
                best = weight
            for known, known_weight in self.artist_weights.items():
                if len(known) >= 4 and (known in token or token in known):
                    candidate = known_weight * 0.8
                    if candidate > best:
                        best = candidate
        return _clamp(best, 0.0, 1.0)


def build_profile(
    liked_artists: Sequence[str],
    recent_tracks: Sequence[Dict[str, Any]],
    history_ids: Sequence[str],
    feedback: Dict[str, Any],
    exploration: float,
    catalog_meta: Dict[str, Dict[str, Any]],
    catalog_vectors: Dict[str, Any],
    is_indian_track,
) -> TasteProfile:
    """Derives artist weights, an acoustic centroid and a language ratio."""
    weights: Dict[str, float] = {}
    indian_hits = 0
    indian_total = 0
    vectors: List[List[float]] = []

    for rank, raw_artist in enumerate(liked_artists):
        primary = primary_artist(raw_artist).lower()
        if not primary:
            continue
        weight = max(0.4, 1.0 - 0.06 * rank)
        weights[primary] = max(weights.get(primary, 0.0), weight)
        indian_total += 1
        if is_indian_track("", raw_artist):
            indian_hits += 1

    for rank, track in enumerate(recent_tracks[:50]):
        if not isinstance(track, dict):
            continue
        artists = track.get("artist")
        primary = primary_artist(artists).lower()
        if primary and primary not in weights:
            weights[primary] = max(weights.get(primary, 0.0), max(0.3, 0.7 - 0.02 * rank))
        indian_total += 1
        if is_indian_track(str(track.get("title") or ""), str(artists or "")):
            indian_hits += 1
        vector = catalog_vectors.get(str(track.get("id") or ""))
        if vector is not None and hasattr(vector, "to_list"):
            vectors.append(list(vector.to_list()))

    for name, score in (feedback.get("artists") or {}).items():
        if score > 0.2:
            weights[name] = max(weights.get(name, 0.0), min(0.85, 0.35 + score * 0.25))

    if not vectors:
        for track_id, meta in catalog_meta.items():
            if isinstance(meta, dict) and is_indian_track(meta.get("title") or "", meta.get("artist") or ""):
                continue
            vector = catalog_vectors.get(track_id)
            if vector is not None and hasattr(vector, "to_list"):
                vectors.append(list(vector.to_list()))

    if vectors:
        count = float(len(vectors))
        centroid = tuple(sum(vec[i] for vec in vectors) / count for i in range(5))
    else:
        centroid = DEFAULT_CENTROID

    if weights:
        ceiling = max(weights.values()) or 1.0
        weights = {name: round(value / ceiling, 4) for name, value in weights.items()}

    indian_ratio = (indian_hits / indian_total) if indian_total else 0.0
    seed_artists = [primary_artist(a) for a in liked_artists if primary_artist(a)]

    return TasteProfile(
        artist_weights=weights,
        centroid=centroid,
        indian_ratio=indian_ratio,
        exploration=_clamp(float(exploration or 0.1), 0.0, 1.0),
        feedback_artists=dict(feedback.get("artists") or {}),
        feedback_tracks=dict(feedback.get("tracks") or {}),
        history_ids=history_ids,
        seed_artists=seed_artists,
    )


def _feedback_signal(profile: TasteProfile, track_id: str, artist: str) -> float:
    artist_score = 0.0
    for token in artist_tokens(artist):
        artist_score = max(artist_score, profile.feedback_artists.get(token, 0.0))
    track_score = profile.feedback_tracks.get(track_id, 0.0) if track_id else 0.0
    combined = artist_score + track_score * 0.6
    return math.tanh(combined / 2.0)


def _taste_signal(profile: TasteProfile, vector: Optional[Iterable[float]], candidate: Dict[str, Any], is_indian: bool) -> float:
    if vector is not None:
        try:
            values = list(vector)
        except TypeError:
            values = []
        if len(values) == 5:
            return cosine_similarity(profile.centroid, values)
    # Unknown audio: fall back to a language prior around the neutral midpoint.
    return 0.72 if (is_indian and profile.indian_ratio >= 0.5) else 0.5


def score_candidate(
    candidate: Dict[str, Any],
    rank: int,
    profile: TasteProfile,
    facet: str,
    catalog_vector: Optional[Any],
    is_indian: bool,
) -> Tuple[float, Dict[str, float]]:
    """Scores one candidate and returns (score, signal breakdown)."""
    weights = FACET_WEIGHTS.get(facet, FACET_WEIGHTS["home"])
    artist = str(candidate.get("artist") or "")
    track_id = str(candidate.get("id") or "")
    source = str(candidate.get("source") or "generic")

    affinity = profile.artist_affinity(artist)
    taste = _taste_signal(profile, catalog_vector.to_list() if hasattr(catalog_vector, "to_list") else catalog_vector, candidate, is_indian)
    feedback = _feedback_signal(profile, track_id, artist)
    novelty = _clamp(1.0 - affinity, 0.0, 1.0)
    trust = SOURCE_TRUST.get(source, 0.6)
    position = 1.0 / (1.0 + 0.12 * max(0, rank))

    # Exploration only pays for genuinely novel tracks, and never below zero.
    novelty_term = novelty * (0.4 + 0.6 * profile.exploration)
    feedback_term = (feedback + 1.0) / 2.0

    score = (
        weights["affinity"] * affinity
        + weights["taste"] * taste
        + weights["novelty"] * novelty_term
        + weights["feedback"] * feedback_term
        + weights["source"] * trust
        + weights["position"] * position
    )

    signals = {
        "affinity": round(affinity, 4),
        "taste": round(taste, 4),
        "novelty": round(novelty, 4),
        "feedback": round(feedback, 4),
        "source": round(trust, 4),
        "position": round(position, 4),
    }
    return round(score, 6), signals


def build_explanation(candidate: Dict[str, Any], signals: Dict[str, float], facet: str) -> Dict[str, Any]:
    """Builds the 'why this' payload (Spotify calls this a recsplanation)."""
    artist = primary_artist(candidate.get("artist")) or "this artist"
    if signals["affinity"] >= 0.55:
        kind = "artist_affinity"
        text = f"Because you listen to {artist}"
        fact = f"{round(signals['affinity'] * 100)}% artist match"
    elif signals["feedback"] >= 0.30:
        kind = "repeat_affinity"
        text = f"You keep coming back to {artist}"
        fact = "boosted by your recent plays"
    elif signals["taste"] >= 0.82:
        kind = "sound_match"
        text = "Matches the sound of your recent plays"
        fact = f"{round(signals['taste'] * 100)}% sound match"
    elif facet == "discover" or signals["novelty"] >= 0.85:
        kind = "exploration"
        text = "A new direction for your mix"
        fact = "outside your usual rotation"
    else:
        kind = "recent_rotation"
        text = "Picked from your recent rotation"
        fact = f"{round(signals['novelty'] * 100)}% new to you"
    return {"type": kind, "text": text, "fact": fact}


def select_ranked(
    scored: Sequence[Tuple[Dict[str, Any], float, Dict[str, float]]],
    limit: int,
    max_per_artist: int = 2,
    diversity_penalty: float = 0.04,
) -> List[Tuple[Dict[str, Any], float, Dict[str, float]]]:
    """
    Greedy marginal-relevance selection.

    First pass enforces the per-artist cap, second pass backfills with the
    highest scored leftovers so a small candidate pool still fills the request.
    """
    ordered = sorted(scored, key=lambda item: item[1], reverse=True)
    picked: List[Tuple[Dict[str, Any], float, Dict[str, float]]] = []
    skipped: List[Tuple[Dict[str, Any], float, Dict[str, float]]] = []
    artist_counts: Dict[str, int] = {}

    for entry in ordered:
        if len(picked) >= limit:
            break
        artist = primary_artist(entry[0].get("artist")).lower()
        count = artist_counts.get(artist, 0)
        if artist and count >= max_per_artist:
            skipped.append(entry)
            continue
        adjusted_score = entry[1] - diversity_penalty * count
        picked.append((entry[0], round(adjusted_score, 6), entry[2]))
        if artist:
            artist_counts[artist] = count + 1

    for entry in skipped:
        if len(picked) >= limit:
            break
        picked.append(entry)

    picked.sort(key=lambda entry: entry[1], reverse=True)
    return picked
