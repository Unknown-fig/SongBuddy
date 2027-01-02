"""Tests for search_index.py (local FTS index, provider registry, YouTube Music),
search_engine.py ranking additions, and server combined candidate merging."""

from __future__ import annotations

import pytest

import search_engine as se_module
import search_index as si
import server
from search_engine import search_engine
from search_index import (
    LocalSearchIndex,
    ProviderRegistry,
    YTM_SEARCH_URL,
    YTM_SONGS_FILTER_PARAMS,
    canonical_track,
    fetch_youtube_music_candidates,
    normalize_search_text,
)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _track(doc_id, title, artist, album="Single", provider="youtube_music", duration=200):
    return {
        "id": doc_id,
        "title": title,
        "artist": artist,
        "album": album,
        "duration": duration,
        "provider": provider,
        "provider_id": provider,
    }


@pytest.fixture
def index(tmp_path):
    idx = LocalSearchIndex(tmp_path / "search_test.db")
    yield idx
    idx.close()


class _FakeResponse:
    def __init__(self, status_code=200, payload=None, raise_json=False):
        self.status_code = status_code
        self._payload = payload
        self._raise_json = raise_json

    def json(self):
        if self._raise_json:
            raise ValueError("invalid json")
        return self._payload


class _FakeSession:
    def __init__(self, response):
        self.response = response
        self.calls = []

    def post(self, url, json=None, timeout=None):
        self.calls.append({"url": url, "json": json, "timeout": timeout})
        if isinstance(self.response, Exception):
            raise self.response
        return self.response


def _row_renderer(
    video_id,
    title,
    artist,
    album,
    duration_text,
    mtype="MUSIC_VIDEO_TYPE_ATV",
    via_playlist=True,
    thumbnail="https://img/row.jpg",
):
    renderer = {
        "flexColumns": [
            {"musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": [{"text": title}]}}},
            {
                "musicResponsiveListItemFlexColumnRenderer": {
                    "text": {
                        "runs": [
                            {"text": artist, "navigationEndpoint": {"browseEndpoint": {"browseId": "UCX"}}},
                            {"text": " • "},
                            {"text": album},
                            {"text": " • "},
                            {"text": duration_text},
                        ]
                    }
                }
            },
        ],
        "thumbnail": {"musicThumbnailRenderer": {"thumbnail": {"thumbnails": [{"url": thumbnail}]}}},
        "overlay": {
            "musicItemThumbnailOverlayRenderer": {
                "content": {
                    "musicPlayButtonRenderer": {
                        "playNavigationEndpoint": {
                            "watchEndpoint": {
                                "videoId": video_id,
                                "watchEndpointMusicSupportedConfigs": {
                                    "watchEndpointMusicConfig": {"musicVideoType": mtype}
                                },
                            }
                        }
                    }
                }
            }
        },
    }
    if via_playlist:
        renderer["playlistItemData"] = {"videoId": video_id}
    return {"musicResponsiveListItemRenderer": renderer}


def _card_renderer(video_id, title, artist, album, duration_text):
    subtitle_runs = [
        {"text": artist, "navigationEndpoint": {"browseEndpoint": {"browseId": "UC1"}}},
        {"text": " • "},
        {"text": album},
    ]
    if duration_text is not None:
        subtitle_runs += [{"text": " • "}, {"text": duration_text}]
    return {
        "musicCardShelfRenderer": {
            "title": {"runs": [{"text": title, "navigationEndpoint": {"watchEndpoint": {"videoId": video_id}}}]},
            "subtitle": {"runs": subtitle_runs},
            "thumbnail": {
                "musicThumbnailRenderer": {"thumbnail": {"thumbnails": [{"url": "https://img/card.jpg"}]}}
            },
        }
    }


def _ytm_payload():
    return {
        "contents": {
            "sectionListRenderer": {
                "contents": [
                    _card_renderer("cardVID1234", "Top Card Song", "Card Artist", "Card Album", "3:45"),
                    _card_renderer("cardNoDur01", "Album Card", "Card Artist", "Some Album", None),
                    _row_renderer("respVID0001", "Row Song One", "Row Artist", "Row Album", "4:05"),
                    _row_renderer("respVID0001", "Duplicate Row", "Dup Artist", "Dup Album", "2:00"),
                    _row_renderer(
                        "respVID0002", "Live Video", "Video Artist", "Single", "3:10",
                        mtype="MUSIC_VIDEO_TYPE_OMV", via_playlist=False,
                    ),
                    _row_renderer("bad", "Invalid ID Row", "Bad Artist", "Bad Album", "1:00"),
                    _row_renderer("cardVID1234", "Card Duplicate", "Dup Artist", "Dup Album", "3:45"),
                    {"musicResponsiveListItemRenderer": {"flexColumns": "nope"}},
                    _row_renderer("limitVID001", "Extra Song", "Extra Artist", "Extra Album", "2:30", via_playlist=True),
                ]
            }
        }
    }


