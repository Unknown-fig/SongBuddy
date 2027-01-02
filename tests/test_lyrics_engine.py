"""Tests for the lyrics finder / worker engine (lyrics_engine.py) and its HTTP API."""

from __future__ import annotations

import json
import time

import pytest

import lyrics_engine as le
from lyrics_engine import (
    LyricsEngine,
    is_valid_match,
    lines_have_word_sync,
    lines_to_lrc,
    parse_lrc,
    parse_lyricsfile,
    parse_lyricsplus,
    parse_ttml,
    plain_text_from_lines,
    track_key,
)

SAMPLE_LRC = """[ar:Test Artist]
[ti:Test Song]
[00:01.00]First line
[00:02.50]Second line
"""

ENHANCED_LRC = """[00:01.00]<00:01.000>Hello <00:01.400>world <00:01.800>again
[00:04.25]Plain line
"""

TTML_SAMPLE = """<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml">
  <body>
    <div>
      <p begin="00:00:01.000" end="00:00:04.000">
        <span begin="00:00:01.000" end="00:00:01.500">Hello </span>
        <span begin="00:00:01.500" end="00:00:02.000">world</span>
      </p>
      <p begin="00:00:05.000" end="00:00:07.000">Plain TTML line</p>
    </div>
  </body>
</tt>
"""

LYRICSFILE_SAMPLE = """version: 1.0
lines:
- text: "Hello world"
  start_ms: 1000
  end_ms: 2600
  words:
  - text: "Hello "
    start_ms: 1000
  - text: "world"
    start_ms: 1500
- text: "Second line"
  start_ms: 3000
  end_ms: 4200
  words: []
"""


# ---------------------------------------------------------------------------
# Parsers
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_parse_lrc_plain_and_metadata_skipped():
    lines = parse_lrc(SAMPLE_LRC)
    assert len(lines) == 2
    assert lines[0]["time"] == 1.0
    assert lines[0]["text"] == "First line"
    assert lines[0]["words"] == []
    assert lines[1]["time"] == 2.5
    assert parse_lrc(None) == []
    assert parse_lrc("") == []


@pytest.mark.unit
def test_parse_lrc_time_fraction_handling():
    lines = parse_lrc("[00:02.50]Two point five\n[00:03.005]Three\n[01:00]Minute")
    times = [line["time"] for line in lines]
    assert times == [2.5, 3.005, 60.0]


@pytest.mark.unit
def test_parse_lrc_enhanced_word_tags():
    lines = parse_lrc(ENHANCED_LRC)
    assert len(lines) == 2
    first = lines[0]
    assert first["time"] == 1.0
    assert first["text"] == "Hello world again"
    assert len(first["words"]) == 3
    assert [w["time"] for w in first["words"]] == [1.0, 1.4, 1.8]
    assert first["words"][0]["text"] == "Hello "
    assert lines[1]["words"] == []
    assert lines_have_word_sync(lines) is True


@pytest.mark.unit
def test_parse_lrc_multiple_timestamps_and_offset():
    lrc = "[offset:500]\n[00:01.00][00:05.00]Chorus\n[00:10.00]Finale\n"
    lines = parse_lrc(lrc)
    assert [line["time"] for line in lines] == [0.5, 4.5, 9.5]
    assert lines[0]["text"] == "Chorus"
    assert lines[1]["text"] == "Chorus"
    assert lines[2]["text"] == "Finale"


@pytest.mark.unit
def test_parse_lrc_skips_blank_and_symbol_only_lines():
    lines = parse_lrc("[00:01.00]\n[00:02.00]♪\n[00:03.00]Real\n")
    assert len(lines) == 1
    assert lines[0]["text"] == "Real"


@pytest.mark.unit
def test_parse_ttml_lines_and_word_spans():
    lines = parse_ttml(TTML_SAMPLE)
    assert len(lines) == 2
    assert lines[0]["time"] == 1.0
    assert lines[0]["text"] == "Hello world"
    assert [w["time"] for w in lines[0]["words"]] == [1.0, 1.5]
    assert lines[1]["time"] == 5.0
    assert lines[1]["text"] == "Plain TTML line"
    assert lines[1]["words"] == []
    assert parse_ttml("not xml") == []
    assert parse_ttml("") == []


@pytest.mark.unit
def test_parse_lyricsfile_yaml_subset_with_word_timings():
    lines = parse_lyricsfile(LYRICSFILE_SAMPLE)
    assert len(lines) == 2
    assert lines[0]["time"] == 1.0
    assert lines[0]["text"] == "Hello world"
    assert [w["time"] for w in lines[0]["words"]] == [1.0, 1.5]
    assert lines[1]["time"] == 3.0
    assert lines[1]["text"] == "Second line"
    assert lines[1]["words"] == []
    assert parse_lyricsfile(None) == []
    assert parse_lyricsfile("nothing here") == []


@pytest.mark.unit
def test_parse_lyricsplus_absolute_and_relative_word_times():
    payload = {
        "metadata": {"title": "X", "artist": "Y"},
        "lyrics": [
            {
                "time": 1000,
                "text": "Hello world",
                "syllables": [
                    {"time": 1000, "text": "Hello "},
                    {"time": 1500, "text": "world"},
                ],
            },
            {"time": 3000, "text": "Second line"},
            {
                "time": 5000,
                "text": "Relative line",
                "syllables": [
                    {"time": 0, "text": "Relative "},
                    {"time": 400, "text": "line"},
                ],
            },
            {"text": "No time skipped"},
        ],
    }
    lines = parse_lyricsplus(payload)
    assert [line["time"] for line in lines] == [1.0, 3.0, 5.0]
    assert [w["time"] for w in lines[0]["words"]] == [1.0, 1.5]
    assert lines[1]["words"] == []
    assert [w["time"] for w in lines[2]["words"]] == [5.0, 5.4]
    assert parse_lyricsplus(None) == []
    assert parse_lyricsplus({"lyrics": "nope"}) == []


@pytest.mark.unit
def test_lines_to_lrc_roundtrip_enhanced_and_plain():
    lines = parse_lrc(ENHANCED_LRC)
    enhanced = lines_to_lrc(lines, enhanced=True)
    reparsed = parse_lrc(enhanced)
    assert len(reparsed) == len(lines)
    assert reparsed[0]["text"] == "Hello world again"
    assert [w["time"] for w in reparsed[0]["words"]] == [1.0, 1.4, 1.8]
    plain = lines_to_lrc(lines, enhanced=False)
    assert "<" not in plain
    assert plain_text_from_lines(lines) == "Hello world again\nPlain line"


# ---------------------------------------------------------------------------
# Matching validation
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_is_valid_match_accepts_clean_hits():
    assert is_valid_match("Shape of You", "Ed Sheeran", "Shape of You", "Ed Sheeran") is True
    assert is_valid_match("Shape of You", "Ed Sheeran", "Shape of You (feat. Someone)", "Ed Sheeran", 234, 235) is True
    assert is_valid_match("Shape of You", "Ed Sheeran", "shape of you", "Ed Sheeran - Topic") is True
    assert is_valid_match("Song", "Artist", "Song", "Artist", 200, 212) is True


@pytest.mark.unit
def test_is_valid_match_rejects_mismatches_and_variants():
    # Wrong title / artist.
    assert is_valid_match("Blinding Lights", "The Weeknd", "Completely Different", "The Weeknd") is False
    assert is_valid_match("Blinding Lights", "The Weeknd", "Blinding Lights", "Other Band") is False
    assert is_valid_match("", "Artist", "Title", "Artist") is False
    # Alternate versions unless explicitly requested.
    assert is_valid_match("Shape of You", "Ed Sheeran", "Shape of You (Remix)", "Ed Sheeran") is False
    assert is_valid_match("Shape of You", "Ed Sheeran", "Shape of You - Live", "Ed Sheeran") is False
    assert is_valid_match("Shape of You", "Ed Sheeran", "Shape of You (Karaoke Version)", "Ed Sheeran") is False
    assert is_valid_match("Shape of You (Remix)", "Ed Sheeran", "Shape of You (Remix)", "Ed Sheeran") is True
    # Duration mismatch beyond max(12s, 10%).
    assert is_valid_match("Song", "Artist", "Song", "Artist", 200, 260) is False
    assert is_valid_match("Song", "Artist", "Song", "Artist", 200, 220) is True


