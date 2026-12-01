"""
Unit and HTTP integration tests for SongBuddy stateless recommender (recommender.py)
and POST /api/recommendations (including Vercel api/index.py routing).
"""
import io
import json
import os
from unittest.mock import patch

import pytest

from recommender import (
    AcousticVector,
    AnnoyIndexSimulator,
    BaRTContextualBandit,
    RecommendationEngine,
    is_blatant_western_track,
    is_indian_hindi_track,
    recommendation_engine,
)


def test_clean_title():
    engine = RecommendationEngine()
    raw = "Drake - God's Plan (Official Music Video) [Lyrics] 4K"
    cleaned = engine._clean_title(raw)
    assert "(Official Music Video)" not in cleaned
    assert "[Lyrics]" not in cleaned
    assert "4K" not in cleaned
    assert "God's Plan" in cleaned


def test_filter_and_diversify_artist_cap():
    engine = RecommendationEngine()
    tracks = [
        {"id": "t1", "title": "Song 1", "artist": "Drake"},
        {"id": "t2", "title": "Song 2", "artist": "Drake"},
        {"id": "t3", "title": "Song 3", "artist": "Drake"},
        {"id": "t4", "title": "Song 4", "artist": "Travis Scott"},
        {"id": "t5", "title": "Song 5", "artist": "Future"},
    ]
    filtered = engine._filter_and_diversify(tracks, limit=5, max_per_artist=2)
    assert sum(1 for t in filtered if t["artist"] == "Drake") == 2
    assert len(filtered) == 4


def test_filter_and_diversify_exclude_ids():
    engine = RecommendationEngine()
    tracks = [
        {"id": "t1", "title": "Song 1", "artist": "Artist A"},
        {"id": "t2", "title": "Song 2", "artist": "Artist B"},
        {"id": "t3", "title": "Song 3", "artist": "Artist C"},
    ]
    filtered = engine._filter_and_diversify(tracks, exclude_ids=["t1", "t2"], limit=5)
    assert len(filtered) == 1
    assert filtered[0]["id"] == "t3"


def test_recommendations_caching(monkeypatch):
    engine = RecommendationEngine()
    call_count = {"count": 0}

    def fake_youtube_rec(seed_query, limit=15):
        call_count["count"] += 1
        return [{"id": "yt1", "title": "Recommended YT", "artist": "Artist X", "source": "youtube_radio"}]

    monkeypatch.setattr(engine, "_recommend_from_spotify", lambda *a, **kw: [])
    monkeypatch.setattr(engine.annoy_index, "query", lambda *a, **kw: [])
    monkeypatch.setattr(engine, "_recommend_from_youtube", fake_youtube_rec)

    res1 = engine.get_recommendations(title="Starboy", artist="The Weeknd", limit=5)
    assert len(res1) == 1
    assert call_count["count"] == 1

    res2 = engine.get_recommendations(title="Starboy", artist="The Weeknd", limit=5)
    assert len(res2) == 1
    assert call_count["count"] == 1


def test_hindi_language_detection_and_filtering():
    assert is_indian_hindi_track("Kesariya", "Arijit Singh") is True
    assert is_indian_hindi_track("Tum Hi Ho", "Mithoon") is True
    assert is_indian_hindi_track("Chaleya", "Anirudh Ravichander") is True
    assert is_indian_hindi_track("Starboy", "The Weeknd") is False
    assert is_blatant_western_track("Blinding Lights", "The Weeknd") is True
    assert is_blatant_western_track("Cruel Summer", "Taylor Swift") is True
    assert is_blatant_western_track("Kesariya", "Arijit Singh") is False


