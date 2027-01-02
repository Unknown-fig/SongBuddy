"""Focused tests for optional feature flags on HTTP routes and MCP tools."""

import asyncio
import json
import os
import socket
import subprocess
import sys
import time
from http.client import HTTPConnection, HTTPException
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parent.parent

FEATURE_FLAGS = (
    "ENABLE_OPENSUBSONIC",
    "ENABLE_BUDDY_FEED",
    "ENABLE_PARTY_JUKEBOX",
    "ENABLE_SHARE_LINKS",
    "ENABLE_SECONDARY_PLAYBACK",
)

FEATURE_TOOLS = {
    "ENABLE_OPENSUBSONIC": {
        "subsonic_ping",
        "subsonic_search",
        "subsonic_stream_info",
        "subsonic_client_connect_info",
    },
    "ENABLE_BUDDY_FEED": {
        "get_buddy_activity_feed",
        "broadcast_listening_activity",
        "sync_listen_along",
    },
    "ENABLE_PARTY_JUKEBOX": {
        "create_jukebox_party",
        "get_jukebox_queue",
        "enqueue_jukebox_track",
        "vote_jukebox_track",
    },
    "ENABLE_SHARE_LINKS": {
        "mint_expirable_share_link",
    },
}
ALL_FEATURE_TOOLS = set().union(*FEATURE_TOOLS.values())
CORE_TOOLS = {
    "analyze_karaoke_readiness",
    "check_cookie_pool_health",
    "download_spotify_track",
    "filter_and_sequence_by_bpm",
    "generate_ai_dj_queue",
    "get_daily_mixes",
    "get_discover_weekly",
    "get_realtime_lyrics_stream",
    "get_similar_tracks",
    "get_track_context_explanation",
    "inspect_spotify_url",
    "record_recommendation_feedback",
    "refresh_stream_token",
    "resolve_sponsorblock_segments",
}

DISABLED_PATHS = (
    "/rest/ping.view?f=json",
    "/api/social/buddy-feed",
    "/api/jukebox/room",
    "/api/share/resolve?token=invalid",
    "/api/secondary/status",
    "/api/secondary/resolve?id=4NRXx6U8ABQ",
    "/api/secondary/stream?id=4NRXx6U8ABQ",
)
ALL_METHODS = ("GET", "POST", "DELETE", "OPTIONS", "HEAD", "PUT", "PATCH")


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def _request(port: int, method: str, path: str, body=None, headers=None):
    conn = HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        request_headers = dict(headers or {})
        if body is not None and "Content-Type" not in request_headers:
            request_headers["Content-Type"] = "application/json"
        conn.request(method, path, body=body, headers=request_headers)
        response = conn.getresponse()
        raw = response.read()
        return response.status, response.headers, raw
    finally:
        conn.close()


@pytest.fixture(scope="module")
def off_server(tmp_path_factory):
    """Run a real server subprocess with all four feature flags off."""
    port = _free_port()
    log_path = tmp_path_factory.mktemp("feature_flags") / "server.log"
    env = os.environ.copy()
    for var in ("REQUIRE_AUTH", "ENABLE_DEMO_ACCOUNT", "DEMO_ACCOUNT_PASSWORD"):
        env.pop(var, None)
    env.update({
        "ENVIRONMENT": "test",
        "SECRET_KEY": "test-secret-key-that-is-at-least-32-chars-long!",
        "PORT": str(port),
    })
    for flag in FEATURE_FLAGS:
        env[flag] = "false"

    runner = f"""
import sys
sys.path.insert(0, {str(ROOT)!r})
from http.server import ThreadingHTTPServer
from auth import auth_manager
import server

server.USERS_DB["dave"] = {{
    "password_hash": auth_manager.hash_password("FeatureFlagsPass123!"),
    "name": "Dave Feature Test",
    "email": "dave@songbuddy.studio",
}}
seeded = [{{"id": "s1", "title": "Test Song", "artist": "Test Artist"}}]
server.SEARCH_CACHE.set(("test", 16, False, ""), seeded)
httpd = ThreadingHTTPServer(("127.0.0.1", {port}), server.SongBuddyHandler)
httpd.serve_forever()
"""
    log_handle = open(log_path, "w", encoding="utf-8")
    proc = subprocess.Popen(
        [sys.executable, "-c", runner],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=log_handle,
    )
    try:
        deadline = time.time() + 20
        ready = False
        while time.time() < deadline:
            if proc.poll() is not None:
                log_handle.flush()
                raise RuntimeError(
                    f"Off-flags server exited early ({proc.returncode}): "
                    f"{log_path.read_text(encoding='utf-8', errors='replace')}"
                )
            try:
                status, _, _ = _request(port, "GET", "/api/health")
                if status == 200:
                    ready = True
                    break
            except (OSError, HTTPException):
                time.sleep(0.1)
        if not ready:
            log_handle.flush()
            raise RuntimeError(
                "Off-flags server did not become ready: "
                f"{log_path.read_text(encoding='utf-8', errors='replace')}"
            )
        yield port
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
        log_handle.close()