@pytest.mark.unit
def test_track_key_and_normalization():
    assert track_key("  Shape of You (Radio Edit) ", "Ed Sheeran - Topic") == "shape of you|ed sheeran"
    assert track_key("Song (feat. Guest)", "Artist") == "song|artist"


# ---------------------------------------------------------------------------
# Engine helpers
# ---------------------------------------------------------------------------

def _line_result(provider="lrclib", duration=200.0, text="Line synced text"):
    return {
        "provider": provider,
        "format": "lrc",
        "hasWordSync": False,
        "lines": [{"time": 1.0, "text": text, "words": []}],
        "syncedLyrics": f"[00:01.00]{text}",
        "plainLyrics": text,
        "duration": duration,
    }


def _word_result(provider="lyricsplus", duration=200.0, text="Word synced text"):
    words = [
        {"time": 1.0, "text": "Word "},
        {"time": 1.4, "text": "synced "},
        {"time": 1.8, "text": "text"},
    ]
    lines = [{"time": 1.0, "text": text, "words": words}]
    return {
        "provider": provider,
        "format": "elrc",
        "hasWordSync": True,
        "lines": lines,
        "syncedLyrics": lines_to_lrc(lines, enhanced=True),
        "plainLyrics": text,
        "duration": duration,
    }


@pytest.fixture
def engine(tmp_path):
    eng = LyricsEngine(tmp_path / "lyrics_test.db")
    yield eng
    try:
        eng._conn.close()
    except Exception:
        pass


# ---------------------------------------------------------------------------
# Engine behaviour
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_best_timing_prefers_word_sync_and_caches_result(engine, monkeypatch):
    calls = []

    def fake_call(pid, title, artist, duration):
        calls.append(pid)
        if pid == "lrclib":
            return _line_result("lrclib", duration=200.0)
        if pid == "lyricsplus":
            return _word_result("lyricsplus", duration=201.0)
        return None

    monkeypatch.setattr(engine, "_call_provider", fake_call)

    result = engine.get_lyrics("Best Timing Song", "Artist", 200.0)
    assert result["provider"] == "lyricsplus"
    assert result["hasWordSync"] is True
    assert result["format"] == "elrc"
    assert result["cached"] is False
    assert len(result["lines"]) == 1
    assert len(result["lines"][0]["words"]) == 3
    assert result["trackKey"] == "best timing song|artist"
    assert result["providersTried"] == ["lrclib", "lyricsplus"]
    assert calls == ["lrclib", "lyricsplus"]

    # Second lookup is served from the SQLite cache without touching providers.
    calls.clear()
    cached = engine.get_lyrics("Best Timing Song", "Artist", 200.0)
    assert cached["cached"] is True
    assert cached["provider"] == "lyricsplus"
    assert cached["hasWordSync"] is True
    assert calls == []


@pytest.mark.unit
def test_provider_order_mode_takes_first_hit(engine, monkeypatch):
    calls = []

    def fake_call(pid, title, artist, duration):
        calls.append(pid)
        if pid == "lrclib":
            return _line_result("lrclib", duration=200.0)
        if pid == "lyricsplus":
            return _word_result("lyricsplus", duration=200.0)
        return None

    monkeypatch.setattr(engine, "_call_provider", fake_call)
    engine.update_settings({"timing_mode": "provider_order"})

    result = engine.get_lyrics("Order Mode Song", "Artist", 200.0)
    assert result["provider"] == "lrclib"
    assert result["hasWordSync"] is False
    assert result["timingMode"] == "provider_order"
    assert calls == ["lrclib"]


@pytest.mark.unit
def test_best_timing_prefers_closer_duration_at_equal_quality(engine, monkeypatch):
    def fake_call(pid, title, artist, duration):
        if pid == "lrclib":
            return _word_result("lrclib", duration=280.0)
        if pid == "lyricsplus":
            return _word_result("lyricsplus", duration=201.0)
        return None

    monkeypatch.setattr(engine, "_call_provider", fake_call)
    result = engine.get_lyrics("Duration Song", "Artist", 200.0)
    assert result["provider"] == "lyricsplus"


@pytest.mark.unit
def test_no_provider_results_returns_consistent_empty_payload(engine, monkeypatch):
    monkeypatch.setattr(engine, "_call_provider", lambda *a, **k: None)
    result = engine.get_lyrics("Missing Song", "Nobody", 123.0)
    assert result["provider"] is None
    assert result["format"] == "none"
    assert result["syncedLyrics"] is None
    assert result["plainLyrics"] == ""
    assert result["lines"] == []
    assert result["providersTried"] == [
        "lrclib", "lyricsplus", "lrcred", "zarz", "paxsenix", "qqmusic", "genius",
    ]
    assert result["cached"] is False
    assert result["trackKey"] == "missing song|nobody"

    empty = engine.get_lyrics("", "Nobody")
    assert empty["format"] == "none"
    assert empty["trackKey"] == ""


@pytest.mark.unit
def test_offsets_are_clamped_and_validated(engine, monkeypatch):
    assert engine.get_offset("song|artist") == 0
    assert engine.set_offset("song|artist", 1250) == 1250
    assert engine.get_offset("song|artist") == 1250
    assert engine.set_offset("song|artist", 999999) == le.OFFSET_MAX_MS == 30000
    assert engine.set_offset("song|artist", -999999) == le.OFFSET_MIN_MS == -30000
    assert engine.set_offset("song|artist", 0) == 0

    for bad in (True, False, "abc", 1.5, None, [1]):
        with pytest.raises(ValueError):
            engine._clean_offset(bad)


@pytest.mark.unit
def test_get_lyrics_includes_stored_offset(engine, monkeypatch):
    monkeypatch.setattr(engine, "_call_provider", lambda pid, *a, **k: _line_result(pid) if pid == "lrclib" else None)
    engine.set_offset("offset lyric song|artist", 750)
    result = engine.get_lyrics("Offset Lyric Song", "Artist", 200.0)
    assert result["offsetMs"] == 750
    cached = engine.get_lyrics("Offset Lyric Song", "Artist", 200.0)
    assert cached["offsetMs"] == 750


@pytest.mark.unit
def test_settings_defaults_validation_and_persistence(engine):
    defaults = engine.get_settings()
    assert defaults["timing_mode"] == "best_timing"
    assert defaults["font_scale"] == 100
    assert defaults["keep_screen_on"] is False
    assert defaults["line_in_player"] is False
    assert defaults["global_offset_ms"] == 0
    assert defaults["multi_person"] is True
    assert defaults["show_translation"] is False
    assert defaults["show_transliteration"] is False
    assert defaults["provider_order"] == [
        "lrclib", "lyricsplus", "lrcred", "zarz", "paxsenix", "qqmusic", "genius",
    ]
    assert defaults["provider_enabled"] == {pid: True for pid in le.DEFAULT_PROVIDER_ORDER}

    updated = engine.update_settings({
        "timing_mode": "provider_order",
        "font_scale": 130,
        "keep_screen_on": True,
        "line_in_player": True,
        "global_offset_ms": 400,
        "multi_person": False,
        "show_translation": True,
        "show_transliteration": True,
        "provider_order": ["lrcred", "lrcred", "lrclib"],
    })
    assert updated["timing_mode"] == "provider_order"
    assert updated["font_scale"] == 130
    assert updated["keep_screen_on"] is True
    assert updated["line_in_player"] is True
    assert updated["global_offset_ms"] == 400
    assert updated["multi_person"] is False
    assert updated["show_translation"] is True
    assert updated["show_transliteration"] is True
    assert engine.update_settings({"global_offset_ms": -999999})["global_offset_ms"] == -30000
    assert engine.update_settings({"global_offset_ms": 999999})["global_offset_ms"] == 30000
    expected_order = ["lrcred", "lrclib", "lyricsplus", "zarz", "paxsenix", "qqmusic", "genius"]
    assert updated["provider_order"] == expected_order
    assert [p["id"] for p in engine.providers_status()] == expected_order
    assert engine.enabled_providers() == expected_order

    assert engine.update_settings({"font_scale": 70})["font_scale"] == 70
    assert engine.update_settings({"font_scale": 200})["font_scale"] == 200

    bad_updates = [
        {"timing_mode": "fastest"},
        {"font_scale": 69},
        {"font_scale": 201},
        {"font_scale": True},
        {"font_scale": 100.5},
        {"font_scale": "100"},
        {"keep_screen_on": "yes"},
        {"line_in_player": 1},
        {"multi_person": "yes"},
        {"show_translation": 1},
        {"show_transliteration": 0},
        {"global_offset_ms": True},
        {"global_offset_ms": "400"},
        {"global_offset_ms": 1.5},
        {"provider_order": "lrclib"},
        {"provider_order": ["unknown"]},
        {"provider_enabled": "all"},
        {"provider_enabled": {"lrclib": "yes"}},
        {"provider_enabled": {"unknown": True}},
        {"provider_enabled": {pid: False for pid in le.DEFAULT_PROVIDER_ORDER}},
    ]
    for payload in bad_updates:
        with pytest.raises(ValueError):
            engine.update_settings(payload)

    # Disabling some providers keeps the rest enabled.
    partial = engine.update_settings({"provider_enabled": {"lyricsplus": False, "lrcred": False}})
    assert partial["provider_enabled"] == {
        pid: pid not in ("lyricsplus", "lrcred") for pid in le.DEFAULT_PROVIDER_ORDER
    }
    assert engine.enabled_providers() == ["lrclib", "zarz", "paxsenix", "qqmusic", "genius"]


