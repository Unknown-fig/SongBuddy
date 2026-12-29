import hashlib
import json
import urllib.parse
import xml.etree.ElementTree as ET

import pytest
import requests

from mcp_server import (
    subsonic_client_connect_info,
    subsonic_ping,
    subsonic_search,
    subsonic_stream_info,
)
from opensubsonic import (
    authenticate_subsonic,
    build_subsonic_auth_params,
    build_subsonic_response,
    is_subsonic_gateway_configured,
)

TEST_USER = "subsonic_tester"
TEST_PASSWORD = "SubsonicTestPass!26"
TEST_API_KEY = "test-subsonic-api-key-7f3a"

LEGACY_DEFAULT_USER = "admin"
LEGACY_DEFAULT_PASSWORD = "songbuddy"
LEGACY_DEFAULT_API_KEY = "songbuddy-subsonic-key"


@pytest.fixture(autouse=True)
def subsonic_credentials(monkeypatch):
    """Explicit OpenSubsonic credentials for every test in this module."""
    monkeypatch.setenv("SUBSONIC_USER", TEST_USER)
    monkeypatch.setenv("SUBSONIC_PASSWORD", TEST_PASSWORD)
    monkeypatch.setenv("SUBSONIC_API_KEY", TEST_API_KEY)
    return {"user": TEST_USER, "password": TEST_PASSWORD, "api_key": TEST_API_KEY}


def _clear_subsonic_env(monkeypatch):
    for var in ("SUBSONIC_USER", "SUBSONIC_PASSWORD", "SUBSONIC_API_KEY"):
        monkeypatch.delenv(var, raising=False)


def _token_params(username: str, password: str, salt: str = "random_salt_123"):
    token = hashlib.md5((password + salt).encode("utf-8")).hexdigest()
    return {"u": [username], "t": [token], "s": [salt]}


def _auth_params(**extra):
    return {"u": TEST_USER, "p": TEST_PASSWORD, **extra}


def _url(test_server: str, method: str, params=None, *, json_format: bool = True) -> str:
    query = {"f": "json"} if json_format else {}
    query.update(params or {})
    return f"{test_server}/rest/{method}?{urllib.parse.urlencode(query)}"


# ---------------------------------------------------------------------------
# Unit tests: authenticate_subsonic / build_subsonic_auth_params
# ---------------------------------------------------------------------------

def test_authenticate_subsonic_token_and_salt():
    is_auth, user, err = authenticate_subsonic(_token_params(TEST_USER, TEST_PASSWORD), {})
    assert is_auth is True
    assert user == TEST_USER
    assert err is None


def test_authenticate_subsonic_token_and_salt_username_case_insensitive():
    is_auth, user, err = authenticate_subsonic(_token_params(TEST_USER.upper(), TEST_PASSWORD), {})
    assert is_auth is True
    assert user == TEST_USER
    assert err is None


def test_authenticate_subsonic_legacy_password():
    is_auth, user, err = authenticate_subsonic({"u": [TEST_USER], "p": [TEST_PASSWORD]}, {})
    assert is_auth is True
    assert user == TEST_USER
    assert err is None


def test_authenticate_subsonic_legacy_enc_hex_password():
    enc_password = "enc:" + TEST_PASSWORD.encode("utf-8").hex()
    is_auth, user, err = authenticate_subsonic({"u": [TEST_USER], "p": [enc_password]}, {})
    assert is_auth is True
    assert user == TEST_USER
    assert err is None


def test_authenticate_subsonic_invalid_credentials():
    assert authenticate_subsonic({"u": [TEST_USER], "p": ["wrong_password"]}, {})[0] is False
    assert authenticate_subsonic(_token_params(TEST_USER, "wrong_password"), {})[0] is False
    assert authenticate_subsonic({"u": ["someone_else"], "p": [TEST_PASSWORD]}, {})[0] is False
    assert authenticate_subsonic({"p": [TEST_PASSWORD]}, {})[0] is False
    # Non-ASCII credentials must be rejected without raising.
    is_auth, user, err = authenticate_subsonic({"u": [TEST_USER], "p": ["pässwörd🔒"]}, {})
    assert is_auth is False
    assert user is None
    assert err == "Wrong username or password"


