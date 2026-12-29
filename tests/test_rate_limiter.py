import pytest
import time
import server
from server import SimpleRateLimiter
from rate_limiter import AdvancedRateLimiter

@pytest.mark.unit
def test_rate_limiter_allows_within_limit(rate_limiter):
    """Test that requests within limit are allowed"""
    assert rate_limiter.is_allowed("192.168.1.1") is True
    assert rate_limiter.is_allowed("192.168.1.1") is True
    assert rate_limiter.is_allowed("192.168.1.1") is True

@pytest.mark.unit
def test_rate_limiter_blocks_over_limit(rate_limiter):
    """Test that requests over limit are blocked"""
    for _ in range(3):
        rate_limiter.is_allowed("192.168.1.1")
    
    # 4th request should be blocked
    assert rate_limiter.is_allowed("192.168.1.1") is False

@pytest.mark.unit
def test_rate_limiter_separate_clients(rate_limiter):
    """Test that different IPs are tracked separately"""
    assert rate_limiter.is_allowed("192.168.1.1") is True
    assert rate_limiter.is_allowed("192.168.1.2") is True
    assert rate_limiter.is_allowed("192.168.1.3") is True

@pytest.mark.unit
@pytest.mark.slow
def test_rate_limiter_window_expiration(rate_limiter):
    """Test that rate limit window expires"""
    for _ in range(3):
        rate_limiter.is_allowed("192.168.1.1")
    
    assert rate_limiter.is_allowed("192.168.1.1") is False
    
    # Wait for window to expire
    time.sleep(1.1)
    
    assert rate_limiter.is_allowed("192.168.1.1") is True

@pytest.mark.unit
def test_advanced_rate_limiter():
    """Test advanced rate limiter with sliding window and temporary ban"""
    limiter = AdvancedRateLimiter()
    limiter.LIMITS["test_ban"] = {"requests": 1, "window": 10, "burst": 1}
    limiter.VIOLATION_THRESHOLD = 3
    limiter.BAN_DURATION = 5

    client = "10.0.0.99"
    assert limiter.is_allowed(client, "test_ban")[0] is True
    
    # Violations
    limiter.is_allowed(client, "test_ban")
    limiter.is_allowed(client, "test_ban")
    allowed, info = limiter.is_allowed(client, "test_ban")
    
    assert allowed is False
    assert info["error"] == "banned"
    limiter.stop()


@pytest.mark.unit
def test_exact_endpoint_key_lookup_and_recommendations_limit():
    limiter = AdvancedRateLimiter()
    try:
        assert limiter.LIMITS["api_recommendations"] == {"requests": 60, "window": 60, "burst": 15}
        assert limiter._resolve_limit_key("api_recommendations") == "api_recommendations"
        assert limiter._resolve_limit_key("api_search") == "api_search"
        assert limiter._resolve_limit_key("api_search_extra") == "default"
        assert limiter._resolve_limit_key("/api/search") == "default"
        assert limiter._get_limit_config("api_search_extra") == limiter.LIMITS["default"]
    finally:
        limiter.stop()


@pytest.mark.unit
def test_endpoint_buckets_are_isolated_and_unknown_share_default():
    limiter = AdvancedRateLimiter()
    limiter.LIMITS["api_search"] = {"requests": 2, "window": 60, "burst": 2}
    limiter.LIMITS["api_stream"] = {"requests": 2, "window": 60, "burst": 2}
    limiter.LIMITS["default"] = {"requests": 1, "window": 60, "burst": 1}
    client = "10.0.0.77"
    try:
        assert limiter.is_allowed(client, "api_search")[0] is True
        assert limiter.is_allowed(client, "api_search")[0] is True
        allowed, info = limiter.is_allowed(client, "api_search")
        assert allowed is False
        assert info["error"] == "rate_limit_exceeded"

        # Exhausting one endpoint must not consume another endpoint's quota.
        assert limiter.is_allowed(client, "api_stream")[0] is True

        # Unknown endpoints share the single default bucket.
        assert limiter.is_allowed(client, "unknown_one")[0] is True
        allowed, info = limiter.is_allowed(client, "unknown_two")
        assert allowed is False
        assert info["error"] == "rate_limit_exceeded"

        assert f"{client}|api_search" in limiter._requests
        assert f"{client}|api_stream" in limiter._requests
        assert f"{client}|default" in limiter._requests
        assert client not in limiter._requests
    finally:
        limiter.stop()