@pytest.mark.unit
def test_provider_enabled_never_all_false(engine):
    engine._pref_set("provider_enabled", {pid: False for pid in le.DEFAULT_PROVIDER_ORDER})
    enabled = engine.provider_enabled_map()
    assert any(enabled.values())
    assert enabled["lrclib"] is True  # first provider in order is forced on
    assert [pid for pid, flag in enabled.items() if flag] == ["lrclib"]


@pytest.mark.unit
def test_save_user_lyrics_synced_plain_and_validation(engine, monkeypatch):
    # Synced LRC save.
    saved = engine.save_user_lyrics(
        "User Synced Song", "User Artist",
        synced_lyrics="[00:01.00]Hello\n[00:02.50]World",
        duration=120.0,
    )
    assert saved["provider"] == "user"
    assert saved["format"] == "lrc"
    assert saved["hasWordSync"] is False
    assert len(saved["lines"]) == 2
    assert saved["syncedLyrics"].startswith("[00:01.00]Hello")
    assert saved["trackKey"] == "user synced song|user artist"

    # Cached lookup must not call providers.
    monkeypatch.setattr(engine, "_call_provider", lambda *a, **k: (_ for _ in ()).throw(AssertionError("should not call providers")))
    fetched = engine.get_lyrics("User Synced Song", "User Artist")
    assert fetched["provider"] == "user"
    assert fetched["cached"] is True

    # Plain-only save.
    plain = engine.save_user_lyrics("Plain User Song", "User Artist", plain_lyrics="Just plain words")
    assert plain["format"] == "plain"
    assert plain["syncedLyrics"] is None
    assert plain["plainLyrics"] == "Just plain words"
    assert plain["lines"] == []

    # Enhanced LRC save keeps word timings.
    enhanced = engine.save_user_lyrics(
        "Enhanced User Song", "User Artist",
        synced_lyrics="[00:01.00]<00:01.000>Hi <00:01.500>there",
    )
    assert enhanced["format"] == "elrc"
    assert enhanced["hasWordSync"] is True

    with pytest.raises(ValueError):
        engine.save_user_lyrics("", "Artist", plain_lyrics="x")
    with pytest.raises(ValueError):
        engine.save_user_lyrics("Nothing Song", "Artist")
    with pytest.raises(ValueError):
        engine.save_user_lyrics("Huge Song", "Artist", plain_lyrics="x" * (le.MAX_CACHE_TEXT_CHARS + 1))


@pytest.mark.unit
def test_search_uses_fts_and_like_fallback(engine):
    engine.save_user_lyrics(
        "Searchable Pytest Song", "Searchable Pytest Artist",
        plain_lyrics="wonderful zanzibar melody\nsecond line",
    )
    engine.save_user_lyrics(
        "Another Pytest Tune", "Different Pytest Band",
        plain_lyrics="unrelated content",
    )

    hits = engine.search("zanzibar")
    assert any(h["trackKey"] == "searchable pytest song|searchable pytest artist" for h in hits)
    hit = next(h for h in hits if h["trackKey"] == "searchable pytest song|searchable pytest artist")
    assert "zanzibar" in hit["snippet"]
    assert hit["provider"] == "user"

    # Short (< 3 chars) query must fall back to LIKE.
    short_hits = engine.search("za")
    assert any(h["trackKey"] == "searchable pytest song|searchable pytest artist" for h in short_hits)

    # Special characters must not break FTS quoting or LIKE escaping.
    assert isinstance(engine.search('wonderful "zanzibar'), list)
    assert engine.search("%") == []
    assert engine.search("") == []


@pytest.mark.unit
def test_stats_reports_counts(engine):
    engine.save_user_lyrics("Stats Song", "Stats Artist", synced_lyrics="[00:01.00]<00:01.000>A <00:01.200>B")
    engine.set_offset("stats song|stats artist", 500)
    stats = engine.stats()
    assert stats["cachedTracks"] == 1
    assert stats["wordSyncedTracks"] == 1
    assert stats["customOffsets"] == 1
    assert stats["dbPath"] == "lyrics_test.db"
    assert isinstance(stats["ftsEnabled"], bool)


@pytest.mark.unit
def test_prefetch_worker_queues_fetches_and_skips_cached(engine, monkeypatch):
    calls = []

    def fake_call(pid, title, artist, duration):
        calls.append((title, artist, duration))
        if pid == "lrclib":
            return _line_result("lrclib", duration=duration)
        return None

    monkeypatch.setattr(engine, "_call_provider", fake_call)

    result = engine.prefetch([
        {"title": "Prefetch Song", "artist": "Prefetch Artist", "duration": "180"},
        {"title": "", "artist": "Skipped"},
        {"title": "Prefetch Cached", "artist": "Artist"},
    ])
    assert "prefetch song|prefetch artist" in result["queued"]

    # Wait for the background worker to populate the cache.
    key = track_key("Prefetch Song", "Prefetch Artist")
    deadline = time.time() + 5.0
    row = None
    while time.time() < deadline:
        row = engine._cache_get_row(key)
        if row is not None:
            break
        time.sleep(0.05)
    assert row is not None
    assert any(c[0] == "Prefetch Song" and c[2] == 180.0 for c in calls)

    # Already cached entries are skipped.
    cached_prefetch = engine.prefetch([{"title": "Prefetch Song", "artist": "Prefetch Artist"}])
    assert key in cached_prefetch["cached"]
    assert cached_prefetch["queued"] == []

    # Entries already pending in the worker set are reported as duplicates.
    pending_key = track_key("Pending Dupe", "Artist")
    with engine._prefetch_lock:
        engine._prefetch_pending.add(pending_key)
    try:
        dupe = engine.prefetch([{"title": "Pending Dupe", "artist": "Artist"}])
        assert pending_key in dupe["duplicate"]
        assert dupe["queued"] == []
    finally:
        with engine._prefetch_lock:
            engine._prefetch_pending.discard(pending_key)


# ---------------------------------------------------------------------------
# Additional providers (Apple Music via Zarz/Paxsenix, QQ Music, Genius)
# ---------------------------------------------------------------------------

class _FakeResponse:
    def __init__(self, payload=None, *, status=200, text=""):
        self.status_code = status
        self._payload = payload
        self.text = text

    def json(self):
        if self._payload is None:
            raise ValueError("no JSON payload")
        return self._payload


class _FakeSession:
    def __init__(self, handler):
        self.handler = handler
        self.calls = []

    def get(self, url, params=None, headers=None, timeout=None):
        call = {"url": url, "params": dict(params or {}), "headers": dict(headers or {}), "timeout": timeout}
        self.calls.append(call)
        result = self.handler(url, call["params"], call["headers"])
        if isinstance(result, Exception):
            raise result
        return result