def test_authenticate_subsonic_unconfigured_rejects_all_schemes(monkeypatch):
    _clear_subsonic_env(monkeypatch)
    assert is_subsonic_gateway_configured() is False
    assert build_subsonic_auth_params() is None

    cases = [
        _token_params(TEST_USER, TEST_PASSWORD),
        {"u": [TEST_USER], "p": [TEST_PASSWORD]},
        {"apiKey": [TEST_API_KEY]},
        _token_params(LEGACY_DEFAULT_USER, LEGACY_DEFAULT_PASSWORD),
        {"u": [LEGACY_DEFAULT_USER], "p": [LEGACY_DEFAULT_PASSWORD]},
        {"apiKey": [LEGACY_DEFAULT_API_KEY]},
        {},
    ]
    for params in cases:
        is_auth, user, err = authenticate_subsonic(params, {})
        assert is_auth is False, params
        assert user is None
        assert err == "OpenSubsonic authentication is not configured"


def test_authenticate_subsonic_rejects_legacy_default_credentials():
    cases = [
        _token_params(LEGACY_DEFAULT_USER, LEGACY_DEFAULT_PASSWORD),
        {"u": [LEGACY_DEFAULT_USER], "p": [LEGACY_DEFAULT_PASSWORD]},
        {"u": ["admin"], "p": ["subsonic"]},
        {"apiKey": [LEGACY_DEFAULT_API_KEY]},
    ]
    for params in cases:
        is_auth, user, err = authenticate_subsonic(params, {})
        assert is_auth is False, params
        assert user is None
        assert err


def test_authenticate_subsonic_api_key_matches_configured_gateway():
    is_auth, user, err = authenticate_subsonic({"apiKey": [TEST_API_KEY]}, {})
    assert is_auth is True
    assert user == TEST_USER
    assert err is None

    is_auth, user, err = authenticate_subsonic({"apiKey": [TEST_API_KEY], "u": [TEST_USER]}, {})
    assert is_auth is True
    assert user == TEST_USER
    assert err is None

    # A mismatched username is rejected while a gateway user is configured.
    is_auth, user, err = authenticate_subsonic({"apiKey": [TEST_API_KEY], "u": ["someone_else"]}, {})
    assert is_auth is False
    assert user is None
    assert err == "Wrong username or password"

    is_auth, user, _ = authenticate_subsonic({"apiKey": ["not-the-configured-key"]}, {})
    assert is_auth is False
    assert user is None


def test_authenticate_subsonic_api_key_only_configuration(monkeypatch):
    _clear_subsonic_env(monkeypatch)
    monkeypatch.setenv("SUBSONIC_API_KEY", TEST_API_KEY)
    assert is_subsonic_gateway_configured() is True

    is_auth, user, err = authenticate_subsonic({"apiKey": [TEST_API_KEY]}, {})
    assert is_auth is True
    assert user == "apikey"
    assert err is None

    is_auth, user, _ = authenticate_subsonic({"apiKey": [TEST_API_KEY], "u": ["anyone"]}, {})
    assert is_auth is True
    assert user == "anyone"

    # User/password auth remains unavailable without SUBSONIC_USER + SUBSONIC_PASSWORD.
    assert authenticate_subsonic({"u": [TEST_USER], "p": [TEST_PASSWORD]}, {})[0] is False
    assert authenticate_subsonic(_token_params(TEST_USER, TEST_PASSWORD), {})[0] is False


def test_authenticate_subsonic_per_user_credentials():
    users_db = {
        "alice": {
            "subsonic_password": "AliceSubsonic!23",
            "api_key": "alice-key-123",
        },
    }

    is_auth, user, err = authenticate_subsonic(_token_params("alice", "AliceSubsonic!23"), users_db)
    assert is_auth is True
    assert user == "alice"
    assert err is None

    is_auth, user, _ = authenticate_subsonic({"u": ["alice"], "p": ["AliceSubsonic!23"]}, users_db)
    assert is_auth is True
    assert user == "alice"

    assert authenticate_subsonic({"u": ["alice"], "p": ["wrong"]}, users_db)[0] is False

    is_auth, user, _ = authenticate_subsonic({"apiKey": ["alice-key-123"]}, users_db)
    assert is_auth is True
    assert user == "alice"


def test_authenticate_subsonic_per_user_password_hash():
    from auth import auth_manager

    users_db = {"bob": {"password_hash": auth_manager.hash_password("BobLoginPass!26")}}
    is_auth, user, err = authenticate_subsonic({"u": ["bob"], "p": ["BobLoginPass!26"]}, users_db)
    assert is_auth is True
    assert user == "bob"
    assert err is None
    assert authenticate_subsonic({"u": ["bob"], "p": ["wrong"]}, users_db)[0] is False


