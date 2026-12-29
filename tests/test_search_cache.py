"""Tests for the Vercel KV helper, two-tier search cache, and single-flight dedupe."""

import json
import re
import threading
import time
import urllib.parse

import pytest

import kv_cache
import server


class _FakeResponse:
    def __init__(self, status_code=200, payload=None):
        self.status_code = status_code
        self._payload = payload

    def json(self):
        if isinstance(self._payload, Exception):
            raise self._payload
        return self._payload


class _TrackingEvent(threading.Event):
    """Event that lets tests observe when followers start waiting."""

    def __init__(self, waiter_target=1):
        super().__init__()
        self.wait_started = threading.Event()
        self.all_waiters = threading.Event()
        self._waiter_target = waiter_target
        self._waiter_count = 0
        self._count_lock = threading.Lock()

    def wait(self, timeout=None):
        with self._count_lock:
            self._waiter_count += 1
            if self._waiter_count >= self._waiter_target:
                self.all_waiters.set()
        self.wait_started.set()
        return super().wait(timeout)


def _tracking_flight_class(waiter_target):
    class _TrackingFlight(server._SearchFlight):
        def __init__(self):
            super().__init__()
            self.event = _TrackingEvent(waiter_target=waiter_target)
    return _TrackingFlight


@pytest.fixture(autouse=True)
def _reset_search_state(monkeypatch):
    server.SEARCH_CACHE._cache.clear()
    with server._SEARCH_INFLIGHT_LOCK:
        server._SEARCH_INFLIGHT.clear()
    for name in (
        "KV_REST_API_URL",
        "KV_REST_API_TOKEN",
        "UPSTASH_REDIS_REST_URL",
        "UPSTASH_REDIS_REST_TOKEN",
    ):
        monkeypatch.delenv(name, raising=False)
    yield
    server.SEARCH_CACHE._cache.clear()
    with server._SEARCH_INFLIGHT_LOCK:
        server._SEARCH_INFLIGHT.clear()


# ---------------------------------------------------------------------------
# kv_cache helper
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_kv_helpers_are_noops_without_configuration(monkeypatch):
    calls = []
    monkeypatch.setattr(kv_cache.requests, "get", lambda *a, **k: calls.append(("get", a, k)))
    monkeypatch.setattr(kv_cache.requests, "post", lambda *a, **k: calls.append(("post", a, k)))

    assert kv_cache.kv_get_json("songbuddy:test") is None
    assert kv_cache.kv_set_json("songbuddy:test", {"a": 1}, 300) is False
    assert calls == []

    # A URL without a token is still treated as unconfigured.
    monkeypatch.setenv("KV_REST_API_URL", "https://kv.example")
    assert kv_cache.kv_get_json("songbuddy:test") is None
    assert kv_cache.kv_set_json("songbuddy:test", {"a": 1}, 300) is False
    assert calls == []


@pytest.mark.unit
@pytest.mark.parametrize("payload,expected", [
    ({"result": "{\"tracks\":[{\"id\":\"s1\"}]}"}, {"tracks": [{"id": "s1"}]}),
    ({"result": {"tracks": [{"id": "s1"}]}}, {"tracks": [{"id": "s1"}]}),
    ({"result": [{"id": "s1"}]}, [{"id": "s1"}]),
    ({"result": "[{\"id\":\"s1\"}]"}, [{"id": "s1"}]),
])
def test_kv_get_json_parses_results(monkeypatch, payload, expected):
    monkeypatch.setenv("KV_REST_API_URL", "https://kv.example/")
    monkeypatch.setenv("KV_REST_API_TOKEN", "secret-token")
    captured = {}

    def fake_get(url, **kwargs):
        captured["url"] = url
        captured.update(kwargs)
        return _FakeResponse(200, payload)

    monkeypatch.setattr(kv_cache.requests, "get", fake_get)
    key = "songbuddy:search:v1:abc+/="
    assert kv_cache.kv_get_json(key) == expected
    assert captured["url"] == "https://kv.example/get/" + urllib.parse.quote(key, safe="")
    assert captured["headers"] == {"Authorization": "Bearer secret-token"}
    assert captured["timeout"] == (1.0, 1.5)