def test_filter_and_diversify_western_exclusion_on_hindi():
    engine = RecommendationEngine()
    tracks = [
        {"id": "h1", "title": "Tum Hi Ho", "artist": "Arijit Singh"},
        {"id": "w1", "title": "Blinding Lights", "artist": "The Weeknd"},
        {"id": "h2", "title": "Apna Bana Le", "artist": "Sachin-Jigar"},
        {"id": "w2", "title": "Anti-Hero", "artist": "Taylor Swift"},
    ]
    filtered = engine._filter_and_diversify(tracks, limit=5, is_indian=True)
    artists = [t["artist"] for t in filtered]
    assert "The Weeknd" not in artists
    assert "Taylor Swift" not in artists
    assert len(filtered) == 2


def test_acoustic_vector_and_similarity():
    vec1 = AcousticVector(energy=0.8, valence=0.7, danceability=0.9, acousticness=0.1, tempo_norm=0.75)
    vec2 = AcousticVector(energy=0.8, valence=0.7, danceability=0.9, acousticness=0.1, tempo_norm=0.75)
    assert abs(vec1.cosine_similarity(vec2) - 1.0) < 1e-4

    vec3 = AcousticVector(energy=0.1, valence=0.2, danceability=0.1, acousticness=0.9, tempo_norm=0.2)
    assert 0.0 <= vec1.cosine_similarity(vec3) < 0.85


def test_annoy_index_simulator():
    index = AnnoyIndexSimulator(n_trees=3)
    index.add_item("t1", AcousticVector(0.9, 0.8, 0.9, 0.1, 0.8), {"title": "Fast Dance"})
    index.add_item("t2", AcousticVector(0.85, 0.75, 0.85, 0.15, 0.75), {"title": "Pop Hit"})
    index.add_item("t3", AcousticVector(0.1, 0.2, 0.15, 0.9, 0.2), {"title": "Acoustic Folk"})
    index.build()
    results = index.query(AcousticVector(0.9, 0.8, 0.9, 0.1, 0.8), k=2)
    assert len(results) == 2
    assert results[0][0] == "t1"


def test_bart_contextual_bandit_and_churn_guard():
    bandit = BaRTContextualBandit()
    ctx = bandit.get_context_weights("test_user_1")
    assert ctx["exploration_rate"] >= 0.08
    assert ctx["momentum_state"] == "exploratory"

    for tid in ("s1", "s2", "s3"):
        bandit.record_feedback("skip_user", tid, "skip", listen_seconds=5)
    ctx_skip = bandit.get_context_weights("skip_user")
    assert ctx_skip["consecutive_skips"] == 3
    assert ctx_skip["exploration_rate"] == 0.0
    assert ctx_skip["momentum_state"] == "recovery_conservative"

    bandit.record_feedback("skip_user", "fav_track", "stream", listen_seconds=60)
    assert bandit.get_context_weights("skip_user")["momentum_state"] == "exploratory"


def test_stateless_mixes_and_profile_recommendations(monkeypatch):
    mixes = recommendation_engine.get_daily_mixes()
    dw = recommendation_engine.get_discover_weekly()
    dl = recommendation_engine.get_daylist(hour=14, day_name="Friday")
    assert len(mixes) == 6
    assert dw["id"] == "discover_weekly"
    assert dl["daypart"] == "afternoon"

    # Ensure recommend_for_profile works completely statelessly without external calls
    monkeypatch.setattr(recommendation_engine, "get_recommendations", lambda **kw: [])
    recs = recommendation_engine.recommend_for_profile(
        history_ids=["4NRXx6U8ABQ"],
        liked_artists=["The Weeknd", "Arijit Singh"],
        limit=6,
    )
    assert len(recs) > 0
    assert all(r["id"] != "4NRXx6U8ABQ" for r in recs)
    assert all({"id", "title", "artist", "thumbnail", "duration_formatted"} <= set(r.keys()) for r in recs)