def test_authenticate_subsonic_per_user_credentials_require_gateway_config(monkeypatch):
    _clear_subsonic_env(monkeypatch)
    users_db = {
        "alice": {"subsonic_password": "AliceSubsonic!23", "api_key": "alice-key-123"},
    }
    assert authenticate_subsonic({"u": ["alice"], "p": ["AliceSubsonic!23"]}, users_db)[0] is False
    assert authenticate_subsonic(_token_params("alice", "AliceSubsonic!23"), users_db)[0] is False
    assert authenticate_subsonic({"apiKey": ["alice-key-123"]}, users_db)[0] is False


def test_build_subsonic_auth_params_prefers_token_and_salt():
    params = build_subsonic_auth_params()
    assert set(params) == {"u", "t", "s"}
    assert params["u"] == TEST_USER
    assert params["t"] == hashlib.md5((TEST_PASSWORD + params["s"]).encode("utf-8")).hexdigest()
    serialized = json.dumps(params)
    assert TEST_PASSWORD not in serialized
    assert TEST_API_KEY not in serialized


def test_build_subsonic_auth_params_explicit_and_api_key_only(monkeypatch):
    explicit = build_subsonic_auth_params(username="someone", password="TheirPass!24")
    assert explicit["u"] == "someone"
    assert "p" not in explicit
    assert explicit["t"] == hashlib.md5(("TheirPass!24" + explicit["s"]).encode("utf-8")).hexdigest()

    # Explicit wrong password for the gateway user is not silently replaced by the env password.
    wrong = build_subsonic_auth_params(username=TEST_USER, password="wrong")
    assert wrong["u"] == TEST_USER

    _clear_subsonic_env(monkeypatch)
    monkeypatch.setenv("SUBSONIC_API_KEY", TEST_API_KEY)
    assert build_subsonic_auth_params() == {"apiKey": TEST_API_KEY}
    assert build_subsonic_auth_params(username="alice") == {"apiKey": TEST_API_KEY, "u": "alice"}

    _clear_subsonic_env(monkeypatch)
    assert build_subsonic_auth_params() is None


# ---------------------------------------------------------------------------
# Unit tests: response builders
# ---------------------------------------------------------------------------

def test_build_subsonic_response_json():
    body, ctype, status = build_subsonic_response({"testKey": "testVal"}, is_json=True)
    assert status == 200
    assert "application/json" in ctype
    data = json.loads(body.decode("utf-8"))
    assert data["subsonic-response"]["status"] == "ok"
    assert data["subsonic-response"]["testKey"] == "testVal"
    assert data["subsonic-response"]["openSubsonic"] is True


def test_build_subsonic_response_xml():
    body, ctype, status = build_subsonic_response({"testKey": "testVal"}, is_json=False)
    assert status == 200
    assert "text/xml" in ctype
    root = ET.fromstring(body.decode("utf-8"))
    assert root.attrib.get("status") == "ok"
    assert root.attrib.get("openSubsonic") == "true"


# ---------------------------------------------------------------------------
# HTTP API tests
# ---------------------------------------------------------------------------