@pytest.fixture
def itunes_cache():
    le._ITUNES_CACHE.clear()
    yield
    le._ITUNES_CACHE.clear()


@pytest.mark.unit
def test_itunes_search_picks_first_valid_song_and_caches(itunes_cache, monkeypatch):
    payload = {"results": [
        {"wrapperType": "track", "kind": "song", "trackId": 111, "trackName": "Blinding Lights (Remix)",
         "artistName": "Artist & Guest", "collectionName": "Remix Single", "trackTimeMillis": 216123},
        {"wrapperType": "collection", "collectionId": 222, "collectionName": "Album"},
        {"wrapperType": "track", "kind": "song", "trackId": 333, "trackName": "Blinding Lights (Live)",
         "artistName": "Artist", "collectionName": "Live", "trackTimeMillis": 253365},
        {"wrapperType": "track", "kind": "song", "trackId": 444, "trackName": "Blinding Lights",
         "artistName": "Artist", "collectionName": "Main Album", "trackTimeMillis": 200046},
        {"wrapperType": "track", "kind": "song", "trackId": 555, "trackName": "Blinding Lights",
         "artistName": "Artist", "collectionName": "Deluxe", "trackTimeMillis": 200046},
    ]}
    session = _FakeSession(lambda url, params, headers: _FakeResponse(payload))
    monkeypatch.setattr(le, "_http", lambda: session)

    match = le._itunes_search_song("Blinding Lights", "Artist", 200.0)
    assert match == {
        "id": "444", "title": "Blinding Lights", "artist": "Artist",
        "album": "Main Album", "duration": 200.046,
    }
    assert session.calls[0]["url"] == "https://itunes.apple.com/search"
    assert session.calls[0]["params"] == {"term": "Blinding Lights Artist", "entity": "song", "limit": 8}

    # Cached for the next provider (duration rounds to the same second).
    again = le._itunes_search_song("Blinding Lights", "Artist", 200.4)
    assert again["id"] == "444"
    assert len(session.calls) == 1

    # A remix request explicitly asks for the remix title, so the first hit wins.
    remix = le._itunes_search_song("Blinding Lights (Remix)", "Artist", 216.0)
    assert remix["id"] == "111"
    assert len(session.calls) == 2

    # No acceptable candidate: misses are cached too and failures return None.
    nothing = _FakeSession(lambda url, params, headers: _FakeResponse({"results": [
        {"wrapperType": "track", "kind": "song", "trackId": 9, "trackName": "Other Song",
         "artistName": "Nobody", "trackTimeMillis": 180000},
    ]}))
    monkeypatch.setattr(le, "_http", lambda: nothing)
    assert le._itunes_search_song("Missing Song", "Ghost", 200.0) is None
    assert le._itunes_search_song("Missing Song", "Ghost", 200.0) is None
    assert len(nothing.calls) == 1


@pytest.mark.unit
def test_fetch_zarz_word_sync_and_ttml_fallback(itunes_cache, monkeypatch):
    def handler(url, params, headers):
        if url.startswith("https://itunes.apple.com/search"):
            return _FakeResponse({"results": [
                {"wrapperType": "track", "kind": "song", "trackId": 1499378607, "trackName": "Test Song",
                 "artistName": "Test Artist", "collectionName": "Test Album", "trackTimeMillis": 200500},
            ]})
        if url == "https://api.zarz.moe/apple-music/lyrics":
            return _FakeResponse({
                "trackInfo": {"id": "1499378607", "name": "Test Song", "artistName": "Test Artist",
                              "albumName": "Test Album", "durationInMillis": "200500"},
                "elrc": "[00:01.00]<00:01.000>Hello <00:01.300>world\n[00:03.00]Plain line",
                "lrc": "[00:01.00]Hello world\n[00:03.00]Plain line",
                "plain": "Hello world\nPlain line",
                "ttmlContent": "",
            })
        raise AssertionError(url)

    session = _FakeSession(handler)
    monkeypatch.setattr(le, "_http", lambda: session)
    result = le._fetch_zarz("Test Song", "Test Artist", 200.0)
    assert result["provider"] == "zarz"
    assert result["format"] == "elrc"
    assert result["hasWordSync"] is True
    assert [line["text"] for line in result["lines"]] == ["Hello world", "Plain line"]
    assert [word["time"] for word in result["lines"][0]["words"]] == [1.0, 1.3]
    assert result["duration"] == 200.5
    assert result["album"] == "Test Album"
    assert session.calls[1]["params"] == {"id": "1499378607", "format": "json", "v": 2, "variant": "auto"}

    # TTML is used when elrc is absent / "None".
    le._ITUNES_CACHE.clear()

    def ttml_handler(url, params, headers):
        if url.startswith("https://itunes.apple.com/search"):
            return _FakeResponse({"results": [
                {"wrapperType": "track", "kind": "song", "trackId": 1499378607, "trackName": "Test Song",
                 "artistName": "Test Artist", "trackTimeMillis": 200500},
            ]})
        return _FakeResponse({
            "trackInfo": {"name": "Test Song", "artistName": "Test Artist", "durationInMillis": "200500"},
            "elrc": "None", "lrc": None, "ttmlContent": TTML_SAMPLE, "plain": "Hello world",
        })

    monkeypatch.setattr(le, "_http", lambda: _FakeSession(ttml_handler))
    fallback = le._fetch_zarz("Test Song", "Test Artist", 200.0)
    assert fallback["hasWordSync"] is True
    assert [line["text"] for line in fallback["lines"]] == ["Hello world", "Plain TTML line"]


@pytest.mark.unit
def test_fetch_zarz_rejects_mismatched_track_info_and_failures(itunes_cache, monkeypatch):
    def handler(url, params, headers):
        if url.startswith("https://itunes.apple.com/search"):
            return _FakeResponse({"results": [
                {"wrapperType": "track", "kind": "song", "trackId": 42, "trackName": "Test Song",
                 "artistName": "Test Artist", "trackTimeMillis": 200000},
            ]})
        if url == "https://api.zarz.moe/apple-music/lyrics":
            return _FakeResponse({
                "trackInfo": {"name": "Different Song", "artistName": "Other Artist", "durationInMillis": 200000},
                "elrc": "[00:01.00]Wrong lyrics",
            })
        raise AssertionError(url)

    monkeypatch.setattr(le, "_http", lambda: _FakeSession(handler))
    assert le._fetch_zarz("Test Song", "Test Artist", 200.0) is None

    # Provider HTTP errors return None instead of raising.
    le._ITUNES_CACHE.clear()

    def failing(url, params, headers):
        if url.startswith("https://itunes.apple.com/search"):
            return _FakeResponse({"results": [
                {"wrapperType": "track", "kind": "song", "trackId": 42, "trackName": "Test Song",
                 "artistName": "Test Artist", "trackTimeMillis": 200000},
            ]})
        return _FakeResponse(status=503)

    monkeypatch.setattr(le, "_http", lambda: _FakeSession(failing))
    assert le._fetch_zarz("Test Song", "Test Artist", 200.0) is None


