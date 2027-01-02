"""Contract tests for the secondary-playback client wiring in public/.

app.js is a browser bundle with no DOM test harness, so these focused checks
follow the repo's existing static contract style (see test_v142_features.py):
script load order, service-worker precache, fail-open helpers, and the shape of
the transport ladder. Runtime behavior of the resolver itself is covered by
tests/secondary-playback.test.mjs.
"""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PUBLIC = ROOT / "public"


def _read(name: str) -> str:
    return (PUBLIC / name).read_text(encoding="utf-8")


def _function_source(source: str, name: str) -> str:
    """Returns the source of a top-level function up to its closing brace."""
    match = re.search(rf"(?:async\s+)?function\s+{re.escape(name)}\s*\(", source)
    assert match, f"function {name} is missing"
    end = source.index("\n}\n", match.start())
    return source[match.start():end + 3]


def test_index_loads_secondary_playback_before_app_js():
    index_html = _read("index.html")
    direct_pos = index_html.index('<script src="direct-stream.js?v=1"></script>')
    secondary_pos = index_html.index('<script src="secondary-playback.js?v=1"></script>')
    app_pos = index_html.index('<script src="app.js?v=94"></script>')
    assert direct_pos < secondary_pos < app_pos
    assert (PUBLIC / "secondary-playback.js").is_file()


def test_service_worker_precaches_secondary_playback_script():
    sw_js = _read("sw.js")
    assert "const CACHE_NAME = 'songbuddy-app-v43';" in sw_js
    for asset in ("/secondary-playback.js", "/secondary-playback.js?v=1", "/app.js?v=94"):
        assert f"'{asset}'" in sw_js


def test_secondary_client_helpers_fail_open_without_the_module():
    app_js = _read("app.js")

    get_api = _function_source(app_js, "getSecondaryPlaybackApi")
    assert "window.SBSecondaryPlayback" in get_api
    assert "typeof api.resolve === 'function'" in get_api
    assert "typeof api.shouldTriggerFallback === 'function'" in get_api
    assert "return null;" in get_api

    candidate = _function_source(app_js, "isSecondaryCandidate")
    assert "isLocal" in candidate
    assert "local-" in candidate and "url-" in candidate and "online-query-" in candidate
    assert "blob:" in candidate and "data:" in candidate and "file:" in candidate
    assert "/api/stream" in candidate
    assert "isAllowedVideoId" in candidate

    resolve = _function_source(app_js, "resolveSecondaryStreamUrl")
    assert "api.resolve(id, STREAM_QUALITY)" in resolve
    assert "api.invalidate(id, STREAM_QUALITY)" in resolve
    assert "/api/secondary/stream" not in resolve

    proxy = _function_source(app_js, "buildSecondaryProxyUrl")
    assert "api.buildProxyUrl(String(track.id), STREAM_QUALITY, attempt)" in proxy
    assert "isEnabledCached() === false" in proxy


def test_secondary_prefetch_uses_resolution_only_and_stays_gated():
    app_js = _read("app.js")
    prefetch = _function_source(app_js, "prewarmSecondaryTrackStream")
    assert "api.prefetch(String(track.id), STREAM_QUALITY)" in prefetch
    assert "isEnabledCached" in prefetch
    assert "activeStreamTransport === 'secondary-direct'" in prefetch
    assert "activeStreamTransport === 'secondary-proxy'" in prefetch
    assert "enabled !== true" in prefetch
    assert "/api/secondary/stream" not in prefetch
    assert "buildProxyUrl" not in prefetch

    next_track = _function_source(app_js, "prewarmNextTrackStream")
    assert "prewarmSecondaryTrackStream(next)" in next_track


def test_primary_ladder_is_retried_before_secondary_is_considered():
    app_js = _read("app.js")
    handler = _function_source(app_js, "handleStreamFailure")

    direct_retry = handler.index("directFailed && !directRetried")
    backend_retry = handler.index("attempt < 2")
    secondary = handler.index("shouldAttemptSecondaryFallback")
    fallthrough = handler.index("return fallThroughToYouTube(track, resumeAt, requestId)")
    assert direct_retry < backend_retry < secondary < fallthrough

    # A failed secondary source routes to the secondary ladder, never back into
    # the primary direct/backend retries.
    secondary_branch = handler.index("if (transport === 'secondary-direct' || transport === 'secondary-proxy' || secondaryStage)")
    assert secondary_branch < direct_retry
    assert "handleSecondaryStreamFailure(track, resumeAt" in handler
    assert "secondaryStage: 'direct'" in handler
    assert "isEnabled()" in " ".join(_function_source(app_js, "shouldAttemptSecondaryFallback").split())
    assert "api.shouldTriggerFallback" in _function_source(app_js, "shouldAttemptSecondaryFallback")
    assert "requestId === playTrackSeq && state.isPlaying" in _function_source(app_js, "shouldAttemptSecondaryFallback")