# ---------------------------------------------------------------------------
# Normalisation helpers
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_normalize_search_text_and_canonical_track():
    assert normalize_search_text("  Beyoncé & JAY-Z — Crazy in Love! ") == "beyonce and jay z crazy in love"
    assert normalize_search_text(None) == ""
    assert normalize_search_text("!!!") == ""
    assert normalize_search_text("___") == "___"  # underscores are word characters

    track = canonical_track(video_id="dQw4w9WgXcQ", title="Song", artist="Artist", duration=225)
    assert track["id"] == "dQw4w9WgXcQ"
    assert track["artist"] == "Artist"
    assert track["artists"] == ["Artist"]
    assert track["album"] == "Single"
    assert track["duration"] == 225
    assert track["duration_ms"] == 225000
    assert track["duration_formatted"] == "3:45"
    assert track["thumbnail"] == "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg"
    assert track["provider"] == "youtube_music"
    assert track["provider_id"] == "youtube_music"
    assert track["media_type"] == "song"
    assert track["badge"] == "Song"
    assert track["is_video"] is False
    assert track["is_official_audio"] is True
    assert track["is_live"] is False

    video = canonical_track(
        video_id="dQw4w9WgXcQ", title="Clip", artist="Artist", album="Album",
        thumbnail="https://img/x.jpg", is_video=True,
    )
    assert video["album"] == "Album"
    assert video["album_name"] == "Album"
    assert video["thumbnail"] == "https://img/x.jpg"
    assert video["media_type"] == "video"
    assert video["badge"] == "Music Video"
    assert video["is_video"] is True

    unknown = canonical_track(video_id="dQw4w9WgXcQ", title="T", artist="")
    assert unknown["artist"] == "Unknown Artist"
    assert unknown["artists"] == []
    assert canonical_track(video_id="dQw4w9WgXcQ", title="T", artist="A", duration=None)["duration_formatted"] == "0:00"


# ---------------------------------------------------------------------------
# LocalSearchIndex
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_local_index_search_ranking_and_diacritics(index):
    assert index.count() == 0
    indexed = index.index_tracks([
        _track("vid000001", "Midnight Echo", "Neon Band", "Night", duration=210),
        _track("vid000002", "Echo", "Other", "Single", duration=180, provider="yt_dlp"),
        _track("vid000003", "Café Nights", "Ártist", "Live", duration=200, provider="local"),
        _track("vid000004", "Go", "Ed", "Single", duration=90, provider="local"),
    ])
    assert indexed == 4
    assert index.count() == 4

    hits = index.search("Echo")
    assert [h["id"] for h in hits] == ["vid000002", "vid000001"]
    assert all(h["provider"] for h in hits)

    # Diacritics and case are folded at index and query time.
    cafe = index.search("CAFÉ")
    assert [h["id"] for h in cafe] == ["vid000003"]
    assert index.search("artist")[0]["id"] == "vid000003"

    # Two-character tokens fall back from trigram FTS to LIKE.
    short = index.search("ed")
    assert [h["id"] for h in short] == ["vid000004"]

    # Provider filter and limit.
    assert [h["id"] for h in index.search("Echo", provider="yt_dlp")] == ["vid000002"]
    assert len(index.search("Echo", limit=1)) == 1
    assert index.search("zzzznotfound") == []
    assert index.search("") == []
    assert index.search("   ")[:] == []

    # Updating an existing doc replaces payload and keeps a single row.
    index.index_track(_track("vid000004", "Go Renamed", "Ed", "Single", duration=95, provider="local"))
    assert index.count() == 4
    assert index.search("Renamed")[0]["id"] == "vid000004"