@pytest.mark.unit
def test_fetch_paxsenix_handles_none_elrc_and_fallbacks(itunes_cache, monkeypatch):
    itunes_hit = {"results": [
        {"wrapperType": "track", "kind": "song", "trackId": 777, "trackName": "Test Song",
         "artistName": "Test Artist", "collectionName": "Test Album", "trackTimeMillis": 200046},
    ]}

    def make_handler(payload):
        def handler(url, params, headers):
            if url.startswith("https://itunes.apple.com/search"):
                return _FakeResponse(itunes_hit)
            if url == "https://lyrics.paxsenix.org/apple-music/lyrics":
                assert params == {"id": "777"}
                return _FakeResponse(payload)
            raise AssertionError(url)
        return _FakeSession(handler)

    # elrc/elrcMultiPerson can be the literal string "None"; TTML is the next source.
    monkeypatch.setattr(le, "_http", lambda: make_handler({
        "elrc": "None", "elrcMultiPerson": "None",
        "lrc": "[00:01.00]Hello world\n[00:03.00]Second line",
        "ttmlContent": TTML_SAMPLE, "plain": "Hello world",
        "metadata": {"duration": "200046"},
    }))
    result = le._fetch_paxsenix("Test Song", "Test Artist", 200.0)
    assert result["provider"] == "paxsenix"
    assert result["format"] == "elrc"
    assert [line["text"] for line in result["lines"]] == ["Hello world", "Plain TTML line"]
    assert result["duration"] == 200.046
    assert result["title"] == "Test Song"
    assert result["album"] == "Test Album"

    # No usable TTML -> plain LRC (metadata [by:] line skipped by parse_lrc).
    monkeypatch.setattr(le, "_http", lambda: make_handler({
        "elrc": "None", "lrc": "[by:Generated]\n[00:01.00]Hello world\n[00:03.00]Second line",
        "ttmlContent": "", "plain": "", "metadata": {"duration": "200046"},
    }))
    lrc_only = le._fetch_paxsenix("Test Song", "Test Artist", 200.0)
    assert lrc_only["format"] == "lrc"
    assert lrc_only["hasWordSync"] is False
    assert [line["text"] for line in lrc_only["lines"]] == ["Hello world", "Second line"]

    # Plain-only payload is still usable as a last resort.
    monkeypatch.setattr(le, "_http", lambda: make_handler({
        "elrc": "None", "lrc": "None", "ttmlContent": "", "plain": "Just plain words",
        "metadata": {"duration": "200046"},
    }))
    plain_only = le._fetch_paxsenix("Test Song", "Test Artist", 200.0)
    assert plain_only["format"] == "plain"
    assert plain_only["lines"] == []
    assert plain_only["plainLyrics"] == "Just plain words"

    # Nothing usable -> None.
    monkeypatch.setattr(le, "_http", lambda: make_handler({"elrc": "None", "plain": "", "metadata": {}}))
    assert le._fetch_paxsenix("Test Song", "Test Artist", 200.0) is None


def _structured_apple_payload():
    return {
        "metadata": {
            "language": "es",
            "agents": [
                {"id": "v1", "type": "person"},
                {"id": "v2", "type": "person"},
                {"id": "v1000", "type": "group"},
                {"id": "v2000", "type": "other"},
            ],
            "translations": [{
                "lang": "en-US",
                "lines": [
                    {"key": "L1", "text": "Oh"},
                    {"key": "L2", "text": "Hello world"},
                    {"key": "L4", "text": "Other line"},
                ],
            }],
            "transliterations": [{
                "lang": "ko-Latn",
                "lines": [{"key": "L2", "text": "Holla mundo"}],
            }],
        },
        "lyrics": [
            {"key": "L1", "agent": "v1", "structure": "Intro", "background": False,
             "timestamp": 3432, "endtime": 6045,
             "text": [
                 {"text": "Ooh,", "timestamp": 3432, "endtime": 4763, "part": False},
                 {"text": "ooh", "timestamp": 4769, "endtime": 6045, "part": False},
             ]},
            {"key": "L2", "agent": "v2", "structure": "Verse", "background": False,
             "timestamp": 9147, "endtime": 15034,
             "text": [
                 {"text": "Hola", "timestamp": 9147, "endtime": 9600, "part": False},
                 {"text": "mundo", "timestamp": 9700, "endtime": 10300, "part": False},
             ]},
            {"key": "L3", "agent": "v1000", "structure": "Chorus", "background": False,
             "timestamp": 12000, "endtime": 12500,
             "text": [{"text": "Group line", "timestamp": 12000, "endtime": 12500, "part": False}]},
            {"key": "L4", "agent": "v2000", "structure": "Outro", "background": True,
             "timestamp": 15000, "endtime": 15500,
             "textparts": [{"text": "Other line", "timestamp": 15000, "endtime": 15500, "part": False}]},
        ],
    }


@pytest.mark.unit
def test_fetch_zarz_structured_lines_agents_translations_and_timing(itunes_cache, monkeypatch):
    def handler(url, params, headers):
        if url.startswith("https://itunes.apple.com/search"):
            return _FakeResponse({"results": [
                {"wrapperType": "track", "kind": "song", "trackId": 1499378607, "trackName": "Test Song",
                 "artistName": "Test Artist", "collectionName": "Test Album", "trackTimeMillis": 200500},
            ]})
        if url == "https://api.zarz.moe/apple-music/lyrics":
            payload = {
                "trackInfo": {"name": "Test Song", "artistName": "Test Artist",
                              "albumName": "Test Album", "durationInMillis": "200500"},
                # Structured lines must win over these fallbacks.
                "elrc": "[00:99.00]Wrong fallback",
                "lrc": "[00:99.00]Wrong fallback",
                "plain": "Wrong fallback",
            }
            payload.update(_structured_apple_payload())
            return _FakeResponse(payload)
        raise AssertionError(url)

    monkeypatch.setattr(le, "_http", lambda: _FakeSession(handler))
    result = le._fetch_zarz("Test Song", "Test Artist", 200.5)
    assert result["provider"] == "zarz"
    assert result["format"] == "elrc"
    assert result["hasWordSync"] is True
    lines = result["lines"]
    assert [line["text"] for line in lines] == ["Ooh, ooh", "Hola mundo", "Group line", "Other line"]

    first = lines[0]
    # Structured timestamps are milliseconds: 3432 -> 3.432s (not 3432s).
    assert first["time"] == 3.432
    assert [w["time"] for w in first["words"]] == [3.432, 4.769]
    assert first["key"] == "L1"
    assert first["agent"] == "v1"
    assert first["agentLabel"] == "Vocal 1"
    assert first["agentType"] == "person"
    assert first["structure"] == "Intro"
    assert first["translation"] == "Oh"
    assert first["translationLang"] == "en-US"
    assert first["language"] == "es"

    second = lines[1]
    assert second["agentLabel"] == "Vocal 2"
    assert second["translation"] == "Hello world"
    assert second["transliteration"] == "Holla mundo"
    assert second["transliterationLang"] == "ko-Latn"

    third = lines[2]
    assert third["agentLabel"] == "Group"
    assert third["agentType"] == "group"
    assert third["words"] == []
    assert "translation" not in third

    fourth = lines[3]
    assert fourth["agentLabel"] == "Other"
    assert fourth["background"] is True
    assert fourth["translation"] == "Other line"

    assert result["language"] == "es"
    assert result["translationLang"] == "en-US"
    assert result["transliterationLang"] == "ko-Latn"
    assert result["hasMultiPerson"] is True
    assert result["hasTranslation"] is True
    assert result["hasTransliteration"] is True
    assert result["agents"] == [
        {"id": "v1", "label": "Vocal 1", "type": "person"},
        {"id": "v2", "label": "Vocal 2", "type": "person"},
        {"id": "v1000", "label": "Group", "type": "group"},
        {"id": "v2000", "label": "Other", "type": "other"},
    ]