def test_secondary_ladder_allows_one_proxy_attempt_then_youtube():
    app_js = _read("app.js")
    handler = _function_source(app_js, "handleSecondaryStreamFailure")
    assert "const stage = secondaryStage || (transport === 'secondary-direct' ? 'direct' : 'proxy');" in handler
    assert "if (stage === 'direct')" in handler
    assert "buildSecondaryProxyUrl(track, attempt)" in handler
    assert handler.count("secondaryStage: 'proxy'") == 1
    assert "return fallThroughToYouTube(track, resumeAt, requestId);" in handler
    # No re-entry or loop back to direct/proxy after the proxy failed.
    assert "secondaryStage: 'direct'" not in handler
    assert "playViaAudioStream(track, resumeAt, {" in handler


def test_play_via_audio_stream_keeps_primary_path_and_adds_secondary_stages():
    app_js = _read("app.js")
    play = _function_source(app_js, "playViaAudioStream")

    # Primary resolution path remains intact.
    assert "resolveDirectStreamUrl(track, { refresh: options.directRefresh === true })" in play
    assert "buildStreamUrl(track, attempt)" in play

    # Secondary stages bypass the primary sources.
    direct_pos = play.index("if (secondaryStage === 'direct')")
    proxy_pos = play.index("} else if (secondaryStage === 'proxy')")
    primary_pos = play.index("resolveDirectStreamUrl(track, { refresh: options.directRefresh === true })")
    assert direct_pos < proxy_pos < primary_pos
    assert "directEligible = !secondaryStage &&" in play
    assert "resolveSecondaryStreamUrl(track, { refresh: options.secondaryRefresh === true })" in play
    assert "buildSecondaryProxyUrl(track, attempt)" in play
    assert "activeStreamSecondaryStage = secondaryStageUsed;" in play
    assert "secondaryStage: transport === 'secondary-direct' ? 'direct'" in play

    # Autoplay policy and user/load aborts are never treated as stream failures.
    assert "err.name === 'AbortError'" in play
    assert "err.name === 'NotAllowedError'" in play
    assert "showToastNotification('Tap play to start audio playback.'" in play


def test_audio_error_and_watchdog_pass_secondary_state_and_media_code():
    app_js = _read("app.js")
    watchdog = _function_source(app_js, "armStreamWatchdog")
    assert "secondaryStage: activeStreamSecondaryStage" in watchdog
    assert "reason: 'watchdog_stall'" in watchdog

    start = app_js.index("audio.addEventListener('error', () => {")
    end = app_js.index("});", start) + 3
    listener = app_js[start:end]
    assert "secondaryStage: activeStreamSecondaryStage" in listener
    assert "attempt: activeStreamAttempt" in listener
    assert "mediaErrorCode: mediaErr ? mediaErr.code : null" in listener
    assert "MEDIA_ELEMENT_ERROR" in listener
    assert "reason: mediaMessage ? `MEDIA_ELEMENT_ERROR: ${mediaMessage}` : 'MEDIA_ELEMENT_ERROR'" in listener


def test_secondary_state_is_declared_and_cleared_on_engine_teardown():
    app_js = _read("app.js")
    assert "let activeStreamSecondaryStage = '';" in app_js
    assert "let activeStreamAttempt = 1;" in app_js

    halt = _function_source(app_js, "haltAllEngines")
    assert "activeStreamSecondaryStage = '';" in halt
    assert "activeStreamAttempt = 1;" in halt

    yt_fallback = _function_source(app_js, "startYouTubeFallback")
    assert "activeStreamSecondaryStage = '';" in yt_fallback
    assert "activeStreamAttempt = 1;" in yt_fallback

    play = _function_source(app_js, "playViaAudioStream")
    assert "activeStreamAttempt = attempt;" in play


def test_secondary_module_exposes_the_client_api_used_by_app_js():
    module_js = _read("secondary-playback.js")
    for name in (
        "isNative",
        "isEnabled",
        "isEnabledCached",
        "resolve",
        "resolveViaBackend",
        "prefetch",
        "invalidate",
        "cached",
        "buildProxyUrl",
        "shouldTriggerFallback",
        "isAllowedVideoId",
    ):
        assert f"{name}: {name}" in module_js, name