@pytest.mark.unit
def test_local_index_like_fallback_and_escaping(tmp_path):
    idx = LocalSearchIndex(tmp_path / "like.db", allow_fts=False)
    try:
        assert idx.stats()["ftsEnabled"] is False
        idx.index_tracks([
            _track("under00001", "a_b", "Artist One"),
            _track("wild000001", "axb", "Artist Two"),
            _track("short00001", "Echo", "Ed"),
        ])
        # Underscore must be matched literally, not as a SQL wildcard.
        hits = idx.search("a_b")
        assert [h["id"] for h in hits] == ["under00001"]
        # Trigram-incompatible short query still works through LIKE.
        assert [h["id"] for h in idx.search("ed")] == ["short00001"]
        # FTS-style quotes / punctuation must not raise.
        assert isinstance(idx.search('a"b'), list)
        assert idx.search("!!!") == []
    finally:
        idx.close()


@pytest.mark.unit
def test_local_index_rank_hint_tie_break_and_min_update(index):
    index.index_track(_track("tie000002", "Tie Song", "Same Artist", provider="p1"), rank_hint=0)
    index.index_track(_track("tie000001", "Tie Song", "Same Artist", provider="p1"), rank_hint=5)

    hits = index.search("Tie Song")
    assert [h["id"] for h in hits] == ["tie000002", "tie000001"]

    # Re-indexing with a larger rank_hint must not lose the better earlier rank.
    index.index_track(_track("tie000001", "Tie Song", "Same Artist", provider="p1"), rank_hint=9)
    assert [h["id"] for h in index.search("Tie Song")] == ["tie000002", "tie000001"]

    # Re-indexing with a better rank flips the tie; equal ranks break on doc_key.
    index.index_track(_track("tie000001", "Tie Song", "Same Artist", provider="p1"), rank_hint=0)
    assert [h["id"] for h in index.search("Tie Song")] == ["tie000001", "tie000002"]


@pytest.mark.unit
def test_local_index_remove_clear_and_stats(index):
    index.index_track(_track("sameDoc001", "Doc One", "Artist A", provider="p1"))
    index.index_track(_track("sameDoc001", "Doc One", "Artist A", provider="p2"))
    index.index_track(_track("otherDoc01", "Doc Two", "Artist B", provider="p1"))
    assert index.count() == 3

    stats = index.stats()
    assert stats["documents"] == 3
    assert stats["providers"] == {"p1": 2, "p2": 1}
    assert stats["dbPath"] == "search_test.db"
    assert isinstance(stats["ftsEnabled"], bool)

    # Remove one provider-specific doc, then all providers for an id.
    assert index.remove_track("sameDoc001", provider="p1") == 1
    assert index.count() == 2
    assert index.remove_track("sameDoc001") == 1
    assert index.count() == 1
    assert index.remove_track("missing") == 0
    assert index.remove_track("") == 0
    assert index.search("Doc One") == []

    index.clear()
    assert index.count() == 0
    assert index.stats()["documents"] == 0

    # Invalid inputs are ignored.
    assert index.index_track(None) is None
    assert index.index_track({}) is None
    assert index.index_track({"id": "", "title": "No ID"}) is None
    assert index.index_track({"id": "hasId12345", "title": ""}) is None


# ---------------------------------------------------------------------------
# ProviderRegistry
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_provider_registry_ordering_enable_and_priority():
    reg = ProviderRegistry("unit")
    reg.register("p1", "Provider One", lambda q, limit=20: [])
    reg.register("p2", "Provider Two", lambda q, limit=20: [])
    reg.register("p3", "Provider Three", lambda q, limit=20: [], priority=5)
    assert reg.enabled_provider_ids() == ["p3", "p1", "p2"]
    status = reg.providers_status()
    assert [s["id"] for s in status] == ["p3", "p1", "p2"]
    assert [s["priority"] for s in status] == [1, 2, 3]
    assert all(s["enabled"] for s in status)

    assert reg.set_enabled("p2", False) is False
    assert reg.enabled_provider_ids() == ["p3", "p1"]
    with pytest.raises(KeyError):
        reg.set_enabled("missing", True)

    assert reg.set_priority(["p2", "p3"]) == ["p2", "p3", "p1"]
    with pytest.raises(ValueError):
        reg.set_priority(["p3", "missing"])
    with pytest.raises(ValueError):
        reg.set_priority("p3")

    # Re-registering keeps ordering slot and updates metadata.
    reg.set_enabled("p2", True)
    reg.register("p1", "Provider One Renamed", lambda q, limit=20: [], priority=30, enabled=False)
    assert reg.providers_status()[2]["label"] == "Provider One Renamed"
    assert reg.enabled_provider_ids() == ["p2", "p3"]

    assert reg.stats() == {
        "name": "unit",
        "providers": 3,
        "enabled": 2,
        "order": ["p2", "p3", "p1"],
    }
    assert reg.unregister("p3") is True
    assert reg.unregister("p3") is False
    with pytest.raises(ValueError):
        reg.register("", "Bad", lambda q, limit=20: [])
    with pytest.raises(TypeError):
        reg.register("bad", "Bad", "not-callable")