@pytest.mark.unit
def test_ban_is_client_wide_across_endpoints():
    limiter = AdvancedRateLimiter()
    limiter.LIMITS["ep_a"] = {"requests": 1, "window": 60, "burst": 1}
    limiter.LIMITS["ep_b"] = {"requests": 1, "window": 60, "burst": 1}
    limiter.VIOLATION_THRESHOLD = 2
    client = "10.0.0.88"
    try:
        assert limiter.is_allowed(client, "ep_a")[0] is True
        allowed, _ = limiter.is_allowed(client, "ep_a")
        assert allowed is False  # violation 1
        assert client in limiter._violations and client not in limiter._banned

        assert limiter.is_allowed(client, "ep_b")[0] is True
        allowed, info = limiter.is_allowed(client, "ep_b")
        assert allowed is False  # violation 2 triggers the client-wide ban
        assert info["error"] == "banned"
        assert client in limiter._banned

        allowed, info = limiter.is_allowed(client, "ep_a")
        assert allowed is False
        assert info["error"] == "banned"
    finally:
        limiter.stop()


@pytest.mark.unit
@pytest.mark.parametrize("method,path,expected", [
    ("GET", "/rest/ping.view", "rest_subsonic"),
    ("POST", "/rest/createPlaylist.view", "rest_subsonic"),
    ("GET", "/api/search", "api_search"),
    ("GET", "/api/stream", "api_stream"),
    ("GET", "/api/stream/refresh", "api_stream"),
    ("GET", "/api/stream/prewarm", "api_stream"),
    ("GET", "/api/radio", "api_radio"),
    ("GET", "/api/lyrics", "api_lyrics"),
    ("GET", "/api/lyrics/sse", "api_lyrics"),
    ("GET", "/api/karaoke", "api_lyrics"),
    ("POST", "/api/feedback", "api_feedback"),
    ("GET", "/api/feedback", "api_feedback"),
    ("POST", "/api/recommendations", "api_recommendations"),
    ("GET", "/api/recommendations", "api_recommendations"),
    ("GET", "/api/recommendations/daily-mixes", "api_recommendations"),
    ("GET", "/api/recommendations/discover-weekly", "api_recommendations"),
    ("POST", "/api/recommendations/feedback", "api_recommendations"),
    ("POST", "/api/auth/login", "api_auth"),
    ("POST", "/api/auth/register", "api_auth"),
    ("GET", "/api/auth/login", "default"),
    ("GET", "/api/health", "default"),
    ("GET", "/api/trending", "default"),
    ("GET", "/api/user/playlists", "default"),
    ("GET", "/api/unknown", "default"),
])
def test_resolve_rate_limit_key(method, path, expected):
    assert server.resolve_rate_limit_key(method, path) == expected


def _http_request(client, method, path, body=None):
    headers = {"Content-Type": "application/json"} if body is not None else {}
    client.request(method, path, body=body, headers=headers)
    response = client.getresponse()
    raw = response.read()
    return response.status, response.headers, raw


@pytest.mark.integration
def test_http_handlers_pass_resolved_endpoint_keys(client, monkeypatch):
    recorded = []

    def deny(client_id, endpoint="default", user_id=None):
        recorded.append(endpoint)
        return False, {"error": "rate_limit_exceeded", "retry_after": 7}

    monkeypatch.setattr(server.RATE_LIMITER, "is_allowed", deny)

    cases = [
        ("GET", "/rest/ping.view?f=json", None, "rest_subsonic"),
        ("POST", "/rest/createPlaylist.view?f=json", "{}", "rest_subsonic"),
        ("GET", "/api/search?q=test", None, "api_search"),
        ("GET", "/api/stream?id=4NRXx6U8ABQ", None, "api_stream"),
        ("GET", "/api/stream/refresh?id=4NRXx6U8ABQ", None, "api_stream"),
        ("GET", "/api/stream/prewarm?id=4NRXx6U8ABQ", None, "api_stream"),
        ("GET", "/api/radio?id=4NRXx6U8ABQ", None, "api_radio"),
        ("GET", "/api/lyrics?track=Song&artist=Artist", None, "api_lyrics"),
        ("GET", "/api/lyrics/sse?track=Song&artist=Artist", None, "api_lyrics"),
        ("GET", "/api/karaoke?track=Song&artist=Artist", None, "api_lyrics"),
        ("POST", "/api/feedback", "{}", "api_feedback"),
        ("GET", "/api/recommendations/daily-mixes", None, "api_recommendations"),
        ("POST", "/api/recommendations", "{}", "api_recommendations"),
        ("POST", "/api/recommendations/feedback", "{}", "api_recommendations"),
        ("POST", "/api/auth/login", "{}", "api_auth"),
        ("POST", "/api/auth/register", "{}", "api_auth"),
        ("GET", "/api/health", None, "default"),
        ("GET", "/api/trending", None, "default"),
    ]
    for method, path, body, expected in cases:
        recorded.clear()
        status, headers, _ = _http_request(client, method, path, body=body)
        assert status == 429, f"{method} {path}"
        assert headers.get("Retry-After") == "7"
        assert recorded == [expected], f"{method} {path}: {recorded}"