@pytest.mark.unit
def test_apple_structured_content_fallback_and_single_agent_labels(engine, monkeypatch):
    # Paxsenix sends the structured array as ``content``; a single person is Vocal 1.
    single = {
        "metadata": {"language": "en", "agents": [{"id": "v1", "type": "person"}]},
        "content": [
            {"key": "L1", "agent": "v1", "structure": "Intro", "timestamp": 200,
             "text": [{"text": "Single", "timestamp": 200}, {"text": "voice", "timestamp": 500}]},
            {"key": "L2", "agent": "v1", "structure": "Verse", "timestamp": 2000,
             "text": [{"text": "Second line", "timestamp": 2000}]},
        ],
    }
    lines = le._apple_structured_lines(single)
    assert [l["text"] for l in lines] == ["Single voice", "Second line"]
    assert lines[0]["agentLabel"] == "Vocal 1"
    assert le._derive_language_meta(lines)["hasMultiPerson"] is False
    assert le._derive_language_meta(lines)["language"] == "en"

    # Multiple groups / others are numbered; single ones are not.
    labels = le._build_agent_labels(
        [{"id": "a", "type": "group"}, {"id": "b", "type": "group"},
         {"id": "c", "type": "other"}, {"id": "d", "type": "other"}],
        [],
    )
    assert labels["a"]["label"] == "Group 1" and labels["b"]["label"] == "Group 2"
    assert labels["c"]["label"] == "Other 1" and labels["d"]["label"] == "Other 2"
    solo = le._build_agent_labels([{"id": "g", "type": "group"}, {"id": "o", "type": "other"}], [])
    assert solo["g"]["label"] == "Group" and solo["o"]["label"] == "Other"

    # Cache roundtrip keeps the optional line fields and derives the same metadata.
    apple_result = le._provider_result(
        "paxsenix", "lrc", lines,
        title="Structured Song", artist="Structured Artist", duration=200.0,
    )
    assert apple_result["agents"] == [{"id": "v1", "label": "Vocal 1", "type": "person"}]
    assert apple_result["hasMultiPerson"] is False
    assert apple_result["lines"][0]["agentLabel"] == "Vocal 1"
    assert apple_result["lines"][0]["language"] == "en"

    monkeypatch.setattr(engine, "_call_provider", lambda pid, *a, **k: apple_result if pid == "paxsenix" else None)
    fetched = engine.get_lyrics("Structured Song", "Structured Artist", 200.0)
    assert fetched["provider"] == "paxsenix"
    assert fetched["language"] == "en"
    assert fetched["hasMultiPerson"] is False
    assert fetched["lines"][0]["agent"] == "v1"
    assert fetched["lines"][0]["agentLabel"] == "Vocal 1"
    assert fetched["lines"][0]["key"] == "L1"
    assert fetched["lines"][0]["structure"] == "Intro"

    monkeypatch.setattr(engine, "_call_provider", lambda *a, **k: (_ for _ in ()).throw(AssertionError("cached")))
    cached = engine.get_lyrics("Structured Song", "Structured Artist", 200.0)
    assert cached["cached"] is True
    assert cached["language"] == "en"
    assert cached["agents"] == [{"id": "v1", "label": "Vocal 1", "type": "person"}]
    assert cached["lines"][0]["agentLabel"] == "Vocal 1"
    assert "translation" not in cached["lines"][0]

    # Empty payloads carry the same default metadata keys.
    monkeypatch.setattr(engine, "_call_provider", lambda *a, **k: None)
    empty = engine.get_lyrics("No Lyrics Here", "Nobody", 200.0)
    assert empty["hasMultiPerson"] is False
    assert empty["agents"] == []
    assert empty["language"] == ""
    assert empty["translationLang"] == ""


@pytest.mark.unit
def test_fetch_qqmusic_search_lyric_fetch_and_entity_unescape(monkeypatch):
    seen = []

    def handler(url, params, headers):
        seen.append((url, params, headers))
        if url == "https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg":
            assert headers.get("Referer") == "https://y.qq.com/"
            assert params["key"] == "Test Song Test Artist"
            return _FakeResponse({"data": {"song": {"itemlist": [
                {"mid": "remix-mid", "name": "Test Song (Remix)", "singer": "Test Artist"},
                {"mid": "other-mid", "name": "Different Song", "singer": "Test Artist"},
                {"mid": "good-mid", "name": "Test Song", "singer": "Test Artist"},
            ]}}})
        if url == "https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg":
            assert headers.get("Referer") == "https://y.qq.com/portal/player.html"
            if params.get("songmid") == "good-mid":
                return _FakeResponse({
                    "retcode": 0,
                    "lyric": "[ti:Test Song]\n[ar:Test Artist]\n[offset:0]\n"
                             "[00:01.00]Hello &amp; welcome\n[00:03.50]Second &apos;line&apos;",
                })
            return _FakeResponse({"retcode": 0, "lyric": ""})
        raise AssertionError(url)

    monkeypatch.setattr(le, "_http", lambda: _FakeSession(handler))
    result = le._fetch_qqmusic("Test Song", "Test Artist", 200.0)
    assert result["provider"] == "qqmusic"
    assert result["format"] == "lrc"
    assert result["hasWordSync"] is False
    assert [line["text"] for line in result["lines"]] == ["Hello & welcome", "Second 'line'"]
    assert result["title"] == "Test Song"
    assert result["artist"] == "Test Artist"
    lyric_calls = [c for c in seen if "fcg_query_lyric_new" in c[0]]
    assert [c[1]["songmid"] for c in lyric_calls] == ["good-mid"]
    assert lyric_calls[0][1]["nobase64"] == 1 and lyric_calls[0][1]["format"] == "json"

    # QQ error retcode / missing candidates.
    monkeypatch.setattr(le, "_http", lambda: _FakeSession(lambda url, params, headers: _FakeResponse(
        {"data": {"song": {"itemlist": [{"mid": "bad-mid", "name": "Test Song", "singer": "Test Artist"}]}}}
        if "smartbox" in url else {"retcode": -1, "lyric": ""}
    )))
    assert le._fetch_qqmusic("Test Song", "Test Artist", 200.0) is None
    monkeypatch.setattr(
        le, "_http",
        lambda: _FakeSession(lambda url, params, headers: _FakeResponse({"data": {"song": {"itemlist": []}}})),
    )
    assert le._fetch_qqmusic("Test Song", "Test Artist", 200.0) is None


@pytest.mark.unit
def test_fetch_genius_extracts_plain_lyrics_without_chrome(monkeypatch):
    search_payload = {"response": {"sections": [
        {"type": "song", "hits": [
            {"type": "song", "result": {"_type": "song", "title": "Test Song", "artist_names": "Test Artist",
                                         "url": "https://genius.com/test-artist-test-song-lyrics"}},
            {"type": "song", "result": {"_type": "song", "title": "Test Song", "artist_names": "Test Artist",
                                         "url": "https://genius.com/test-artist-test-song-lyrics"}},
            {"type": "song", "result": {"_type": "song", "title": "Test Song (Remix)", "artist_names": "Test Artist",
                                         "url": "https://genius.com/test-artist-test-song-remix-lyrics"}},
            {"type": "song", "result": {"_type": "song", "title": "Test Song", "artist_names": "Test Artist",
                                         "url": "https://evil.example/lyrics"}},
        ]},
        {"type": "lyric", "hits": [
            {"type": "lyric", "result": {"_type": "lyric", "title": "Test Song",
                                          "url": "https://genius.com/annotations/1"}},
        ]},
    ]}}
    page_html = (
        '<html><body><div id="lyrics-root">'
        '<div data-lyrics-container="true" class="Lyrics__Container">'
        '<div data-exclude-from-selection="true"><span>Contributors</span><button>Embed</button></div>'
        '[Verse 1]<br/>Hello &amp; welcome<br/>'
        '<a href="/x"><span>Second line<br/>Third line</span></a><br/><br/>'
        "[Chorus]<br/>Sing it&#x27;s loud</div>"
        '<div data-lyrics-container="true"></div>'
        '<div data-lyrics-container="true">Last line &nbsp;here</div>'
        '</div><div data-exclude-from-selection="true">Outside chrome</div></body></html>'
    )
    seen = []

    def handler(url, params, headers):
        seen.append(url)
        if url == "https://genius.com/api/search/multi":
            assert params == {"q": "Test Song Test Artist"}
            return _FakeResponse(search_payload)
        if url == "https://genius.com/test-artist-test-song-lyrics":
            return _FakeResponse(text=page_html)
        raise AssertionError(url)

    monkeypatch.setattr(le, "_http", lambda: _FakeSession(handler))
    result = le._fetch_genius("Test Song", "Test Artist", 200.0)
    assert result["provider"] == "genius"
    assert result["format"] == "plain"
    assert result["hasWordSync"] is False
    assert result["syncedLyrics"] is None
    assert result["lines"] == []
    assert result["plainLyrics"] == (
        "[Verse 1]\nHello & welcome\nSecond line\nThird line\n\n"
        "[Chorus]\nSing it's loud\n\nLast line  here"
    )
    assert "Contributors" not in result["plainLyrics"] and "Embed" not in result["plainLyrics"]
    assert seen == ["https://genius.com/api/search/multi", "https://genius.com/test-artist-test-song-lyrics"]

    # No matching song, or a page without lyric containers -> None.
    monkeypatch.setattr(
        le, "_http",
        lambda: _FakeSession(lambda url, params, headers: _FakeResponse({"response": {"sections": []}})),
    )
    assert le._fetch_genius("Test Song", "Test Artist", 200.0) is None

    def empty_page_handler(url, params, headers):
        if "api/search" in url:
            return _FakeResponse({"response": {"sections": [{"type": "song", "hits": [
                {"type": "song", "result": {"_type": "song", "title": "Test Song", "artist_names": "Test Artist",
                                             "url": "https://genius.com/test-artist-test-song-lyrics"}},
            ]}]}})
        return _FakeResponse(text="<html><body>No lyrics markup here</body></html>")

    monkeypatch.setattr(le, "_http", lambda: _FakeSession(empty_page_handler))
    assert le._fetch_genius("Test Song", "Test Artist", 200.0) is None