@pytest.mark.unit
def test_provider_registry_search_isolates_errors_and_copies_results():
    raw_a = {"id": "a1"}
    raw_b = {"id": "b1", "provider": "keep-me"}
    reg = ProviderRegistry("merge")

    def fetch_a(q, limit=20):
        return [raw_a]

    def fetch_b(q, limit=20):
        return [raw_b, "not-a-dict"]

    def fetch_broken(q, limit=20):
        raise RuntimeError("boom")

    reg.register("a", "A", fetch_a, priority=10)
    reg.register("b", "B", fetch_b, priority=20)
    reg.register("broken", "Broken", fetch_broken, priority=5)

    results = reg.search("query", limit=5)
    assert [r["id"] for r in results] == ["a1", "b1"]
    assert results[0]["provider"] == "a"  # defaulted on the copy
    assert results[1]["provider"] == "keep-me"  # explicit provider preserved
    assert "provider" not in raw_a  # source dict not mutated

    # Explicit provider order overrides priority; disabled/unknown are skipped.
    reg.set_enabled("b", False)
    assert [r["id"] for r in reg.search("q", providers=["b", "a"])] == ["a1"]
    reg.set_enabled("b", True)
    assert [r["id"] for r in reg.search("q", providers=["b", "a", "unknown"])] == ["b1", "a1"]
    assert reg.search("") == []


# ---------------------------------------------------------------------------
# YouTube Music InnerTube provider
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_fetch_youtube_music_candidates_parses_cards_and_rows():
    session = _FakeSession(_FakeResponse(200, _ytm_payload()))
    results = fetch_youtube_music_candidates("  test query  ", limit=10, session=session)

    assert len(session.calls) == 1
    call = session.calls[0]
    assert call["url"] == YTM_SEARCH_URL
    assert call["json"]["query"] == "test query"
    assert call["json"]["params"] == YTM_SONGS_FILTER_PARAMS
    assert call["json"]["context"]["client"]["clientName"] == "WEB_REMIX"

    assert [r["id"] for r in results] == [
        "cardVID1234",
        "respVID0001",
        "respVID0002",
        "limitVID001",
    ]

    card = results[0]
    assert card["title"] == "Top Card Song"
    assert card["artist"] == "Card Artist"
    assert card["artists"] == ["Card Artist"]
    assert card["album"] == "Card Album"
    assert card["duration"] == 225
    assert card["thumbnail"] == "https://img/card.jpg"
    assert card["provider"] == "youtube_music"
    assert card["is_official_audio"] is True
    assert card["is_video"] is False

    row = results[1]
    assert row["title"] == "Row Song One"
    assert row["artist"] == "Row Artist"
    assert row["album"] == "Row Album"
    assert row["duration"] == 245
    assert row["duration_ms"] == 245000
    assert row["thumbnail"] == "https://img/row.jpg"
    assert row["is_official_audio"] is True
    assert row["is_video"] is False
    assert row["badge"] == "Song"

    video = results[2]
    assert video["id"] == "respVID0002"  # resolved from overlay watchEndpoint
    assert video["is_video"] is True
    assert video["is_official_audio"] is False
    assert video["media_type"] == "video"
    assert video["badge"] == "Music Video"

    # Limit is honoured and duplicates/invalid rows stay excluded.
    limited = fetch_youtube_music_candidates("test query", limit=2, session=_FakeSession(_FakeResponse(200, _ytm_payload())))
    assert [r["id"] for r in limited] == ["cardVID1234", "respVID0001"]


@pytest.mark.unit
def test_fetch_youtube_music_candidates_handles_failures_and_empty_query():
    cases = [
        _FakeResponse(500, {"error": "server"}),          # HTTP error
        _FakeResponse(200, None, raise_json=True),        # invalid JSON
        _FakeResponse(200, ["not", "a", "dict"]),         # unexpected JSON shape
        RuntimeError("network down"),                     # transport exception
    ]
    for response in cases:
        session = _FakeSession(response)
        assert fetch_youtube_music_candidates("query", session=session) == []

    empty_session = _FakeSession(_FakeResponse(200, _ytm_payload()))
    assert fetch_youtube_music_candidates("   ", session=empty_session) == []
    assert empty_session.calls == []


