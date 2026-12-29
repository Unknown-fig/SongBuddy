"""
Unit tests for SongBuddy Recommendation Engine (recommender.py) and its API / MCP interfaces.
"""
import io
import json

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
from recs_rank import FeedbackStore, build_explanation, select_ranked
from mcp_server import get_similar_tracks


def _invoke_handler_post(handler_cls, path: str, body_obj, client_ip: str = "127.0.0.1"):
    """Calls do_POST on a stub handler and returns (status, headers, decoded body)."""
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
        {"id": "t3", "title": "Song 3", "artist": "Drake"},  # Should be capped out
        {"id": "t4", "title": "Song 4", "artist": "Travis Scott"},
        {"id": "t5", "title": "Song 5", "artist": "Future"},
    ]
    filtered = engine._filter_and_diversify(tracks, limit=5, max_per_artist=2)
    drake_count = sum(1 for t in filtered if t["artist"] == "Drake")
    assert drake_count == 2
    assert len(filtered) == 4
    assert any(t["artist"] == "Travis Scott" for t in filtered)
    assert any(t["artist"] == "Future" for t in filtered)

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

    # First call: triggers retrieval
    res1 = engine.get_recommendations(title="Starboy", artist="The Weeknd", limit=5)
    assert len(res1) == 1
    assert call_count["count"] == 1

    # Second call: served from memory cache
    res2 = engine.get_recommendations(title="Starboy", artist="The Weeknd", limit=5)
    assert len(res2) == 1
    assert call_count["count"] == 1

def test_mcp_tool_get_similar_tracks(monkeypatch):
    # Mock recommendation engine response
    def fake_get_recs(title, artist, limit=5):
        return [
            {"id": "m1", "title": "Blinding Lights", "artist": "The Weeknd", "source": "spotify_acoustic"},
            {"id": "m2", "title": "Save Your Tears", "artist": "The Weeknd", "source": "spotify_acoustic"}
        ]

    monkeypatch.setattr(recommendation_engine, "get_recommendations", fake_get_recs)

    output = get_similar_tracks(title="Starboy", artist="The Weeknd", limit=2)
    assert "Recommended tracks for 'Starboy' by The Weeknd:" in output
    assert "Blinding Lights - The Weeknd (spotify_acoustic)" in output
    assert "Save Your Tears - The Weeknd (spotify_acoustic)" in output

def test_hindi_language_detection_and_filtering():
    from recommender import is_indian_hindi_track, is_blatant_western_track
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
    assert filtered[0]["id"] == "h1"
    assert filtered[1]["id"] == "h2"


@pytest.mark.unit
def test_sicklot_hustle_indian_detection():
    """Verify that SickLot and Hustle tracks are recognized as Indian/Hindi for proper language-coherent autoplay."""
    assert is_indian_hindi_track("La La La", "SickLot") is True
    assert is_indian_hindi_track("La La La", "SickLot, Aditya Pushkarna") is True
    assert is_indian_hindi_track("Hustle 5 Episode", "Various Artists") is True


# ============================================================================
# Spotify Recommendation Engine Tests: Annoy, BaRT, Daily Mixes, Discover Weekly
# ============================================================================

def test_acoustic_vector_and_similarity():
    from recommender import AcousticVector
    vec1 = AcousticVector(energy=0.8, valence=0.7, danceability=0.9, acousticness=0.1, tempo_norm=0.75)
    vec2 = AcousticVector(energy=0.8, valence=0.7, danceability=0.9, acousticness=0.1, tempo_norm=0.75)
    # Identical vectors should have similarity of 1.0
    assert abs(vec1.cosine_similarity(vec2) - 1.0) < 1e-4

    # Divergent vector
    vec3 = AcousticVector(energy=0.1, valence=0.2, danceability=0.1, acousticness=0.9, tempo_norm=0.2)
    sim = vec1.cosine_similarity(vec3)
    assert 0.0 <= sim < 0.85

    # Clamping bounds
    clamped = AcousticVector(energy=1.5, valence=-0.5)
    assert clamped.energy == 1.0
    assert clamped.valence == 0.0