@pytest.mark.unit
def test_kv_get_json_supports_upstash_env(monkeypatch):
    monkeypatch.setenv("UPSTASH_REDIS_REST_URL", "https://upstash.example")
    monkeypatch.setenv("UPSTASH_REDIS_REST_TOKEN", "upstash-token")
    captured = {}

    def fake_get(url, **kwargs):
        captured["url"] = url
        captured.update(kwargs)
        return _FakeResponse(200, {"result": "[1,2,3]"})

    monkeypatch.setattr(kv_cache.requests, "get", fake_get)
    assert kv_cache.kv_get_json("k") == [1, 2, 3]
    assert captured["url"] == "https://upstash.example/get/k"
    assert captured["headers"]["Authorization"] == "Bearer upstash-token"


@pytest.mark.unit
@pytest.mark.parametrize("response", [
    _FakeResponse(500, {"result": "x"}),
    _FakeResponse(404, {"result": "x"}),
    _FakeResponse(200, {"result": None}),
    _FakeResponse(200, {}),
    _FakeResponse(200, {"result": "not-json"}),
    _FakeResponse(200, {"result": 123}),
    _FakeResponse(200, ["not", "a", "dict"]),
    _FakeResponse(200, RuntimeError("bad json")),
])
def test_kv_get_json_returns_none_for_misses_and_bad_responses(monkeypatch, response):
    monkeypatch.setenv("KV_REST_API_URL", "https://kv.example")
    monkeypatch.setenv("KV_REST_API_TOKEN", "token")
    monkeypatch.setattr(kv_cache.requests, "get", lambda *a, **k: response)
    assert kv_cache.kv_get_json("k") is None


@pytest.mark.unit
def test_kv_get_json_swallows_request_exceptions(monkeypatch):
    monkeypatch.setenv("KV_REST_API_URL", "https://kv.example")
    monkeypatch.setenv("KV_REST_API_TOKEN", "token")

    def boom(*args, **kwargs):
        raise RuntimeError("network down")

    monkeypatch.setattr(kv_cache.requests, "get", boom)
    assert kv_cache.kv_get_json("k") is None


@pytest.mark.unit
def test_kv_set_json_posts_json_with_ttl(monkeypatch):
    monkeypatch.setenv("KV_REST_API_URL", "https://kv.example/")
    monkeypatch.setenv("KV_REST_API_TOKEN", "secret-token")
    captured = {}

    def fake_post(url, **kwargs):
        captured["url"] = url
        captured.update(kwargs)
        return _FakeResponse(200, {"result": "OK"})

    monkeypatch.setattr(kv_cache.requests, "post", fake_post)
    value = {"tracks": [{"id": "s1", "title": "Café"}]}
    assert kv_cache.kv_set_json("songbuddy:search:v1:abc", value, 300) is True

    expected_url = (
        "https://kv.example/set/"
        + urllib.parse.quote("songbuddy:search:v1:abc", safe="")
        + "?EX=300"
    )
    assert captured["url"] == expected_url
    assert captured["headers"]["Authorization"] == "Bearer secret-token"
    assert captured["headers"]["Content-Type"] == "application/json"
    assert captured["timeout"] == (1.0, 1.5)
    assert json.loads(captured["data"]) == value


@pytest.mark.unit
@pytest.mark.parametrize("response", [_FakeResponse(500, {}), _FakeResponse(400, {})])
def test_kv_set_json_returns_false_on_non_200(monkeypatch, response):
    monkeypatch.setenv("KV_REST_API_URL", "https://kv.example")
    monkeypatch.setenv("KV_REST_API_TOKEN", "token")
    monkeypatch.setattr(kv_cache.requests, "post", lambda *a, **k: response)
    assert kv_cache.kv_set_json("k", {"a": 1}, 60) is False


@pytest.mark.unit
def test_kv_set_json_swallows_request_exceptions(monkeypatch):
    monkeypatch.setenv("KV_REST_API_URL", "https://kv.example")
    monkeypatch.setenv("KV_REST_API_TOKEN", "token")

    def boom(*args, **kwargs):
        raise RuntimeError("network down")

    monkeypatch.setattr(kv_cache.requests, "post", boom)
    assert kv_cache.kv_set_json("k", {"a": 1}, 60) is False


# ---------------------------------------------------------------------------
# Search cache configuration and keying
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_search_cache_defaults():
    assert server.SEARCH_CACHE_TTL_SECONDS == 300
    assert server.SEARCH_CACHE.default_ttl == server.SEARCH_CACHE_TTL_SECONDS
    assert server.SEARCH_CACHE.capacity == 200