# ---------------------------------------------------------------------------
# search_engine ranking additions
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_variant_demotion_and_request_override():
    score = search_engine.calculate_relevance_score

    remix = {"id": "vidremix001", "title": "Stay (Remix)", "artist": "The Kid"}
    assert score(remix, "Stay", set(), set()) == 71.0  # 75 prefix + 12 token - 16 remix

    # When the request asks for the variant, the demotion penalty is skipped.
    remix_long = {"id": "vidremix002", "title": "Stay (Remix Extended Club Version)", "artist": "The Kid"}
    assert score(remix_long, "Stay", set(), set()) == 71.0  # 75 + 12 - 16
    assert score(remix_long, "Stay Remix", set(), set()) == 12.0  # 12 token, no penalty

    slowed = {"id": "vidslowed01", "title": "Stay (Slowed + Reverb)", "artist": "The Kid"}
    assert score(slowed, "Stay", set(), set()) == 59.0  # 75 + 12 - 28

    karaoke = {"id": "vidkaraoke1", "title": "Stay (Karaoke Version)", "artist": "The Kid"}
    assert score(karaoke, "Stay", set(), set()) == 57.0  # 75 + 12 - 30

    live = {"id": "vidlive0001", "title": "Stay - Live", "artist": "The Kid"}
    assert score(live, "Stay", set(), set()) == 77.0  # 75 + 12 - 10

    loop = {"id": "vidloop0001", "title": "Stay 1 hour loop", "artist": "The Kid"}
    assert score(loop, "Stay", set(), set()) == 62.0  # 75 + 12 - 25

    clean = {"id": "vidclean001", "title": "Stay", "artist": "The Kid"}
    assert score(clean, "Stay", set(), set()) == 147.0  # 100 exact + 12 token + 35 fuzzy


@pytest.mark.unit
def test_search_dedupes_video_ids_and_boosts_youtube_music():
    def fetcher(q, limit=None):
        return [
            {"id": "dupeVID0001", "title": "Tie Song", "artist": "Artist X", "duration": 200},
            {"id": "dupeVID0001", "title": "Tie Song Different", "artist": "Artist Z", "duration": 201},
            {"id": "ytmVID00001", "title": "Tie Song", "artist": "Artist Y", "duration": 200, "provider": "youtube_music"},
            {"id": "ytdlpVID001", "title": "Tie Song", "artist": "Artist W", "duration": 200, "provider": "yt_dlp"},
            {"id": "", "title": "No ID", "artist": "Artist Q", "duration": 200},
            {"id": "shortVID001", "title": "Tie Song Short", "artist": "Artist S", "duration": 10},
        ]

    result = search_engine.search("Tie Song", user_id=None, limit=10, structured=True, external_fetcher=fetcher)
    ids = [t["id"] for t in result["tracks"]]
    assert ids == ["ytmVID00001", "dupeVID0001", "ytdlpVID001"]
    assert "Tie Song Different" not in [t["title"] for t in result["tracks"]]
    assert result["top_result"]["id"] == "ytmVID00001"
    assert result["top_result"]["title"] == "Tie Song"

    # The boost is what puts the YouTube Music row ahead of equally scoring rows.
    no_provider_fetcher = lambda q, limit=None: [  # noqa: E731
        {"id": "firstVID001", "title": "Tie Song", "artist": "Artist X", "duration": 200},
        {"id": "ytmVID00001", "title": "Tie Song", "artist": "Artist Y", "duration": 200, "provider": "youtube_music"},
    ]
    ranked = search_engine.search("Tie Song", limit=10, structured=True, external_fetcher=no_provider_fetcher)
    assert [t["id"] for t in ranked["tracks"]] == ["ytmVID00001", "firstVID001"]

    flat = search_engine.search("Tie Song", limit=1, structured=False, external_fetcher=fetcher)
    assert isinstance(flat, list)
    assert len(flat) == 1
    assert flat[0]["id"] == "ytmVID00001"


# ---------------------------------------------------------------------------
# server._fetch_combined_external_candidates
# ---------------------------------------------------------------------------