def test_annoy_index_simulator():
    from recommender import AnnoyIndexSimulator, AcousticVector
    index = AnnoyIndexSimulator(n_trees=3)
    index.add_item("t1", AcousticVector(0.9, 0.8, 0.9, 0.1, 0.8), {"title": "Fast Dance"})
    index.add_item("t2", AcousticVector(0.85, 0.75, 0.85, 0.15, 0.75), {"title": "Pop Hit"})
    index.add_item("t3", AcousticVector(0.1, 0.2, 0.15, 0.9, 0.2), {"title": "Acoustic Folk"})

    index.build()
    query_vec = AcousticVector(0.9, 0.8, 0.9, 0.1, 0.8)
    results = index.query(query_vec, k=2)
    assert len(results) == 2
    # The nearest neighbor should be t1 with similarity ~1.0
    assert results[0][0] == "t1"
    assert abs(results[0][1] - 1.0) < 1e-4


def test_bart_contextual_bandit_exploration_vs_exploitation():
    from recommender import BaRTContextualBandit
    bandit = BaRTContextualBandit()
    ctx = bandit.get_context_weights("test_user_1")
    assert ctx["user_id"] == "test_user_1"
    assert "time_of_day" in ctx
    assert "acoustic_bias" in ctx
    assert ctx["exploration_rate"] >= 0.08
    assert ctx["exploitation_rate"] + ctx["exploration_rate"] == pytest.approx(1.0, 0.01)
    assert ctx["momentum_state"] == "exploratory"

    # Positive feedback
    fb = bandit.record_feedback("test_user_1", "track_123", "stream", listen_seconds=45)
    assert fb["reward_delta"] == 1.0
    assert fb["consecutive_skips"] == 0


def test_bart_session_momentum_collapse():
    from recommender import BaRTContextualBandit
    bandit = BaRTContextualBandit()
    uid = "skip_prone_user"

    # Simulate 3 consecutive rapid skips
    bandit.record_feedback(uid, "tr1", "skip", listen_seconds=5)
    bandit.record_feedback(uid, "tr2", "skip", listen_seconds=8)
    bandit.record_feedback(uid, "tr3", "skip", listen_seconds=12)

    ctx = bandit.get_context_weights(uid)
    assert ctx["consecutive_skips"] == 3
    # Churn guard: exploration collapsed to 0.0 to force safe favorites!
    assert ctx["exploration_rate"] == 0.0
    assert ctx["momentum_state"] == "recovery_conservative"

    # Now user listens to a song all the way through: retention restored!
    bandit.record_feedback(uid, "fav_track", "stream", listen_seconds=60)
    ctx_recovered = bandit.get_context_weights(uid)
    assert ctx_recovered["consecutive_skips"] == 0
    assert ctx_recovered["exploration_rate"] > 0.0
    assert ctx_recovered["momentum_state"] == "exploratory"


def test_get_daily_mixes():
    mixes = recommendation_engine.get_daily_mixes(user_id="dave")
    assert len(mixes) == 6
    assert mixes[0]["id"] == "daily_mix_1"
    assert mixes[0]["title"] == "Daily Mix 1"
    assert "tracks" in mixes[0]
    assert len(mixes[0]["tracks"]) > 0
    # Duration formatted check
    assert "duration_formatted" in mixes[0]["tracks"][0]
    assert "tag" in mixes[0]
    assert "color" in mixes[0]


def test_get_discover_weekly():
    dw = recommendation_engine.get_discover_weekly(user_id="dave")
    assert dw["id"] == "discover_weekly"
    assert dw["title"] == "Discover Weekly"
    assert dw["refresh_day"] == "Monday"
    assert len(dw["tracks"]) >= 5
    assert dw["tracks"][0]["novelty_score"] > 0.7
    assert "duration_formatted" in dw["tracks"][0]
    assert "context" in dw