@pytest.mark.unit
def test_provider_registry_lists_extra_sources_in_order(engine):
    assert list(le.PROVIDERS) == le.DEFAULT_PROVIDER_ORDER
    statuses = engine.providers_status()
    assert [p["id"] for p in statuses] == le.DEFAULT_PROVIDER_ORDER
    by_id = {p["id"]: p for p in statuses}
    assert {pid: (by_id[pid]["label"], by_id[pid]["kind"]) for pid in ("zarz", "paxsenix", "qqmusic", "genius")} == {
        "zarz": ("Apple Music (Zarz)", "word-sync"),
        "paxsenix": ("Apple Music (Paxsenix)", "word-sync"),
        "qqmusic": ("QQ Music", "line-sync"),
        "genius": ("Genius", "plain"),
    }
    assert [p["priority"] for p in statuses] == [1, 2, 3, 4, 5, 6, 7]
    assert all(p["enabled"] for p in statuses)


@pytest.mark.unit
def test_best_timing_uses_extra_providers(engine, monkeypatch):
    def fake_call(pid, title, artist, duration):
        if pid == "lrclib":
            return _line_result("lrclib", duration=200.0)
        if pid == "zarz":
            return _word_result("zarz", duration=200.2)
        return None

    monkeypatch.setattr(engine, "_call_provider", fake_call)
    result = engine.get_lyrics("Apple Music Song", "Artist", 200.0)
    assert result["provider"] == "zarz"
    assert result["hasWordSync"] is True
    assert result["providersTried"] == ["lrclib", "lyricsplus", "lrcred", "zarz"]
    assert engine.get_lyrics("Apple Music Song", "Artist", 200.0)["cached"] is True


@pytest.mark.unit
def test_best_timing_accepts_plain_only_genius_result(engine, monkeypatch):
    def fake_call(pid, title, artist, duration):
        if pid == "genius":
            return {
                "provider": "genius", "format": "plain", "hasWordSync": False,
                "lines": [], "syncedLyrics": None, "plainLyrics": "Plain words only",
                "duration": duration,
            }
        return None

    monkeypatch.setattr(engine, "_call_provider", fake_call)
    result = engine.get_lyrics("Genius Only Song", "Artist", 200.0)
    assert result["provider"] == "genius"
    assert result["format"] == "plain"
    assert result["plainLyrics"] == "Plain words only"
    assert result["providersTried"] == le.DEFAULT_PROVIDER_ORDER


# ---------------------------------------------------------------------------
# HTTP API (in-process test server on 127.0.0.1:8000)
# ---------------------------------------------------------------------------

def _json_request(client, method, path, body=None, headers=None):
    hdrs = dict(headers or {})
    if body is not None and "Content-Type" not in hdrs:
        hdrs["Content-Type"] = "application/json"
    client.request(method, path, body=body, headers=hdrs)
    resp = client.getresponse()
    raw = resp.read()
    data = json.loads(raw.decode("utf-8")) if raw else None
    return resp.status, resp.headers, data


def _cleanup_engine_track(key: str):
    import server

    eng = server.lyrics_engine
    try:
        with eng._lock:
            for table in ("lyrics_cache", "lyrics_offsets", "lyrics_history"):
                eng._conn.execute(f"DELETE FROM {table} WHERE track_key = ?", (key,))
            if eng._fts_enabled:
                eng._conn.execute("DELETE FROM lyrics_fts WHERE track_key = ?", (key,))
            eng._conn.commit()
    except Exception:
        pass


@pytest.fixture
def restore_lyrics_settings():
    import server

    before = server.lyrics_engine.get_settings()
    yield
    try:
        server.lyrics_engine.update_settings({
            "timing_mode": before["timing_mode"],
            "font_scale": before["font_scale"],
            "keep_screen_on": before["keep_screen_on"],
            "line_in_player": before["line_in_player"],
            "global_offset_ms": before["global_offset_ms"],
            "multi_person": before["multi_person"],
            "show_translation": before["show_translation"],
            "show_transliteration": before["show_transliteration"],
            "provider_order": before["provider_order"],
            "provider_enabled": before["provider_enabled"],
        })
    except Exception:
        pass


@pytest.mark.integration
def test_lyrics_offset_endpoint_and_cached_refresh(client):
    import server

    title = "Pytest Cached Song"
    artist = "Pytest Cached Artist"
    key = "pytest cached song|pytest cached artist"
    cache_key = (title.lower(), artist.lower())
    server.LYRICS_CACHE.set(cache_key, {
        "syncedLyrics": "[00:01.00]Cached line",
        "plainLyrics": "Cached line",
        "provider": "pytest",
        "hasWordSync": False,
        "lines": [{"time": 1.0, "text": "Cached line", "words": []}],
        "offsetMs": 0,
    })
    try:
        status, _, data = _json_request(
            client, "POST", "/api/lyrics/offset",
            body=json.dumps({"title": title, "artist": artist, "offsetMs": 750}),
        )
        assert status == 200
        assert data["trackKey"] == key
        assert data["offsetMs"] == 750

        # Cached /api/lyrics must return the refreshed offset and cached marker.
        status, _, data = _json_request(
            client, "GET",
            f"/api/lyrics?title={title.replace(' ', '%20')}&artist={artist.replace(' ', '%20')}",
        )
        assert status == 200
        assert data["offsetMs"] == 750
        assert data["cached"] is True

        # Updating by explicit trackKey clamps to the allowed range.
        status, _, data = _json_request(
            client, "POST", "/api/lyrics/offset",
            body=json.dumps({"trackKey": key, "offsetMs": 999999}),
        )
        assert status == 200
        assert data["offsetMs"] == 30000

        # Validation errors.
        for bad_body in (
            {"title": title, "artist": artist, "offsetMs": True},
            {"title": title, "artist": artist, "offsetMs": "abc"},
            {"title": title, "artist": artist, "offsetMs": 1.5},
            {"offsetMs": 100},
        ):
            status, _, data = _json_request(client, "POST", "/api/lyrics/offset", body=json.dumps(bad_body))
            assert status == 400, bad_body
            assert "error" in data
    finally:
        server.LYRICS_CACHE.pop(cache_key)
        _cleanup_engine_track(key)


@pytest.mark.integration
def test_lyrics_settings_endpoint_roundtrip_and_validation(client, restore_lyrics_settings):
    status, _, data = _json_request(client, "GET", "/api/lyrics/settings")
    assert status == 200
    assert "settings" in data and "providers" in data and "stats" in data
    assert data["settings"]["timing_mode"] in ("best_timing", "provider_order")
    assert any(p["id"] == "lrclib" for p in data["providers"])
    assert isinstance(data["stats"]["cachedTracks"], int)

    status, _, data = _json_request(
        client, "POST", "/api/lyrics/settings",
        body=json.dumps({"font_scale": 125, "timing_mode": "provider_order", "line_in_player": True, "global_offset_ms": 250}),
    )
    assert status == 200
    assert data["settings"]["font_scale"] == 125
    assert data["settings"]["timing_mode"] == "provider_order"
    assert data["settings"]["line_in_player"] is True
    assert data["settings"]["global_offset_ms"] == 250

    for bad_body in (
        {"font_scale": 10},
        {"timing_mode": "nope"},
        {"global_offset_ms": "soon"},
        {"provider_enabled": {pid: False for pid in le.DEFAULT_PROVIDER_ORDER}},
        {"provider_order": ["missing"]},
    ):
        status, _, data = _json_request(client, "POST", "/api/lyrics/settings", body=json.dumps(bad_body))
        assert status == 400, bad_body
        assert "error" in data