class _FakeLocalIndex:
    def __init__(self, search_results=None, search_error=None):
        self.indexed = []
        self.searches = []
        self._search_results = search_results or []
        self._search_error = search_error

    def index_tracks(self, tracks, source=None):
        self.indexed.append(list(tracks))
        return len(tracks)

    def search(self, query, limit=20, *, provider=None):
        self.searches.append((query, limit))
        if self._search_error:
            raise self._search_error
        return list(self._search_results)


def _ytm_rows(count):
    return [
        {"id": f"ytm{i:08d}", "title": f"YTM {i}", "artist": "Artist", "duration": 200, "provider": "youtube_music"}
        for i in range(count)
    ]


@pytest.mark.unit
def test_combined_candidates_primary_only_when_enough(monkeypatch):
    fake_index = _FakeLocalIndex()
    calls = []

    def fake_ytm(q, limit):
        calls.append((q, limit))
        return _ytm_rows(12)

    monkeypatch.setattr(server, "fetch_youtube_music_candidates", fake_ytm)
    monkeypatch.setattr(server, "_raw_fetch_youtube_candidates", lambda *a, **k: (_ for _ in ()).throw(AssertionError("yt-dlp must not run")))
    monkeypatch.setattr(server, "local_search_index", fake_index)

    result = server._fetch_combined_external_candidates("  test query  ", limit=5)
    assert calls == [("test query", 12)]  # per_provider = max(limit, 12)
    assert [r["id"] for r in result] == [f"ytm{i:08d}" for i in range(12)]
    assert len(fake_index.indexed) == 1
    assert len(fake_index.indexed[0]) == 12
    assert fake_index.searches == []


@pytest.mark.unit
def test_combined_candidates_falls_back_and_dedupes_keeping_primary(monkeypatch):
    fake_index = _FakeLocalIndex(search_results=[
        {"id": "ytm00000002", "title": "Local Duplicate"},
        {"id": "local000001", "title": "Local Only"},
    ])
    fallback_calls = []

    monkeypatch.setattr(server, "fetch_youtube_music_candidates", lambda q, limit: [
        {"id": "shared00001", "title": "Primary Shared"},
        {"id": "ytm00000002", "title": "Primary Two"},
    ])

    def fake_ytdlp(q, limit):
        fallback_calls.append((q, limit))
        return [
            {"id": "shared00001", "title": "Fallback Duplicate"},
            {"id": "fallback001", "title": "Fallback Only"},
        ]

    monkeypatch.setattr(server, "_raw_fetch_youtube_candidates", fake_ytdlp)
    monkeypatch.setattr(server, "local_search_index", fake_index)

    result = server._fetch_combined_external_candidates("test query", limit=5)
    assert fallback_calls == [("test query", 5)]
    assert [r["id"] for r in result] == ["shared00001", "ytm00000002", "fallback001", "local000001"]
    assert result[0]["title"] == "Primary Shared"
    assert fake_index.searches == [("test query", 10)]  # min(max(limit, 10), 40)


@pytest.mark.unit
def test_combined_candidates_skips_local_lookup_when_fallback_fills_limit(monkeypatch):
    fake_index = _FakeLocalIndex(search_results=[{"id": "local000001", "title": "Local"}])
    monkeypatch.setattr(server, "fetch_youtube_music_candidates", lambda q, limit: [])
    monkeypatch.setattr(server, "_raw_fetch_youtube_candidates", lambda q, limit: [{"id": "fallback001", "title": "FB"}])
    monkeypatch.setattr(server, "local_search_index", fake_index)

    result = server._fetch_combined_external_candidates("q", limit=1)
    assert [r["id"] for r in result] == ["fallback001"]
    assert fake_index.searches == []


@pytest.mark.unit
def test_combined_candidates_survives_provider_failures(monkeypatch):
    fake_index = _FakeLocalIndex(search_error=RuntimeError("index down"))
    monkeypatch.setattr(server, "fetch_youtube_music_candidates", lambda q, limit: (_ for _ in ()).throw(RuntimeError("ytm down")))
    monkeypatch.setattr(server, "_raw_fetch_youtube_candidates", lambda q, limit: (_ for _ in ()).throw(RuntimeError("ytdlp down")))
    monkeypatch.setattr(server, "local_search_index", fake_index)

    assert server._fetch_combined_external_candidates("q", limit=3) == []
    assert server._fetch_combined_external_candidates("   ", limit=3) == []