def test_mcp_tools_daily_mixes_and_feedback():
    from mcp_server import get_daily_mixes, get_discover_weekly, record_recommendation_feedback
    mixes_text = get_daily_mixes(user_id="dave")
    assert "Daily Mix 1" in mixes_text
    assert "Daily Mix 6" in mixes_text

    dw_text = get_discover_weekly(user_id="dave")
    assert "Discover Weekly" in dw_text
    assert "Discovery Candidates" in dw_text

    fb_text = record_recommendation_feedback(track_id="test_mcp_trk", action="stream", listen_seconds=40)
    assert '"reward_delta": 1.0' in fb_text


@pytest.mark.integration
def test_http_recommendation_endpoints(client, auth_headers):
    import json
    headers = {"Content-Type": "application/json", **auth_headers}

    # 1. GET /api/recommendations/daily-mixes
    client.request("GET", "/api/recommendations/daily-mixes?user_id=dave", headers=auth_headers)
    resp_mixes = client.getresponse()
    assert resp_mixes.status == 200
    mix_data = json.loads(resp_mixes.read().decode("utf-8"))
    assert mix_data["status"] == "success"
    assert "mixes" in mix_data
    assert len(mix_data["mixes"]) == 6
    assert mix_data["mixes"][0]["id"] == "daily_mix_1"

    # 2. GET /api/recommendations/discover-weekly
    client.request("GET", "/api/recommendations/discover-weekly?user_id=dave", headers=auth_headers)
    resp_dw = client.getresponse()
    assert resp_dw.status == 200
    dw_data = json.loads(resp_dw.read().decode("utf-8"))
    assert dw_data["status"] == "success"
    assert "discover_weekly" in dw_data
    assert dw_data["discover_weekly"]["refresh_day"] == "Monday"
    assert len(dw_data["discover_weekly"]["tracks"]) >= 5

    # 3. GET /api/recommendations/daylist
    client.request("GET", "/api/recommendations/daylist?user_id=dave&hour=14&day=Friday", headers=auth_headers)
    resp_dl = client.getresponse()
    assert resp_dl.status == 200
    dl_data = json.loads(resp_dl.read().decode("utf-8"))
    assert dl_data["status"] == "success"
    assert "daylist" in dl_data
    assert dl_data["daylist"]["daypart"] == "afternoon"
    assert "friday" in dl_data["daylist"]["title"].lower()
    assert len(dl_data["daylist"]["tracks"]) >= 4

    # 4. GET /api/recommendations/context
    client.request("GET", "/api/recommendations/context?user_id=dave", headers=auth_headers)
    resp_ctx = client.getresponse()
    assert resp_ctx.status == 200
    ctx_data = json.loads(resp_ctx.read().decode("utf-8"))
    assert ctx_data["status"] == "success"
    assert "context" in ctx_data
    assert "exploration_rate" in ctx_data["context"]

    # 5. POST /api/recommendations/feedback
    fb_payload = {
        "user_id": "dave",
        "track_id": "4NRXx6U8ABQ",
        "action": "stream",
        "listen_seconds": 45
    }
    client.request("POST", "/api/recommendations/feedback", body=json.dumps(fb_payload), headers=headers)
    resp_fb = client.getresponse()
    assert resp_fb.status == 200
    fb_res = json.loads(resp_fb.read().decode("utf-8"))
    assert fb_res["status"] == "success"
    assert fb_res["feedback"]["reward_delta"] == 1.0


def test_get_daylist_and_dayparting():
    from recommender import recommendation_engine

    # Test Early Morning
    dl_early = recommendation_engine.get_daylist(user_id="test_user", hour=6, day_name="Sunday")
    assert dl_early["daypart"] == "early morning"
    assert "sunday" in dl_early["title"].lower()
    assert len(dl_early["palette"]) == 3
    assert len(dl_early["tracks"]) >= 4

    # Test Afternoon
    dl_afternoon = recommendation_engine.get_daylist(user_id="test_user", hour=15, day_name="Friday")
    assert dl_afternoon["daypart"] == "afternoon"
    assert "upbeat momentum" in dl_afternoon["title"]

    # Test Late Night
    dl_night = recommendation_engine.get_daylist(user_id="test_user", hour=1, day_name="Wednesday")
    assert dl_night["daypart"] == "late night"
    assert "lo-fi midnight thoughts" in dl_night["title"]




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