def test_subsonic_ping_endpoint_json(test_server):
    salt = "s123"
    token = hashlib.md5((TEST_PASSWORD + salt).encode("utf-8")).hexdigest()
    resp = requests.get(
        _url(test_server, "ping.view", {"u": TEST_USER, "t": token, "s": salt})
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["subsonic-response"]["status"] == "ok"
    assert data["subsonic-response"]["version"] == "1.16.1"


def test_subsonic_ping_endpoint_xml(test_server):
    resp = requests.get(
        _url(test_server, "ping", _auth_params(), json_format=False)
    )
    assert resp.status_code == 200
    root = ET.fromstring(resp.text)
    assert root.attrib.get("status") == "ok"


def test_subsonic_unconfigured_requests_rejected_and_extensions_public(test_server, monkeypatch):
    _clear_subsonic_env(monkeypatch)

    for method, params in (
        ("ping.view", {"u": TEST_USER, "p": TEST_PASSWORD}),
        ("getLicense.view", {"u": TEST_USER, "p": TEST_PASSWORD}),
        ("ping.view", _token_params(TEST_USER, TEST_PASSWORD)),
        ("ping.view", {"u": LEGACY_DEFAULT_USER, "p": LEGACY_DEFAULT_PASSWORD}),
        ("ping.view", {"apiKey": LEGACY_DEFAULT_API_KEY}),
    ):
        resp = requests.get(_url(test_server, method, params))
        assert resp.status_code == 200
        data = resp.json()["subsonic-response"]
        assert data["status"] == "failed", (method, params)
        assert data["error"]["code"] == 40
        assert data["error"]["message"] == "OpenSubsonic authentication is not configured"

    ext_resp = requests.get(f"{test_server}/rest/getOpenSubsonicExtensions.view?f=json")
    assert ext_resp.status_code == 200
    ext_data = ext_resp.json()["subsonic-response"]
    assert ext_data["status"] == "ok"
    ext_names = [e["name"] for e in ext_data["openSubsonicExtensions"]]
    assert "transcodeOffset" in ext_names
    assert "apiKeyAuthentication" in ext_names


def test_subsonic_legacy_default_credentials_rejected(test_server):
    salt = "legacy_salt"
    legacy_token = hashlib.md5((LEGACY_DEFAULT_PASSWORD + salt).encode("utf-8")).hexdigest()
    urls = [
        _url(test_server, "ping.view", {"u": LEGACY_DEFAULT_USER, "p": LEGACY_DEFAULT_PASSWORD}),
        _url(test_server, "ping.view", {"u": LEGACY_DEFAULT_USER, "t": legacy_token, "s": salt}),
        _url(test_server, "ping.view", {"u": "admin", "p": "subsonic"}),
        _url(test_server, "ping.view", {"apiKey": LEGACY_DEFAULT_API_KEY}),
        _url(test_server, "getLicense.view", {"u": LEGACY_DEFAULT_USER, "p": LEGACY_DEFAULT_PASSWORD}),
    ]
    for url in urls:
        resp = requests.get(url)
        assert resp.status_code == 200
        data = resp.json()["subsonic-response"]
        assert data["status"] == "failed", url
        assert data["error"]["code"] == 40


def test_subsonic_http_api_key_auth(test_server):
    resp = requests.get(_url(test_server, "ping.view", {"apiKey": TEST_API_KEY}))
    assert resp.json()["subsonic-response"]["status"] == "ok"

    resp = requests.get(_url(test_server, "ping.view", {"apiKey": TEST_API_KEY, "u": TEST_USER}))
    assert resp.json()["subsonic-response"]["status"] == "ok"

    resp = requests.get(_url(test_server, "ping.view", {"apiKey": TEST_API_KEY, "u": "someone_else"}))
    data = resp.json()["subsonic-response"]
    assert data["status"] == "failed"
    assert data["error"]["code"] == 40


def test_subsonic_http_per_user_credentials(test_server):
    import server

    username = "subsonic_alice"
    password = "AliceSubsonic!23"
    server.USERS_DB[username] = {"subsonic_password": password, "password_hash": ""}
    try:
        resp = requests.get(_url(test_server, "ping.view", {"u": username, "p": password}))
        assert resp.json()["subsonic-response"]["status"] == "ok"

        salt = "alice_salt_1"
        token = hashlib.md5((password + salt).encode("utf-8")).hexdigest()
        resp = requests.get(_url(test_server, "ping.view", {"u": username, "t": token, "s": salt}))
        assert resp.json()["subsonic-response"]["status"] == "ok"
    finally:
        server.USERS_DB.pop(username, None)


def test_subsonic_get_open_subsonic_extensions(test_server):
    # Discovery must be public
    resp = requests.get(f"{test_server}/rest/getOpenSubsonicExtensions.view?f=json")
    assert resp.status_code == 200
    data = resp.json()
    exts = data["subsonic-response"]["openSubsonicExtensions"]
    ext_names = [e["name"] for e in exts]
    assert "transcodeOffset" in ext_names
    assert "apiKeyAuthentication" in ext_names


def test_subsonic_get_license(test_server):
    resp = requests.get(_url(test_server, "getLicense.view", _auth_params()))
    assert resp.status_code == 200
    data = resp.json()
    assert data["subsonic-response"]["license"]["valid"] is True


def test_subsonic_get_music_folders(test_server):
    resp = requests.get(_url(test_server, "getMusicFolders.view", _auth_params()))
    assert resp.status_code == 200
    data = resp.json()
    folders = data["subsonic-response"]["musicFolders"]["musicFolder"]
    assert len(folders) >= 1
    assert folders[0]["name"] == "SongBuddy Library"


def test_subsonic_search3(test_server):
    resp = requests.get(
        _url(test_server, "search3.view", _auth_params(query="blinding"))
    )
    assert resp.status_code == 200
    data = resp.json()
    sr = data["subsonic-response"]["searchResult3"]
    assert "song" in sr
    assert len(sr["song"]) >= 1
    song = sr["song"][0]
    assert "id" in song
    assert "title" in song
    assert "artist" in song
    assert "duration" in song


def test_subsonic_get_song(test_server):
    resp = requests.get(
        _url(test_server, "getSong.view", _auth_params(id="4NRXx6U8ABQ"))
    )
    assert resp.status_code == 200
    data = resp.json()
    song = data["subsonic-response"]["song"]
    assert song["id"] == "4NRXx6U8ABQ"
    assert song["title"] == "Blinding Lights"
    assert song["artist"] == "The Weeknd"


def test_subsonic_get_cover_art_stays_unauthenticated(test_server):
    resp = requests.get(
        f"{test_server}/rest/getCoverArt.view?id=4NRXx6U8ABQ",
        allow_redirects=False,
    )
    assert resp.status_code == 307
    assert "i.ytimg.com" in resp.headers.get("Location", "")


def test_subsonic_get_lyrics(test_server):
    resp = requests.get(
        _url(
            test_server,
            "getLyrics.view",
            _auth_params(
                id="4NRXx6U8ABQ",
                title="Blinding Lights",
                artist="The Weeknd",
            ),
        )
    )
    assert resp.status_code == 200
    data = resp.json()
    lyrics = data["subsonic-response"]["lyrics"]
    assert "artist" in lyrics
    assert "title" in lyrics
    assert "value" in lyrics


def test_subsonic_playlists_and_playback_events(test_server):
    # 1. Create playlist
    create_resp = requests.get(
        _url(
            test_server,
            "createPlaylist.view",
            _auth_params(name="Mobile Sync Playlist", songId="4NRXx6U8ABQ"),
        )
    )
    assert create_resp.status_code == 200
    pl_data = create_resp.json()["subsonic-response"]["playlist"]
    pl_id = pl_data["id"]
    assert pl_data["name"] == "Mobile Sync Playlist"

    # 2. Get playlists
    list_resp = requests.get(_url(test_server, "getPlaylists.view", _auth_params()))
    assert list_resp.status_code == 200
    playlists = list_resp.json()["subsonic-response"]["playlists"]["playlist"]
    assert any(p["id"] == pl_id for p in playlists)

    # 3. Get single playlist
    get_resp = requests.get(
        _url(test_server, "getPlaylist.view", _auth_params(id=pl_id))
    )
    assert get_resp.status_code == 200
    assert get_resp.json()["subsonic-response"]["playlist"]["id"] == pl_id

    # 4. Scrobble & Star
    scrobble_resp = requests.get(
        _url(test_server, "scrobble.view", _auth_params(id="4NRXx6U8ABQ"))
    )
    assert scrobble_resp.status_code == 200
    star_resp = requests.get(
        _url(test_server, "star.view", _auth_params(id="4NRXx6U8ABQ"))
    )
    assert star_resp.status_code == 200

    # 5. Delete playlist
    del_resp = requests.get(
        _url(test_server, "deletePlaylist.view", _auth_params(id=pl_id))
    )
    assert del_resp.status_code == 200


# ---------------------------------------------------------------------------
# MCP tool tests
# ---------------------------------------------------------------------------

def test_mcp_subsonic_tools(monkeypatch):
    monkeypatch.setenv("PORT", "8000")
    monkeypatch.delenv("SONGBUDDY_PUBLIC_URL", raising=False)
    monkeypatch.delenv("SONGBUDDY_SERVER_URL", raising=False)

    # 1. Subsonic Ping tool (env fallback)
    ping_res = json.loads(subsonic_ping())
    assert ping_res["status"] == "ok"
    assert ping_res["authenticated"] is True
    assert ping_res["username"] == TEST_USER
    assert ping_res["openSubsonic"] is True
    assert "transcodeOffset" in ping_res["extensions_supported"]

    ping_explicit = json.loads(subsonic_ping(username=TEST_USER, password=TEST_PASSWORD))
    assert ping_explicit["status"] == "ok"
    assert ping_explicit["authenticated"] is True

    ping_wrong = json.loads(subsonic_ping(username=TEST_USER, password="wrong-password"))
    assert ping_wrong["status"] == "failed"
    assert ping_wrong["authenticated"] is False

    # 2. Subsonic Search tool
    search_res = json.loads(subsonic_search(query="blinding", count=5))
    assert search_res["subsonic-response"]["status"] == "ok"
    assert len(search_res["subsonic-response"]["searchResult3"]["song"]) >= 1

    # 3. Subsonic Stream Info tool
    stream_res = json.loads(subsonic_stream_info(track_id="4NRXx6U8ABQ"))
    assert stream_res["status"] == "success"
    assert "rest/stream" in stream_res["stream_endpoint"]
    assert "Symfonium (Android)" in stream_res["supported_clients"]
    assert stream_res["stream_endpoint"].startswith("http://127.0.0.1:8000/rest/stream.view?")
    assert "songbuddy-swart.vercel.app" not in json.dumps(stream_res)

    parsed = urllib.parse.urlparse(stream_res["stream_endpoint"])
    query = urllib.parse.parse_qs(parsed.query)
    assert parsed.path.endswith("/rest/stream.view")
    assert query["u"] == [TEST_USER]
    assert query["id"] == ["4NRXx6U8ABQ"]
    assert "p" not in query
    assert "apiKey" not in query
    assert query["t"] == [
        hashlib.md5((TEST_PASSWORD + query["s"][0]).encode("utf-8")).hexdigest()
    ]
    assert TEST_PASSWORD not in stream_res["stream_endpoint"]
    assert TEST_API_KEY not in stream_res["stream_endpoint"]

    cover_query = urllib.parse.parse_qs(urllib.parse.urlparse(stream_res["cover_art_endpoint"]).query)
    assert "u" not in cover_query
    assert "t" not in cover_query
    assert "s" not in cover_query
    assert "p" not in cover_query
    assert "apiKey" not in cover_query

    custom_stream = json.loads(
        subsonic_stream_info(track_id="4NRXx6U8ABQ", server_base_url="https://music.example.test/")
    )
    assert custom_stream["stream_endpoint"].startswith("https://music.example.test/rest/stream.view?")

    # 4. Subsonic Client Connect Info tool
    conn_res = json.loads(subsonic_client_connect_info())
    assert conn_res["status"] == "success"
    assert "songbuddy-swart.vercel.app" not in json.dumps(conn_res)
    config = conn_res["server_configuration"]
    assert config["username"] == TEST_USER
    assert config["auth_configured"] is True
    assert config["api_key_configured"] is True
    assert config["gateway_configured"] is True
    assert "default_password" not in config
    assert "api_key" not in config
    assert "Symfonium" in conn_res["compatible_apps"]["android"][0]["name"]
    assert config["server_url"].endswith(":8000/rest")

    serialized = json.dumps(conn_res)
    assert TEST_PASSWORD not in serialized
    assert TEST_API_KEY not in serialized

    ping_query = urllib.parse.parse_qs(urllib.parse.urlparse(conn_res["test_endpoints"]["ping"]).query)
    assert ping_query["u"] == [TEST_USER]
    assert "t" in ping_query and "s" in ping_query
    assert "p" not in ping_query
    assert "apiKey" not in ping_query


def test_mcp_subsonic_tools_unconfigured_return_errors(monkeypatch):
    _clear_subsonic_env(monkeypatch)

    ping_res = json.loads(subsonic_ping())
    assert ping_res["status"] == "failed"
    assert ping_res["authenticated"] is False
    assert ping_res["error"] == "OpenSubsonic authentication is not configured"

    search_res = json.loads(subsonic_search(query="blinding"))
    assert search_res["status"] == "failed"
    assert search_res["error"] == "OpenSubsonic authentication is not configured"

    stream_res = json.loads(subsonic_stream_info(track_id="4NRXx6U8ABQ"))
    assert stream_res["status"] == "error"
    assert "not configured" in stream_res["message"].lower()

    conn_res = json.loads(subsonic_client_connect_info())
    assert conn_res["status"] == "success"
    config = conn_res["server_configuration"]
    assert config["username"] is None
    assert config["auth_configured"] is False
    assert config["api_key_configured"] is False
    assert config["gateway_configured"] is False
    assert "not configured" in config["note"].lower()

    ping_url_query = urllib.parse.parse_qs(
        urllib.parse.urlparse(conn_res["test_endpoints"]["ping"]).query
    )
    assert "u" not in ping_url_query
    assert "t" not in ping_url_query
    assert "p" not in ping_url_query
    assert "apiKey" not in ping_url_query