@pytest.mark.unit
def test_kv_key_is_hashed_and_query_safe():
    key = server._search_kv_key(("secret query", 16, True, "user-123"))
    assert re.fullmatch(r"songbuddy:search:v1:[0-9a-f]{64}", key)
    assert "secret" not in key
    assert "user-123" not in key
    assert server._search_kv_key(("secret query", 16, True, "user-123")) == key
    assert server._search_kv_key(("secret query", 16, True, "user-124")) != key
    assert re.fullmatch(r"songbuddy:search:v1:[0-9a-f]{64}", server._search_kv_key(("café", 15, False, "")))


# ---------------------------------------------------------------------------
# Search cache tier behavior
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_kv_hit_skips_engine_and_populates_l1(monkeypatch):
    calls = []
    payload = [{"id": "kv1", "title": "From KV", "artist": "KV Artist"}]

    def fake_get(key):
        calls.append(("get", key))
        return payload

    def fake_set(key, value, ttl):
        calls.append(("set", key, ttl))
        return True

    monkeypatch.setattr(server, "kv_get_json", fake_get)
    monkeypatch.setattr(server, "kv_set_json", fake_set)
    monkeypatch.setattr(
        server.search_engine,
        "search",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("engine must not run")),
    )

    result = server.search_tracks("KV Query", limit=16, structured=False)
    assert result == payload
    assert calls == [("get", server._search_kv_key(("kv query", 16, False, "")))]
    assert server.SEARCH_CACHE.get(("kv query", 16, False, "")) == payload
    expires_at = server.SEARCH_CACHE._cache[("kv query", 16, False, "")][1]
    assert time.time() < expires_at <= time.time() + server.SEARCH_CACHE_TTL_SECONDS + 1


@pytest.mark.unit
def test_kv_hit_structured_result_populates_l1(monkeypatch):
    payload = {
        "top_result": {"id": "s1"},
        "tracks": [{"id": "s1"}],
        "artists": [],
        "albums": [],
        "query": "q",
    }
    monkeypatch.setattr(server, "kv_get_json", lambda key: payload)
    monkeypatch.setattr(
        server.search_engine,
        "search",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("engine must not run")),
    )

    assert server.search_tracks("Structured Query", structured=True) == payload
    assert server.SEARCH_CACHE.get(("structured query", 15, True, "")) == payload


@pytest.mark.unit
def test_kv_miss_computes_and_writes_both_tiers(monkeypatch):
    calls = []
    engine_calls = []
    payload = [{"id": "s1", "title": "Song", "artist": "Artist"}]

    def engine(query, **kwargs):
        engine_calls.append((query, kwargs))
        return payload

    def fake_get(key):
        calls.append(("get", key))
        return None

    def fake_set(key, value, ttl):
        calls.append(("set", key, value, ttl))
        return True

    monkeypatch.setattr(server, "kv_get_json", fake_get)
    monkeypatch.setattr(server, "kv_set_json", fake_set)
    monkeypatch.setattr(server.search_engine, "search", engine)

    result = server.search_tracks("The   Weeknd", limit=12, structured=False, user_id="u1")
    assert result == payload
    assert len(engine_calls) == 1
    assert engine_calls[0][0] == "The   Weeknd"
    assert engine_calls[0][1]["user_id"] == "u1"
    assert engine_calls[0][1]["limit"] == 12
    assert engine_calls[0][1]["structured"] is False

    cache_key = ("the weeknd", 12, False, "u1")
    kv_key = server._search_kv_key(cache_key)
    # Leader performs the pre-claim read and the post-claim re-check, then writes.
    assert calls == [
        ("get", kv_key),
        ("get", kv_key),
        ("set", kv_key, payload, server.SEARCH_CACHE_TTL_SECONDS),
    ]
    assert server.SEARCH_CACHE.get(cache_key) == payload
    expires_at = server.SEARCH_CACHE._cache[cache_key][1]
    assert expires_at is not None
    assert expires_at - time.time() <= server.SEARCH_CACHE_TTL_SECONDS + 1

    # A normalized repeat hits L1 without touching KV or the engine.
    calls.clear()
    assert server.search_tracks("the weeknd", limit=12, structured=False, user_id="u1") == payload
    assert calls == []
    assert len(engine_calls) == 1


