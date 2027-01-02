import os
import sys
from pathlib import Path
import pytest

# Add parent directory to path
sys.path.insert(0, str(Path(__file__).parent.parent.resolve()))

# Configure test environment
os.environ["ENVIRONMENT"] = "test"
os.environ["SECRET_KEY"] = "test-secret-key-that-is-at-least-32-chars-long!"
os.environ["PORT"] = "8000"
os.environ["ENABLE_OPENSUBSONIC"] = "true"
os.environ["ENABLE_BUDDY_FEED"] = "true"
os.environ["ENABLE_PARTY_JUKEBOX"] = "true"
os.environ["ENABLE_SHARE_LINKS"] = "true"
os.environ["ENABLE_SECONDARY_PLAYBACK"] = "true"
# Tests always use the local SQLite queue with an isolated temp database;
# test_vercel.py permanently sets VERCEL=1 during collection.
os.environ["JOB_QUEUE_BACKEND"] = "sqlite"

from server import BoundedLRUCache, SimpleRateLimiter, FEATURED_TRACKS, RATE_LIMITER, STREAM_RATE_LIMITER


_QUEUE_ENV_VARS = (
    "JOB_MAX_ATTEMPTS",
    "JOB_RETRY_BASE_SECONDS",
    "JOB_RETRY_MAX_SECONDS",
    "JOB_LEASE_SECONDS",
    "JOB_DEDUPE_WINDOW_SECONDS",
    "JOB_COMPLETED_RETENTION_SECONDS",
    "JOB_FAILED_RETENTION_SECONDS",
    "JOB_PROCESS_BATCH",
    "JOB_WORKER_BATCH",
    "JOB_WORKER_POLL_SECONDS",
    "JOB_LOCAL_WORKER",
    "CRON_SECRET",
)


@pytest.fixture(autouse=True)
def _reset_rate_limiters():
    """Clear sliding-window state so tests never inherit each other's 429 counts."""
    RATE_LIMITER._requests.clear()
    RATE_LIMITER._banned.clear()
    RATE_LIMITER._violations.clear()
    STREAM_RATE_LIMITER._clients.clear()
    yield


@pytest.fixture(autouse=True)
def _isolated_job_queue(tmp_path, monkeypatch):
    """Give every test a fresh SQLite queue backend and reset queue config env."""
    import job_queue

    for name in _QUEUE_ENV_VARS:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("JOB_QUEUE_BACKEND", "sqlite")
    monkeypatch.setenv("JOB_QUEUE_DB_PATH", str(tmp_path / "job_queue_test.db"))
    job_queue.reset_job_queue()
    yield
    job_queue.reset_job_queue()


@pytest.fixture
def auth_token(auth):
    """Valid JWT for a non-persisted test user."""
    return auth.create_access_token(user_id="conftest_user", scopes=["read", "stream"])


@pytest.fixture
def auth_headers(auth_token):
    return {"Authorization": f"Bearer {auth_token}"}

@pytest.fixture
def cache():
    """Fixture for LRU cache instance"""
    return BoundedLRUCache(capacity=5, default_ttl=1.0)

@pytest.fixture
def rate_limiter():
    """Fixture for rate limiter instance"""
    return SimpleRateLimiter(max_requests=3, window_seconds=1.0)

@pytest.fixture
def sample_track():
    """Fixture for sample track data"""
    return {
        "id": "test123",
        "title": "Test Track",
        "artist": "Test Artist",
        "duration": 180,
        "thumbnail": "https://example.com/thumb.jpg"
    }

@pytest.fixture
def featured_tracks():
    """Fixture for featured tracks list"""
    return FEATURED_TRACKS.copy()

@pytest.fixture
def auth():
    from auth import auth_manager
    return auth_manager

import socket
import threading
import time
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer

_test_server = None

def is_port_in_use(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        return s.connect_ex(("127.0.0.1", port)) == 0

@pytest.fixture(scope="session", autouse=True)
def ensure_server_running():
    global _test_server
    os.environ["ENVIRONMENT"] = "test"
    if not is_port_in_use(8000):
        try:
            from server import SongBuddyHandler
            _test_server = ThreadingHTTPServer(("127.0.0.1", 8000), SongBuddyHandler)
            thread = threading.Thread(target=_test_server.serve_forever, daemon=True)
            thread.start()
            time.sleep(0.4)
        except Exception as e:
            pytest.skip(f"Could not bind test server to port 8000: {e}")
    yield
    if _test_server:
        try:
            _test_server.shutdown()
            _test_server.server_close()
        except OSError:
            pass

@pytest.fixture
def client():
    """Fixture for HTTP client"""
    return HTTPConnection("127.0.0.1", 8000, timeout=10)

@pytest.fixture
def test_server():
    """Fixture returning base test server URL"""
    return "http://127.0.0.1:8000"
