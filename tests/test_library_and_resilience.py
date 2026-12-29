import pytest
import json
from library_store import library_store
from importer import detect_playlist_source
import server

def test_library_playlists_and_favorites():
    user_id = "test_audiophile"
    # 1. Create playlist
    pl = library_store.save_user_playlist(user_id, {
        "name": "Late Night Coding",
        "description": "Deep focus synthwave",
        "tracks": [
            {"id": "synth_01", "title": "Midnight City", "artist": "M83", "duration": 240}
        ]
    })
    assert pl["name"] == "Late Night Coding"
    assert pl["track_count"] == 1

    # 2. Retrieve playlists
    playlists = library_store.get_user_playlists(user_id)
    assert len(playlists) >= 1
    assert any(p["name"] == "Late Night Coding" for p in playlists)

    # 3. Toggle favorite
    fav_res = library_store.toggle_user_favorite(user_id, {
        "id": "fav_01",
        "title": "Starboy",
        "artist": "The Weeknd",
        "duration": 230
    })
    assert fav_res["is_favorite"] is True

    favs = library_store.get_user_favorites(user_id)
    assert any(f["id"] == "fav_01" for f in favs)

    # 4. Untoggle favorite
    unfav_res = library_store.toggle_user_favorite(user_id, {"id": "fav_01"})
    assert unfav_res["is_favorite"] is False

def test_listening_history_and_smart_playlists():
    user_id = "test_listener"
    track = {"id": "track_on_repeat", "title": "Blinding Lights", "artist": "The Weeknd", "duration": 200}
    # Record play twice so it qualifies for "On Repeat"
    library_store.record_user_play(user_id, track)
    library_store.record_user_play(user_id, track)

    smart = library_store.get_smart_playlists(user_id)
    assert len(smart["recently_played"]) >= 1
    assert len(smart["on_repeat"]) >= 1
    assert smart["on_repeat"][0]["id"] == "track_on_repeat"
    assert smart["on_repeat"][0]["play_count"] >= 2

def test_playlist_importer_detection():
    assert detect_playlist_source("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M") == "spotify"
    assert detect_playlist_source("https://www.youtube.com/playlist?list=PL4fGSI1pDJn6jXS_PEoN7G9s2_01F9j8S") == "youtube"
    assert detect_playlist_source("https://music.apple.com/us/playlist/today-hits/pl.f4d1060b52a24e") == "apple_music"

def test_cookie_health_probe():
    probe = server.get_cookie_health_status()
    assert "status" in probe
    assert "entries_count" in probe
    assert probe["status"] in ("healthy", "expiring_soon", "expired", "missing")

def test_playlist_taste_exclusion_lifecycle():
    user_id = "test_taste_user"
    # 1. Create playlist with exclude_from_taste=True
    pl = library_store.save_user_playlist(user_id, {
        "name": "Sleep Rain Sounds",
        "description": "White noise and rain",
        "exclude_from_taste": True,
        "tracks": [
            {"id": "rain_01", "title": "Gentle Rain", "artist": "Nature Soundscapes", "duration": 180}
        ]
    })
    assert pl["name"] == "Sleep Rain Sounds"
    assert pl["exclude_from_taste"] is True

    # 2. Retrieve playlists and check exclude_from_taste
    playlists = library_store.get_user_playlists(user_id)
    created = next((p for p in playlists if p["id"] == pl["id"]), None)
    assert created is not None
    assert created["exclude_from_taste"] is True

    # 3. Toggle exclusion off
    toggle_res = library_store.toggle_playlist_taste_exclusion(user_id, pl["id"], exclude=False)
    assert toggle_res["status"] == "success"
    assert toggle_res["exclude_from_taste"] is False

    # 4. Toggle exclusion back on
    toggle_res2 = library_store.toggle_playlist_taste_exclusion(user_id, pl["id"])
    assert toggle_res2["status"] == "success"
    assert toggle_res2["exclude_from_taste"] is True

    # 5. Verify recording play with exclude_from_taste skips history
    skip_res = library_store.record_user_play(user_id, {"id": "rain_01", "title": "Gentle Rain", "artist": "Nature"}, exclude_from_taste=True)
    assert skip_res["status"] == "skipped"
    assert skip_res["reason"] == "taste_excluded"


def test_playlist_ownership_isolated_on_id_collision():
    import uuid

    user_a = f"test_owner_a_{uuid.uuid4().hex[:8]}"
    user_b = f"test_owner_b_{uuid.uuid4().hex[:8]}"
    shared_id = f"pl_shared_{uuid.uuid4().hex[:10]}"
    try:
        created = library_store.save_user_playlist(user_a, {
            "id": shared_id,
            "name": "User A Playlist",
            "tracks": [{"id": "t1", "title": "Song A", "artist": "Artist A"}],
        })
        assert created["id"] == shared_id
        original_created_at = library_store.get_user_playlists(user_a)[0]["created_at"]

        # The owner can update the same playlist id; created_at is preserved.
        updated = library_store.save_user_playlist(user_a, {
            "id": shared_id,
            "name": "User A Renamed",
            "tracks": [{"id": "t2", "title": "Song B", "artist": "Artist B"}],
        })
        assert updated["id"] == shared_id
        a_rows = library_store.get_user_playlists(user_a)
        assert len(a_rows) == 1
        assert a_rows[0]["name"] == "User A Renamed"
        assert a_rows[0]["created_at"] == original_created_at

        # Another user supplying the same id must not overwrite A's playlist.
        b_saved = library_store.save_user_playlist(user_b, {
            "id": shared_id,
            "name": "User B Own Copy",
            "tracks": [{"id": "t3", "title": "Song C", "artist": "Artist C"}],
        })
        assert b_saved["id"] != shared_id
        assert b_saved["name"] == "User B Own Copy"

        # A's row is intact.
        a_rows = library_store.get_user_playlists(user_a)
        assert len(a_rows) == 1
        assert a_rows[0]["id"] == shared_id
        assert a_rows[0]["name"] == "User A Renamed"
        assert a_rows[0]["created_at"] == original_created_at
        assert [t["id"] for t in a_rows[0]["tracks"]] == ["t2"]

        # B has only their own copy under the fresh id.
        b_rows = library_store.get_user_playlists(user_b)
        assert len(b_rows) == 1
        assert b_rows[0]["id"] == b_saved["id"]
        assert b_rows[0]["name"] == "User B Own Copy"

        # B cannot delete or toggle A's playlist via the shared id.
        assert library_store.delete_user_playlist(user_b, shared_id) is False
        toggle = library_store.toggle_playlist_taste_exclusion(user_b, shared_id, True)
        assert toggle["status"] == "error"
        assert len(library_store.get_user_playlists(user_a)) == 1
        assert library_store.get_user_playlists(user_a)[0]["name"] == "User A Renamed"
    finally:
        for uid in (user_a, user_b):
            for row in library_store.get_user_playlists(uid):
                library_store.delete_user_playlist(uid, row["id"])