@pytest.mark.unit
def test_search_cache_writes_configured_ttl_to_both_tiers(monkeypatch):
    monkeypatch.setattr(server, "SEARCH_CACHE_TTL_SECONDS", 42)
    kv_writes = []
    monkeypatch.setattr(server, "kv_get_json", lambda key: None)
    monkeypatch.setattr(server, "kv_set_json", lambda key, value, ttl: kv_writes.append((key, ttl)) or True)
    monkeypatch.setattr(server.search_engine, "search", lambda *a, **k: [{"id": "s1"}])

    assert server.search_tracks("ttl query", limit=7, structured=False) == [{"id": "s1"}]
    cache_key = ("ttl query", 7, False, "")
    assert kv_writes == [(server._search_kv_key(cache_key), 42)]
    expires_at = server.SEARCH_CACHE._cache[cache_key][1]
    assert time.time() < expires_at <= time.time() + 43


@pytest.mark.unit
def test_search_survives_kv_exceptions(monkeypatch):
    def boom_get(key):
        raise RuntimeError("kv get down")

    def boom_set(key, value, ttl):
        raise RuntimeError("kv set down")

    monkeypatch.setattr(server, "kv_get_json", boom_get)
    monkeypatch.setattr(server, "kv_set_json", boom_set)
    monkeypatch.setattr(server.search_engine, "search", lambda *a, **k: [{"id": "s1"}])

    assert server.search_tracks("resilient query", structured=False) == [{"id": "s1"}]
    assert server.SEARCH_CACHE.get(("resilient query", 15, False, "")) == [{"id": "s1"}]


@pytest.mark.unit
def test_real_kv_cache_degrades_when_http_fails(monkeypatch):
    monkeypatch.setenv("KV_REST_API_URL", "https://kv.example")
    monkeypatch.setenv("KV_REST_API_TOKEN", "token")

    def boom(*args, **kwargs):
        raise RuntimeError("network down")

    monkeypatch.setattr(kv_cache.requests, "get", boom)
    monkeypatch.setattr(kv_cache.requests, "post", boom)
    monkeypatch.setattr(server.search_engine, "search", lambda *a, **k: [{"id": "s1"}])

    assert server.search_tracks("kv down query", structured=False) == [{"id": "s1"}]
    assert server.SEARCH_CACHE.get(("kv down query", 15, False, "")) == [{"id": "s1"}]


@pytest.mark.unit
@pytest.mark.parametrize("structured,bad_result", [
    (False, []),
    (False, {"tracks": [{"id": "s1"}]}),
    (True, {"top_result": None, "tracks": [], "artists": [], "albums": [], "query": "x"}),
    (True, [{"id": "s1"}]),
])
def test_empty_or_misshaped_results_are_never_cached(monkeypatch, structured, bad_result):
    kv_writes = []
    monkeypatch.setattr(server, "kv_get_json", lambda key: None)
    monkeypatch.setattr(
        server,
        "kv_set_json",
        lambda key, value, ttl: kv_writes.append((key, value, ttl)) or True,
    )
    monkeypatch.setattr(server.search_engine, "search", lambda *a, **k: bad_result)

    assert server.search_tracks("empty query", structured=structured) == bad_result
    assert server.SEARCH_CACHE.get(("empty query", 15, structured, "")) is None
    assert kv_writes == []


@pytest.mark.unit
@pytest.mark.parametrize("structured,empty_value,good_value", [
    (False, [], [{"id": "good"}]),
    (True, {"tracks": [], "top_result": None, "artists": [], "albums": [], "query": "q"}, {"tracks": [{"id": "good"}]}),
])
def test_empty_cached_values_are_treated_as_misses(monkeypatch, structured, empty_value, good_value):
    cache_key = ("empty cached", 15, structured, "")
    kv_reads = []
    engine_calls = []
    server.SEARCH_CACHE.set(cache_key, empty_value)
    monkeypatch.setattr(server, "kv_get_json", lambda key: kv_reads.append(key) or empty_value)
    monkeypatch.setattr(server, "kv_set_json", lambda key, value, ttl: True)
    monkeypatch.setattr(
        server.search_engine,
        "search",
        lambda *a, **k: engine_calls.append(1) or good_value,
    )

    assert server.search_tracks("empty cached", structured=structured) == good_value
    assert len(engine_calls) == 1
    assert len(kv_reads) >= 1
    assert server.SEARCH_CACHE.get(cache_key) == good_value