# ============================================================================
# Ranking, recsplanation and feedback loop
# ============================================================================
def test_profile_recommendations_carry_explanations(monkeypatch):
    engine = RecommendationEngine()
    monkeypatch.setattr(engine, "get_recommendations", lambda **kw: [])

    recs = engine.recommend_for_profile(
        history_ids=["4NRXx6U8ABQ"],
        liked_artists=["The Weeknd", "Arijit Singh"],
        recent_tracks=[
            {"id": "4NRXx6U8ABQ", "title": "Blinding Lights", "artist": "The Weeknd"},
            {"id": "Umqb9KENgmk", "title": "Tum Hi Ho", "artist": "Arijit Singh"},
        ],
        limit=6,
        facet="home",
        profile_id="p_explain",
    )

    assert len(recs) > 0
    assert all(r["id"] != "4NRXx6U8ABQ" for r in recs)
    for rec in recs:
        assert {"id", "title", "artist", "why", "recsplanation", "signals", "score"} <= set(rec.keys())
        assert isinstance(rec["why"], str) and rec["why"]
        assert rec["recsplanation"]["type"] in {
            "artist_affinity", "repeat_affinity", "sound_match", "exploration", "recent_rotation"
        }
        assert set(rec["signals"].keys()) == {"affinity", "taste", "novelty", "feedback", "source", "position"}
    scores = [r["score"] for r in recs]
    assert scores == sorted(scores, reverse=True)


def test_explanation_prefers_dominant_signal():
    signals = {"affinity": 0.9, "taste": 0.6, "novelty": 0.1, "feedback": 0.0, "source": 0.9, "position": 1.0}
    explanation = build_explanation({"artist": "Arijit Singh, Pritam"}, signals, "home")
    assert explanation["type"] == "artist_affinity"
    assert "Arijit Singh" in explanation["text"]

    explore = build_explanation(
        {"artist": "New Artist"},
        {"affinity": 0.0, "taste": 0.5, "novelty": 0.95, "feedback": 0.0, "source": 0.8, "position": 0.5},
        "discover",
    )
    assert explore["type"] == "exploration"


def test_select_ranked_caps_artists_then_backfills():
    scored = [
        ({"id": "a1", "artist": "Drake"}, 0.9, {}),
        ({"id": "a2", "artist": "Drake"}, 0.8, {}),
        ({"id": "a3", "artist": "Drake"}, 0.7, {}),
        ({"id": "b1", "artist": "Future"}, 0.6, {}),
    ]
    selected = select_ranked(scored, limit=4, max_per_artist=2)
    ids = [entry[0]["id"] for entry in selected]
    assert len(ids) == 4
    assert ids.count("a1") + ids.count("a2") + ids.count("a3") == 3  # backfilled after the cap pass
    assert ids[0] == "a1"
    assert [entry[1] for entry in selected] == sorted([entry[1] for entry in selected], reverse=True)


def test_feedback_store_affinity_and_persistence(tmp_path):
    path = tmp_path / "recs_feedback.json"
    store = FeedbackStore(path=path)
    store.record("p1", [{"action": "like", "artist": "Arijit Singh", "track_id": "track_a"}])

    snapshot = store.snapshot("p1")
    assert snapshot["artists"]["arijit singh"] > 0
    assert snapshot["tracks"]["track_a"] > 0
    assert snapshot["counts"]["like"] == 1

    reloaded = FeedbackStore(path=path)
    assert reloaded.snapshot("p1")["artists"]["arijit singh"] == snapshot["artists"]["arijit singh"]

    store.record("p1", [{"action": "skip", "artist": "Arijit Singh"}])
    assert store.snapshot("p1")["artists"]["arijit singh"] < snapshot["artists"]["arijit singh"]
    assert store.top_artists("p1")[0][0] == "arijit singh"