def _invoke_handler_post(handler_cls, path: str, body_obj, client_ip: str = "127.0.0.1"):
    raw_body = json.dumps(body_obj).encode("utf-8") if not isinstance(body_obj, (bytes, bytearray)) else body_obj
    out_buf = io.BytesIO()

    class DummyHandler(handler_cls):
        def __init__(self):
            self.path = path
            self.headers = {"Content-Length": str(len(raw_body)), "Content-Type": "application/json"}
            self.rfile = io.BytesIO(raw_body)
            self.wfile = out_buf
            self.client_address = (client_ip, 55555)
            self.requestline = f"POST {path} HTTP/1.1"
            self.request_version = "HTTP/1.1"
            self.command = "POST"
            self._status = None
            self._resp_headers = {}

        def send_response(self, code, message=None):
            self._status = code

        def send_header(self, keyword, value):
            self._resp_headers[keyword] = value

        def end_headers(self):
            pass

        def get_client_ip(self):
            return client_ip

    h = DummyHandler()
    h.do_POST()
    payload = out_buf.getvalue().decode("utf-8")
    return h._status, h._resp_headers, json.loads(payload) if payload else None


@pytest.mark.unit
def test_post_recommendations_validation_and_rate_limit(monkeypatch):
    from server import SongBuddyHandler
    monkeypatch.setattr(recommendation_engine, "get_recommendations", lambda **kw: [])

    # 1. Valid input
    status, _, data = _invoke_handler_post(
        SongBuddyHandler,
        "/api/recommendations",
        {"history_ids": ["4NRXx6U8ABQ"], "liked_artists": ["Arijit Singh"]},
    )
    assert status == 200
    assert isinstance(data, list) and len(data) > 0
    assert all(t["id"] != "4NRXx6U8ABQ" for t in data)
    assert {"id", "title", "artist", "thumbnail", "duration_formatted"} <= set(data[0].keys())

    # 2. Empty input
    status_empty, _, data_empty = _invoke_handler_post(
        SongBuddyHandler,
        "/api/recommendations",
        {"history_ids": [], "liked_artists": []},
    )
    assert status_empty == 200
    assert isinstance(data_empty, list) and len(data_empty) > 0

    # 3. Oversized lists -> 400
    st_over_ids, _, _ = _invoke_handler_post(
        SongBuddyHandler,
        "/api/recommendations",
        {"history_ids": [f"id_{i}" for i in range(51)], "liked_artists": []},
    )
    assert st_over_ids == 400

    st_over_art, _, _ = _invoke_handler_post(
        SongBuddyHandler,
        "/api/recommendations",
        {"history_ids": [], "liked_artists": [f"Artist_{i}" for i in range(21)]},
    )
    assert st_over_art == 400

    # 4. Wrong types -> 400
    st_bad_item, _, _ = _invoke_handler_post(
        SongBuddyHandler,
        "/api/recommendations",
        {"history_ids": [123], "liked_artists": []},
    )
    assert st_bad_item == 400

    st_bad_list, _, _ = _invoke_handler_post(
        SongBuddyHandler,
        "/api/recommendations",
        {"history_ids": [], "liked_artists": "not-a-list"},
    )
    assert st_bad_list == 400

    # 5. Rate-limit behavior when ENVIRONMENT != test
    with patch.dict(os.environ, {"ENVIRONMENT": "production"}):
        with patch("server.RATE_LIMITER.is_allowed", return_value=(False, {"error": "rate_limited", "retry_after": 42})):
            st_rl, headers_rl, body_rl = _invoke_handler_post(
                SongBuddyHandler,
                "/api/recommendations",
                {"history_ids": [], "liked_artists": []},
            )
            assert st_rl == 429
            assert headers_rl.get("Retry-After") == "42"
            assert body_rl["error"] == "rate_limited"


@pytest.mark.unit
def test_vercel_entrypoint_post_recommendations(monkeypatch):
    import api.index as vercel_api
    monkeypatch.setattr(recommendation_engine, "get_recommendations", lambda **kw: [])

    status, _, data = _invoke_handler_post(
        vercel_api.handler,
        "/api/index.py?__path__=/api/recommendations",
        {"history_ids": ["4NRXx6U8ABQ"], "liked_artists": ["The Weeknd"]},
    )
    assert status == 200
    assert isinstance(data, list) and len(data) > 0
    assert all(t["id"] != "4NRXx6U8ABQ" for t in data)