@pytest.mark.parametrize("path", DISABLED_PATHS)
def test_disabled_feature_routes_return_404_for_all_methods(off_server, path):
    for method in ALL_METHODS:
        body = "{}" if method in ("POST", "PUT", "PATCH") else None
        headers = {
            "Origin": "https://blocked.example",
            "Access-Control-Request-Method": method,
        }
        status, _, _ = _request(off_server, method, path, body=body, headers=headers)
        assert status == 404, f"{method} {path} returned {status}"


def test_disabled_sse_and_rest_root_return_404(off_server):
    status, headers, _ = _request(off_server, "GET", "/api/social/buddy-feed/stream")
    assert status == 404
    assert "text/event-stream" not in headers.get("Content-Type", "")

    status, _, _ = _request(off_server, "GET", "/rest")
    assert status == 404


def test_health_search_and_login_unaffected_with_features_off(off_server):
    status, _, raw = _request(off_server, "GET", "/api/health")
    assert status == 200
    assert json.loads(raw.decode("utf-8"))["status"] == "healthy"

    status, _, raw = _request(off_server, "GET", "/api/search?q=test")
    assert status == 200
    assert json.loads(raw.decode("utf-8"))[0]["id"] == "s1"

    login_body = json.dumps({"username": "dave", "password": "FeatureFlagsPass123!"})
    status, _, raw = _request(off_server, "POST", "/api/auth/login", body=login_body)
    assert status == 200
    assert "access_token" in json.loads(raw.decode("utf-8"))


def test_mcp_server_starts_with_all_features_off_and_registers_core_tools_only():
    from mcp import ClientSession
    from mcp.client.stdio import StdioServerParameters, stdio_client

    env = os.environ.copy()
    for flag in FEATURE_FLAGS:
        env[flag] = "false"

    async def list_names():
        params = StdioServerParameters(
            command=sys.executable,
            args=[str(ROOT / "mcp_server.py")],
            env=env,
            cwd=str(ROOT),
        )
        async with stdio_client(params) as (read_stream, write_stream):
            async with ClientSession(read_stream, write_stream) as session:
                await session.initialize()
                result = await session.list_tools()
                return {tool.name for tool in result.tools}

    async def run_with_timeout():
        return await asyncio.wait_for(list_names(), timeout=30)

    names = asyncio.run(run_with_timeout())
    assert names == CORE_TOOLS
    assert names.isdisjoint(ALL_FEATURE_TOOLS)


def test_mcp_tool_list_with_features_on():
    import mcp_server

    names = {tool.name for tool in asyncio.run(mcp_server.mcp.list_tools())}
    assert names == CORE_TOOLS | ALL_FEATURE_TOOLS


def test_spot_extractor_social_jukebox_reexports_root():
    import social_jukebox
    from spot_extractor import social_jukebox as shim

    assert shim.jukebox_manager is social_jukebox.jukebox_manager
    assert shim.share_link_manager is social_jukebox.share_link_manager