def test_feedback_seeds_recommendations(monkeypatch, tmp_path):
    engine = RecommendationEngine()
    engine.feedback_store = FeedbackStore(path=tmp_path / "fb.json")
    monkeypatch.setattr(engine, "get_recommendations", lambda **kw: [])

    for _ in range(3):
        engine.feedback_store.record("p9", [{"action": "like", "artist": "Arijit Singh"}])

    recs = engine.recommend_for_profile([], [], limit=4, facet="home", profile_id="p9")
    assert len(recs) > 0
    assert all("Arijit Singh" in rec["artist"] for rec in recs[:2])
    assert recs[0]["signals"]["affinity"] >= 0.5
    assert recs[0]["why"].startswith("Because you listen to")


@pytest.mark.unit
def test_feedback_endpoint_records_and_validates(monkeypatch, tmp_path):
    from server import SongBuddyHandler
    store = FeedbackStore(path=tmp_path / "api_feedback.json")
    monkeypatch.setattr(recommendation_engine, "feedback_store", store)

    status, _, data = _invoke_handler_post(
        SongBuddyHandler,
        "/api/feedback",
        {
            "profile_id": "p_api",
            "events": [
                {"action": "click", "track_id": "abc123", "artist": "Arijit Singh", "facet": "home"},
                {"action": "like", "track_id": "abc123", "artist": "Arijit Singh", "facet": "home"},
            ],
        },
    )
    assert status == 200
    assert data["accepted"] == 2
    assert data["counts"]["click"] == 1
    assert ["arijit singh", 1.15] == data["artists"][0]

    bad_action, _, _ = _invoke_handler_post(
        SongBuddyHandler,
        "/api/feedback",
        {"profile_id": "p_api", "events": [{"action": "teleport", "track_id": "abc123"}]},
    )
    assert bad_action == 400

    missing_profile, _, _ = _invoke_handler_post(
        SongBuddyHandler,
        "/api/feedback",
        {"events": [{"action": "click", "track_id": "abc123"}]},
    )
    assert missing_profile == 400


@pytest.mark.unit
def test_recommendations_accept_facet_and_recent_tracks(monkeypatch, tmp_path):
    from server import SongBuddyHandler
    store = FeedbackStore(path=tmp_path / "facet_feedback.json")
    monkeypatch.setattr(recommendation_engine, "feedback_store", store)
    monkeypatch.setattr(recommendation_engine, "get_recommendations", lambda **kw: [])

    status, _, data = _invoke_handler_post(
        SongBuddyHandler,
        "/api/recommendations",
        {
            "history_ids": ["4NRXx6U8ABQ"],
            "liked_artists": ["Arijit Singh"],
            "recent_tracks": [{"id": "Umqb9KENgmk", "title": "Tum Hi Ho", "artist": "Arijit Singh"}],
            "facet": "discover",
            "profile_id": "p_facet",
        },
    )
    assert status == 200
    assert isinstance(data, list) and len(data) > 0
    assert all("why" in item and "signals" in item for item in data)

    bad_recent, _, _ = _invoke_handler_post(
        SongBuddyHandler,
        "/api/recommendations",
        {"history_ids": [], "liked_artists": [], "recent_tracks": ["not-an-object"]},
    )
    assert bad_recent == 400


def test_low_quality_candidates_are_filtered():
    engine = RecommendationEngine()
    tracks = [
        {"id": "good", "title": "Kesariya", "artist": "Arijit Singh", "duration": 268},
        {"id": "long", "title": "Best of Arijit Singh", "artist": "T-Series", "duration": 10800},
        {"id": "comp", "title": "Arijit Singh Full Album Jukebox", "artist": "T-Series", "duration": 240},
        {"id": "mash", "title": "Arijit Singh Hit Songs 2026 | Best Bollywood Mashup | Collection", "artist": "Nikhil", "duration": 588},
        {"id": "hours", "title": "Non-Stop Bollywood Hits 3 Hours", "artist": "T-Series", "duration": 300},
    ]
    filtered = engine._filter_and_diversify(tracks, limit=5)
    assert [t["id"] for t in filtered] == ["good"]