@pytest.mark.unit
@pytest.mark.parametrize("structured,wrong_value,good_value", [
    (True, [{"id": "wrong"}], {"tracks": [{"id": "good"}], "top_result": {"id": "good"}}),
    (False, {"tracks": [{"id": "wrong"}]}, [{"id": "good"}]),
])
def test_kv_type_mismatch_is_ignored(monkeypatch, structured, wrong_value, good_value):
    kv_writes = []
    engine_calls = []
    monkeypatch.setattr(server, "kv_get_json", lambda key: wrong_value)
    monkeypatch.setattr(
        server,
        "kv_set_json",
        lambda key, value, ttl: kv_writes.append(value) or True,
    )
    monkeypatch.setattr(
        server.search_engine,
        "search",
        lambda *a, **k: engine_calls.append(1) or good_value,
    )

    assert server.search_tracks("type mismatch", structured=structured) == good_value
    assert len(engine_calls) == 1
    assert kv_writes == [good_value]
    assert server.SEARCH_CACHE.get(("type mismatch", 15, structured, "")) == good_value


@pytest.mark.unit
def test_different_search_parameters_use_distinct_cache_keys(monkeypatch):
    monkeypatch.setattr(server, "kv_get_json", lambda key: None)
    monkeypatch.setattr(server, "kv_set_json", lambda key, value, ttl: True)
    engine_calls = []

    def engine(query, **kwargs):
        engine_calls.append((kwargs["limit"], kwargs["structured"], kwargs["user_id"]))
        if kwargs["structured"]:
            return {"tracks": [{"id": f"t{len(engine_calls)}"}]}
        return [{"id": f"t{len(engine_calls)}"}]

    monkeypatch.setattr(server.search_engine, "search", engine)

    server.search_tracks("Same Query", limit=10, structured=False)
    server.search_tracks("Same Query", limit=11, structured=False)
    server.search_tracks("Same Query", limit=10, structured=True)
    server.search_tracks("Same Query", limit=10, structured=False, user_id="a")
    # None and "" normalize to the same anonymous cache entry as the first call.
    server.search_tracks("Same Query", limit=10, structured=False, user_id=None)
    assert len(engine_calls) == 4

    keys = {
        server._search_kv_key(("same query", 10, False, "")),
        server._search_kv_key(("same query", 11, False, "")),
        server._search_kv_key(("same query", 10, True, "")),
        server._search_kv_key(("same query", 10, False, "a")),
    }
    assert len(keys) == 4


@pytest.mark.unit
def test_query_normalization_shares_cache_entry(monkeypatch):
    engine_calls = []
    monkeypatch.setattr(server, "kv_get_json", lambda key: None)
    monkeypatch.setattr(server, "kv_set_json", lambda key, value, ttl: True)
    monkeypatch.setattr(
        server.search_engine,
        "search",
        lambda query, **kwargs: engine_calls.append(query) or [{"id": "s1", "title": query}],
    )

    first = server.search_tracks("The   Weeknd", structured=False)
    second = server.search_tracks("  the weeknd ", structured=False)
    assert first == second == [{"id": "s1", "title": "The   Weeknd"}]
    assert len(engine_calls) == 1


# ---------------------------------------------------------------------------
# Single-flight coordination
# ---------------------------------------------------------------------------

@pytest.mark.unit
def test_concurrent_identical_searches_call_engine_once(monkeypatch):
    monkeypatch.setattr(server, "_SearchFlight", _tracking_flight_class(5))
    monkeypatch.setattr(server, "kv_get_json", lambda key: None)
    monkeypatch.setattr(server, "kv_set_json", lambda key, value, ttl: True)

    started = threading.Event()
    release = threading.Event()
    engine_calls = []
    barrier = threading.Barrier(6)
    payload = [{"id": "s1", "title": "Dedupe"}]

    def slow_engine(query, **kwargs):
        engine_calls.append(query)
        started.set()
        assert release.wait(5)
        return payload

    monkeypatch.setattr(server.search_engine, "search", slow_engine)

    results = []
    errors = []

    def worker():
        barrier.wait(5)
        try:
            results.append(server.search_tracks("Concurrent Track", limit=16, structured=False))
        except Exception as exc:
            errors.append(exc)

    threads = [threading.Thread(target=worker) for _ in range(6)]
    for thread in threads:
        thread.start()
    assert started.wait(5)
    flight = next(iter(server._SEARCH_INFLIGHT.values()))
    assert flight.event.all_waiters.wait(5)
    assert len(engine_calls) == 1
    release.set()
    for thread in threads:
        thread.join(5)
        assert not thread.is_alive()

    assert errors == []
    assert len(engine_calls) == 1
    assert len(results) == 6
    assert all(result == payload for result in results)
    assert server._SEARCH_INFLIGHT == {}