@pytest.mark.integration
def test_lyrics_save_search_and_fetch_roundtrip(client):
    import server

    title = "Pytest Saved Song"
    artist = "Pytest Saved Artist"
    key = "pytest saved song|pytest saved artist"
    cache_key = (title.lower(), artist.lower())
    try:
        status, _, data = _json_request(
            client, "POST", "/api/lyrics/save",
            body=json.dumps({
                "title": title,
                "artist": artist,
                "syncedLyrics": "[00:01.00]Unique marigold verse\n[00:03.00]Second saved line",
                "duration": 120,
            }),
        )
        assert status == 200
        assert data["provider"] == "user"
        assert data["format"] == "lrc"
        assert len(data["lines"]) == 2
        assert data["trackKey"] == key

        # Engine-backed /api/lyrics returns the saved lyrics.
        server.LYRICS_CACHE.pop(cache_key)
        status, _, data = _json_request(
            client, "GET",
            f"/api/lyrics?title={title.replace(' ', '%20')}&artist={artist.replace(' ', '%20')}&duration=120",
        )
        assert status == 200
        assert data["syncedLyrics"] and "marigold" in data["syncedLyrics"]
        assert len(data["lines"]) == 2
        server.LYRICS_CACHE.pop(cache_key)

        # Local lyrics search finds the saved track by lyric text.
        status, _, data = _json_request(client, "GET", "/api/lyrics/search?q=marigold&limit=10")
        assert status == 200
        assert data["query"] == "marigold"
        assert any(r["trackKey"] == key for r in data["results"])

        # Empty query rejected.
        status, _, data = _json_request(client, "GET", "/api/lyrics/search?q=")
        assert status == 400
        assert "error" in data

        # Invalid save payloads.
        for bad_body in (
            {"artist": artist, "plainLyrics": "x"},
            {"title": title, "artist": artist, "syncedLyrics": 123},
            {"title": title, "artist": artist, "plainLyrics": "x", "duration": 99999},
            {"title": title, "artist": artist},
        ):
            status, _, data = _json_request(client, "POST", "/api/lyrics/save", body=json.dumps(bad_body))
            assert status == 400, bad_body
            assert "error" in data

        status, _, data = _json_request(
            client, "POST", "/api/lyrics/save",
            body=json.dumps({"title": "x" * 201, "artist": "Artist", "plainLyrics": "x"}),
        )
        assert status == 400
    finally:
        server.LYRICS_CACHE.pop(cache_key)
        _cleanup_engine_track(key)


@pytest.mark.unit
def test_cached_lyrics_statuses_batch_and_variants(engine, monkeypatch):
    def fake_call(pid, title, artist, duration):
        if pid == "lrclib":
            return _word_result("lrclib", duration=200.0)
        return None

    monkeypatch.setattr(engine, "_call_provider", fake_call)
    engine.get_lyrics("Status Word Song", "Status Artist", 200.0)
    engine.save_user_lyrics("Status Synced Song", "Status Artist", synced_lyrics="[00:01.00]Hello there")
    engine.save_user_lyrics("Status Plain Song", "Status Artist", plain_lyrics="Just plain words")

    # Status lookups must never call providers.
    monkeypatch.setattr(engine, "_call_provider", lambda *a, **k: (_ for _ in ()).throw(AssertionError("provider called")))

    tracks = [
        {"title": "Status Word Song", "artist": "Status Artist"},
        {"title": "Status Synced Song", "artist": "Status Artist"},
        {"title": "Status Plain Song", "artist": "Status Artist"},
        {"title": "Not Cached Song", "artist": "Status Artist"},
        {"title": "Status Artist - Status Word Song (Official Audio)", "artist": "Status Artist"},
        {"title": "Status Word Song", "artist": ""},
        {"title": "", "artist": "Nobody"},
        "not-a-dict",
    ]
    statuses = engine.cached_lyrics_statuses(tracks)
    assert len(statuses) == len(tracks)

    assert statuses[0] == {"cached": True, "hasSyncedLyrics": True, "hasWordSync": True, "status": "word"}
    assert statuses[1] == {"cached": True, "hasSyncedLyrics": True, "hasWordSync": False, "status": "synced"}
    assert statuses[2] == {"cached": True, "hasSyncedLyrics": False, "hasWordSync": False, "status": "plain"}
    assert statuses[3] == {"cached": False, "hasSyncedLyrics": False, "hasWordSync": False, "status": None}
    # "Artist - Song" split variant resolves to the cached word-synced row.
    assert statuses[4]["status"] == "word"
    # Empty artist falls back to the title-only key variant.
    assert statuses[5]["status"] == "word"
    assert statuses[6]["cached"] is False
    assert statuses[7]["status"] is None
    assert engine.cached_lyrics_statuses([]) == []


@pytest.mark.unit
def test_attach_lyrics_flags_copies_results_without_mutating(monkeypatch):
    import server

    calls = []

    def fake_statuses(batch):
        calls.append(list(batch))
        return [
            {"cached": True, "hasSyncedLyrics": True, "hasWordSync": True, "status": "word"},
            {"cached": True, "hasSyncedLyrics": True, "hasWordSync": True, "status": "word"},
            {"cached": True, "hasSyncedLyrics": False, "hasWordSync": False, "status": "plain"},
        ][: len(batch)]

    monkeypatch.setattr(server.lyrics_engine, "cached_lyrics_statuses", fake_statuses)

    structured = {
        "top_result": {"id": "a", "title": "Top"},
        "tracks": [{"id": "a", "title": "Top"}, {"id": "b", "title": "Second"}],
        "artists": [],
        "albums": [],
        "query": "q",
    }
    out = server._attach_lyrics_flags(structured)
    assert out is not structured
    assert structured["top_result"] == {"id": "a", "title": "Top"}
    assert structured["tracks"][0] == {"id": "a", "title": "Top"}
    assert out["top_result"]["hasSyncedLyrics"] is True
    assert out["top_result"]["lyricsStatus"] == "word"
    assert out["tracks"][0]["lyricsStatus"] == "word"
    assert out["tracks"][1]["lyricsStatus"] == "plain"
    assert len(calls[0]) == 3

    unstructured = [{"id": "a", "title": "Top"}, {"id": "c", "title": "Third"}]
    out_list = server._attach_lyrics_flags(unstructured)
    assert out_list[0]["lyricsStatus"] == "word"
    assert out_list[1]["lyricsStatus"] == "word"
    assert out_list[1]["hasSyncedLyrics"] is True
    assert "hasSyncedLyrics" not in unstructured[0]
    assert server._attach_lyrics_flags("nope") == "nope"


@pytest.mark.integration
def test_lyrics_prefetch_endpoint_populates_cache(client, monkeypatch):
    import server

    title = "Pytest Prefetch Song"
    artist = "Pytest Prefetch Artist"
    key = "pytest prefetch song|pytest prefetch artist"

    def fake_call(pid, t, a, duration):
        if pid == "lrclib":
            return _line_result("lrclib", duration=duration or 150.0, text="Prefetched lyric line")
        return None

    monkeypatch.setattr(server.lyrics_engine, "_call_provider", fake_call)
    try:
        status, _, data = _json_request(
            client, "GET",
            f"/api/lyrics/prefetch?title={title.replace(' ', '%20')}&artist={artist.replace(' ', '%20')}&duration=150",
        )
        assert status == 200
        assert key in data["prefetch"]["queued"]

        deadline = time.time() + 5.0
        cached = None
        while time.time() < deadline:
            cached = server.lyrics_engine.get_cached(title, artist)
            if cached is not None:
                break
            time.sleep(0.05)
        assert cached is not None
        assert cached["syncedLyrics"] == "[00:01.00]Prefetched lyric line"

        # Missing title rejected.
        status, _, data = _json_request(client, "GET", "/api/lyrics/prefetch?title=")
        assert status == 400
        assert "error" in data
    finally:
        # Give the worker a moment to release the pending key before cleanup.
        time.sleep(0.1)
        _cleanup_engine_track(key)