@pytest.mark.unit
def test_concurrent_empty_searches_still_share_one_engine_call(monkeypatch):
    monkeypatch.setattr(server, "_SearchFlight", _tracking_flight_class(3))
    monkeypatch.setattr(server, "kv_get_json", lambda key: None)
    kv_writes = []
    monkeypatch.setattr(
        server,
        "kv_set_json",
        lambda key, value, ttl: kv_writes.append(value) or True,
    )

    started = threading.Event()
    release = threading.Event()
    engine_calls = []
    barrier = threading.Barrier(4)

    def slow_engine(query, **kwargs):
        engine_calls.append(query)
        started.set()
        assert release.wait(5)
        return []

    monkeypatch.setattr(server.search_engine, "search", slow_engine)
    results = []

    def worker():
        barrier.wait(5)
        results.append(server.search_tracks("Empty Dedupe", structured=False))

    threads = [threading.Thread(target=worker) for _ in range(4)]
    for thread in threads:
        thread.start()
    assert started.wait(5)
    flight = next(iter(server._SEARCH_INFLIGHT.values()))
    assert flight.event.all_waiters.wait(5)
    release.set()
    for thread in threads:
        thread.join(5)
        assert not thread.is_alive()

    assert len(engine_calls) == 1
    assert results == [[], [], [], []]
    assert kv_writes == []
    assert server.SEARCH_CACHE.get(("empty dedupe", 15, False, "")) is None
    assert server._SEARCH_INFLIGHT == {}


@pytest.mark.unit
def test_leader_exception_clears_inflight_and_propagates(monkeypatch):
    monkeypatch.setattr(server, "kv_get_json", lambda key: None)
    monkeypatch.setattr(server, "kv_set_json", lambda key, value, ttl: True)
    calls = []

    def failing_engine(query, **kwargs):
        calls.append(query)
        raise RuntimeError("yt-dlp exploded")

    monkeypatch.setattr(server.search_engine, "search", failing_engine)

    with pytest.raises(RuntimeError, match="yt-dlp exploded"):
        server.search_tracks("Broken Query", structured=False)
    assert server._SEARCH_INFLIGHT == {}
    assert server.SEARCH_CACHE.get(("broken query", 15, False, "")) is None

    monkeypatch.setattr(server.search_engine, "search", lambda *a, **k: [{"id": "recovered"}])
    assert server.search_tracks("Broken Query", structured=False) == [{"id": "recovered"}]


@pytest.mark.unit
def test_concurrent_waiter_receives_leader_error(monkeypatch):
    monkeypatch.setattr(server, "_SearchFlight", _tracking_flight_class(1))
    monkeypatch.setattr(server, "kv_get_json", lambda key: None)
    monkeypatch.setattr(server, "kv_set_json", lambda key, value, ttl: True)

    started = threading.Event()
    release = threading.Event()
    engine_calls = []
    barrier = threading.Barrier(2)

    def failing_engine(query, **kwargs):
        engine_calls.append(query)
        started.set()
        assert release.wait(5)
        raise RuntimeError("leader failed")

    monkeypatch.setattr(server.search_engine, "search", failing_engine)
    results = []
    errors = []

    def worker():
        barrier.wait(5)
        try:
            results.append(server.search_tracks("Shared Failure", structured=False))
        except Exception as exc:
            errors.append(str(exc))

    threads = [threading.Thread(target=worker) for _ in range(2)]
    for thread in threads:
        thread.start()
    assert started.wait(5)
    flight = next(iter(server._SEARCH_INFLIGHT.values()))
    assert flight.event.all_waiters.wait(5)
    release.set()
    for thread in threads:
        thread.join(5)
        assert not thread.is_alive()

    assert len(engine_calls) == 1
    assert results == []
    assert len(errors) == 2
    assert all("leader failed" in message for message in errors)
    assert server._SEARCH_INFLIGHT == {}
    assert server.SEARCH_CACHE.get(("shared failure", 15, False, "")) is None
