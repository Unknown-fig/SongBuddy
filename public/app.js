/**
 * SongBuddy Studio — Premium 3-Column Workstation ("Groovvy" UI Engine)
 * Client-side State Manager, Audio Driver & Interactive Player
 */

const APP_BUILD = '1.4.2';
window.SONGBUDDY_BUILD = APP_BUILD;

const GUEST_AVATAR_SRC = '/assets/avatar-guest.svg';

// CSP-safe replacement for inline onerror attributes on static <img> tags.
(function setupStaticImageFallbacks() {
  const applyFallback = (img) => {
    if (!img || img.tagName !== 'IMG') return;
    const fallback = img.getAttribute('data-fallback-src');
    if (!fallback || img.dataset.fallbackApplied === '1') return;
    if (img.getAttribute('src') === fallback) return;
    img.dataset.fallbackApplied = '1';
    img.src = fallback;
  };
  document.addEventListener('error', (event) => applyFallback(event.target), true);
  const scan = () => {
    document.querySelectorAll('img[data-fallback-src]').forEach((img) => {
      if (img.complete && img.naturalWidth === 0) applyFallback(img);
    });
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scan, { once: true });
  } else {
    scan();
  }
})();

function setAvatarImage(imgEl, src) {
  if (!imgEl) return;
  const fallback = GUEST_AVATAR_SRC;
  const safe = (typeof src === 'string' && src.trim()) ? src.trim() : fallback;
  imgEl.onerror = () => {
    imgEl.onerror = null;
    imgEl.src = fallback;
  };
  imgEl.src = safe;
}

// ============================================================================
// State Definition
// ============================================================================
function sanitizeTrackEntry(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const cleanTitle = (item.title !== undefined && item.title !== null && String(item.title).trim() !== '')
    ? String(item.title)
    : 'Unknown Title';
  const cleanArtist = (item.artist !== undefined && item.artist !== null && String(item.artist).trim() !== '')
    ? String(item.artist)
    : 'Unknown Artist';
  const cleanId = (item.id !== undefined && item.id !== null) ? String(item.id) : '';
  const cleanThumb = typeof item.thumbnail === 'string' ? item.thumbnail : '';
  const cleanDurationFmt = (item.duration_formatted !== undefined && item.duration_formatted !== null)
    ? String(item.duration_formatted)
    : '';
  return {
    ...item,
    id: cleanId,
    title: cleanTitle,
    artist: cleanArtist,
    thumbnail: cleanThumb,
    ...(cleanDurationFmt ? { duration_formatted: cleanDurationFmt } : {})
  };
}

function sanitizeTrackArray(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    const clean = sanitizeTrackEntry(item);
    if (clean) out.push(clean);
  }
  return out;
}

function safeParseStorageJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    if (Array.isArray(fallback)) {
      if (!Array.isArray(parsed)) return fallback;
      return parsed.filter(item => item !== null && item !== undefined && typeof item === 'object' && !Array.isArray(item));
    }
    if (fallback === null && (typeof parsed !== 'object' || Array.isArray(parsed))) {
      return fallback;
    }
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch (err) {
    return fallback;
  }
}

const state = {
  theme: 'neumorphic',
  ytWasMinimized: true,
  currentTrack: null,
  isPlaying: false,
  queue: sanitizeTrackArray(safeParseStorageJSON('songbuddy_queue', [])),
  radioQueue: [],
  radioLoading: false,
  radioOffline: false,
  radioLastAttemptAt: 0,
  autoplay: localStorage.getItem('songbuddy_autoplay') !== 'false',
  history: sanitizeTrackArray(safeParseStorageJSON('songbuddy_history', [])),
  sessionPlayedIds: new Set(),
  sessionPlayedSignatures: [],
  recentSkipIds: new Set(),
  featuredTracks: [],
  trendingOffline: false,
  likedTracks: sanitizeTrackArray(safeParseStorageJSON('songbuddy_liked_tracks', [])),
  listeningStats: null,
  volume: (() => {
    const v = parseFloat(localStorage.getItem('songbuddy_volume') || '0.8');
    return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.8;
  })(),
  isMuted: false,
  isShuffle: false,
  isRepeat: false,
  activeView: 'home',
  lyrics: {
    synced: [],
    plain: '',
    activeIndex: -1,
    activeWordIndex: -1,
    offsetMs: 0,
    trackKey: '',
    hasTrackOffsetOverride: false,
    activeTab: 'read',
    isOpen: false
  },
  searchDebounceTimer: null,
  lastSearchResults: [],
  lastSearchLink: null,
  activeSearchFilter: 'all',
  currentHeroIndex: 0,
  screenOffPlayback: localStorage.getItem('songbuddy_screenoff') !== 'false',
  keepScreenAwake: localStorage.getItem('songbuddy_keepawake') === 'true',
  vinylSpin: localStorage.getItem('songbuddy_vinyl_spin') !== 'false',
  resumeAt: 0,
  user: safeParseStorageJSON('songbuddy_user', null)
};
window.state = state;

// ============================================================================
// Intelligent Anti-Repetition & Track Signature Engine
// ============================================================================
function getCleanTrackTitle(title) {
  if (!title) return '';
  return String(title)
    .toLowerCase()
    .replace(/\s*[\(\[](?:official\s*(?:video|audio|music\s*video|lyric\s*video|visualizer|session|full\s*song|live)?|lyrics?|4k|hd|remastered|audio|hq|video)[\)\]]/gi, '')
    .replace(/\s*\|\s*.*$/gi, '')
    .replace(/\s*\b(ft\.?|feat\.?)\b.*$/gi, '')
    .replace(/[^a-z0-9]/gi, '')
    .trim();
}

function markTrackAsPlayed(track) {
  if (!track) return;
  if (track.id) {
    state.sessionPlayedIds.add(String(track.id));
  }
  const cleanTitle = getCleanTrackTitle(track.title);
  if (cleanTitle && cleanTitle.length >= 3) {
    if (!state.sessionPlayedSignatures.includes(cleanTitle)) {
      state.sessionPlayedSignatures.push(cleanTitle);
      if (state.sessionPlayedSignatures.length > 200) {
        state.sessionPlayedSignatures.shift();
      }
    }
  }
}

function isTrackRecentlyPlayed(track) {
  if (!track) return false;
  if (track.id && (state.sessionPlayedIds.has(String(track.id)) || state.recentSkipIds.has(String(track.id)))) {
    return true;
  }
  const cleanTitle = getCleanTrackTitle(track.title);
  if (cleanTitle && cleanTitle.length >= 3 && state.sessionPlayedSignatures.includes(cleanTitle)) {
    return true;
  }
  return false;
}

// ============================================================================
// Cross-Platform Native API Resolver & Playback Broadcaster
// ============================================================================
function apiUrl(path) {
  if (window.songBuddyApi && typeof window.songBuddyApi.url === 'function') {
    return window.songBuddyApi.url(path);
  }
  return path;
}

// If a saved LAN/custom server fails a request at runtime, point this session at
// SongBuddy Cloud and tell the caller to retry against it. The saved URL stays in
// localStorage so the user's own server is still tried first on the next launch.
function switchToHostedBackendIfNeeded() {
  const api = window.songBuddyApi;
  if (!api || !api.hostedBase) return false;
  const current = String(api.baseUrl || '').replace(/\/+$/, '');
  const hosted = String(api.hostedBase).replace(/\/+$/, '');
  if (!current || current === hosted) return false;
  api.baseUrl = hosted;
  showToastNotification('Your server is unreachable — using SongBuddy Cloud for now.', 3200);
  return true;
}

// fetch() with a hard timeout so an unreachable backend can never leave the UI
// spinning forever. Caller-provided AbortSignals still abort immediately; a
// timeout throws a TimeoutError (not AbortError) so callers can tell them apart.
function fetchWithTimeout(url, options = {}, timeoutMs = 9000) {
  if (typeof AbortController !== 'function') return fetch(url, options);
  const external = options.signal || null;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) {
      clearTimeout(timer);
      controller.abort();
    } else {
      external.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const cleanup = () => {
    clearTimeout(timer);
    if (external) external.removeEventListener('abort', onExternalAbort);
  };
  return fetch(url, { ...options, signal: controller.signal }).then(
    (res) => {
      cleanup();
      return res;
    },
    (err) => {
      cleanup();
      if (timedOut) {
        const timeoutErr = new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`);
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      }
      throw err;
    }
  );
}

function notifyNativePlaybackState(isPlaying, track) {
  // Update desktop custom titlebar ticker
  const ticker = document.getElementById('titlebar-track-ticker');
  if (ticker) {
    ticker.textContent = track ? `▶ ${track.title} — ${track.artist}` : '';
  }

  // Update Electron Windows Taskbar & System Tray
  if (window.electronAPI && typeof window.electronAPI.sendPlaybackState === 'function') {
    window.electronAPI.sendPlaybackState({
      isPlaying: !!isPlaying,
      currentTrack: track || null
    });
  }

  // Native notification when track starts
  if (isPlaying && track && window.electronAPI && typeof window.electronAPI.showNotification === 'function') {
    window.electronAPI.showNotification({
      title: track.title,
      body: track.artist,
      icon: track.thumbnail || track.image || ''
    });
  }

  // Mirror playback state to the Android foreground service / MediaSession.
  if (!suppressNativeSync) {
    syncNativePlayback({ playing: !!isPlaying, track: track || state.currentTrack });
  }
}

// ============================================================================
// Native Android Playback Bridge (foreground service, MediaSession, lock screen)
// ============================================================================
let nativePlaybackActionListener = null;
let nativePlaybackStarted = false;
let nativePlaybackLastSignature = '';
let nativePlaybackPermissionRequested = false;
let lastExplicitPauseAt = 0;
let lastPauseReason = null;
let suppressNativeSync = false;
let transportSwitching = false;
let playTrackSeq = 0;

function getNativePlaybackPlugin() {
  const cap = window.Capacitor;
  if (!cap || typeof cap.isNativePlatform !== 'function' || !cap.isNativePlatform()) return null;
  const plugin = cap.Plugins && cap.Plugins.Playback;
  if (!plugin || typeof plugin.start !== 'function' || typeof plugin.update !== 'function') return null;
  return plugin;
}

// Only absolute http(s) artwork URLs can be fetched by the native service. Local
// assets live inside the WebView's virtual host and resolve to the launcher icon
// fallback in PlaybackService instead.
function resolveNativeArtworkUrl(track) {
  if (!track) return '';
  const raw = track.thumbnail || track.image || '';
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : '';
}

function ytPlayerMatchesTrack(track) {
  if (!ytPlayer || !track) return false;
  try {
    if (typeof ytPlayer.getVideoData === 'function') {
      const info = ytPlayer.getVideoData();
      if (info && info.video_id) return String(info.video_id) === String(track.id || '');
    }
  } catch (e) { /* fall back to transport flag */ }
  return true;
}

function audioMatchesTrack(track) {
  if (!audio || !track || !audio.dataset || !audio.dataset.trackId) return false;
  return audio.dataset.trackId === String(track.id || '');
}

function getPlaybackDurationSeconds(track) {
  if (!track) return 0;
  let dur = Number(track.duration);
  if (!Number.isFinite(dur) || dur <= 0) {
    if (isYTActive && ytDriverReady() && ytPlayerMatchesTrack(track) && typeof ytPlayer.getDuration === 'function') {
      try { dur = Number(ytPlayer.getDuration()); } catch (e) { dur = 0; }
    }
  }
  if ((!Number.isFinite(dur) || dur <= 0) && audioMatchesTrack(track) && Number.isFinite(audio.duration) && audio.duration > 0) {
    dur = audio.duration;
  }
  return Number.isFinite(dur) && dur > 0 ? dur : 0;
}

function getPlaybackPositionSeconds(track = state.currentTrack) {
  if (isYTActive && ytDriverReady() && ytPlayerMatchesTrack(track) && typeof ytPlayer.getCurrentTime === 'function') {
    try {
      const cur = Number(ytPlayer.getCurrentTime());
      if (Number.isFinite(cur) && cur >= 0) return cur;
    } catch (e) { /* fall through to the audio element */ }
  }
  if (audioMatchesTrack(track) && Number.isFinite(audio.currentTime) && audio.currentTime >= 0) return audio.currentTime;
  return 0;
}

function buildNativePlaybackPayload(playing, track) {
  const t = track || {};
  const durationSec = getPlaybackDurationSeconds(t);
  const positionSec = getPlaybackPositionSeconds(t);
  return {
    title: String(t.title || 'Unknown Title').slice(0, 220),
    artist: String(t.artist || 'Unknown Artist').slice(0, 220),
    album: String(t.album || 'SongBuddy Studio').slice(0, 220),
    artworkUrl: resolveNativeArtworkUrl(t),
    durationMs: Math.max(0, Math.round(durationSec * 1000)),
    positionMs: Math.max(0, Math.round(positionSec * 1000)),
    isPlaying: !!playing
  };
}

function refreshNativeNotificationIfGranted() {
  const plugin = getNativePlaybackPlugin();
  if (!plugin || typeof plugin.getStatus !== 'function') return;
  Promise.resolve(plugin.getStatus()).then((status) => {
    if (status && status.notificationPermission === true && nativePlaybackStarted) {
      nativePlaybackLastSignature = '';
      syncNativePlayback({ force: true, playing: state.isPlaying });
    }
  }).catch(() => {});
}

function ensureNativeNotificationPermission() {
  const plugin = getNativePlaybackPlugin();
  if (!plugin || typeof plugin.requestNotificationPermission !== 'function') return;
  if (nativePlaybackPermissionRequested) {
    // Already prompted once; if the user later enabled notifications in system
    // settings, refresh the service so the playback notification appears.
    refreshNativeNotificationIfGranted();
    return;
  }
  nativePlaybackPermissionRequested = true;
  const ask = () => Promise.resolve(plugin.requestNotificationPermission()).then((res) => {
    if (res && res.granted) {
      nativePlaybackLastSignature = '';
      syncNativePlayback({ force: true, playing: state.isPlaying });
    }
  });
  if (typeof plugin.getStatus === 'function') {
    Promise.resolve(plugin.getStatus()).then((status) => {
      if (status && status.notificationPermission === false) return ask();
      return null;
    }).catch(ask).catch((err) => console.warn('[Playback] Notification permission request failed:', err));
  } else {
    ask().catch((err) => console.warn('[Playback] Notification permission request failed:', err));
  }
}

// De-duplicates routine play/pause UI updates by track + playing signature so
// the native service is only touched when something actually changed.
function syncNativePlayback({ force = false, positionSec = null, playing = state.isPlaying, track = state.currentTrack } = {}) {
  const plugin = getNativePlaybackPlugin();
  if (!plugin) return;
  if (!track) {
    stopNativePlayback();
    return;
  }
  const payload = buildNativePlaybackPayload(!!playing, track);
  if (typeof positionSec === 'number' && Number.isFinite(positionSec)) {
    payload.positionMs = Math.max(0, Math.round(positionSec * 1000));
  }
  const signature = [payload.title, payload.artist, payload.album, payload.artworkUrl, payload.durationMs, payload.isPlaying ? '1' : '0'].join('|');
  if (!force && signature === nativePlaybackLastSignature) return;
  if (!nativePlaybackStarted) {
    if (!payload.isPlaying) return;
    nativePlaybackStarted = true;
    nativePlaybackLastSignature = signature;
    Promise.resolve(plugin.start(payload)).then((status) => {
      if (status && status.notificationPermission === false) {
        ensureNativeNotificationPermission();
      }
    }).catch((err) => {
      nativePlaybackStarted = false;
      nativePlaybackLastSignature = '';
      console.warn('[Playback] Native start failed:', err);
    });
    return;
  }
  nativePlaybackLastSignature = signature;
  Promise.resolve(plugin.update(payload)).catch((err) => {
    nativePlaybackLastSignature = '';
    console.warn('[Playback] Native update failed:', err);
  });
}

function stopNativePlayback() {
  const plugin = getNativePlaybackPlugin();
  nativePlaybackStarted = false;
  nativePlaybackLastSignature = '';
  if (!plugin || typeof plugin.stop !== 'function') return;
  Promise.resolve(plugin.stop({})).catch((err) => console.warn('[Playback] Native stop failed:', err));
}

async function resumePlayback(source = 'user') {
  lastPauseReason = null;
  if (!state.currentTrack) {
    if (state.featuredTracks.length > 0) {
      await playTrack(state.featuredTracks[0]);
    } else if (HERO_SLIDES[0]) {
      await playTrack(HERO_SLIDES[0]);
    }
    return;
  }
  const track = state.currentTrack;
  if (isYTActive && ytDriverReady()) {
    if (audio) {
      try { audio.pause(); audio.muted = true; } catch (e) { /* ignore */ }
    }
    let pState = -1;
    try { pState = ytPlayer.getPlayerState(); } catch (e) { pState = -1; }
    if (pState === 1 || pState === 2 || pState === 3) {
      try { ytPlayer.unMute(); ytPlayer.setVolume(state.volume * 100); ytPlayer.playVideo(); } catch (e) { console.debug('YT resume warning:', e); }
      state.isPlaying = true;
      markListeningPlaybackStart();
      updatePlayPauseIcons(true);
      startYTProgressTracker();
      return;
    }
    const cur = getPlaybackPositionSeconds();
    await playTrack(track, { startRadio: false, resumeAt: cur > 0.5 ? cur : 0 });
    return;
  }
  const hasLoadedAudio = !!(audio && audio.src && audio.src !== window.location.href
    && audio.dataset && audio.dataset.trackId === String(track.id || ''));
  if (hasLoadedAudio) {
    try {
      audio.muted = false;
      await audio.play();
      state.isPlaying = true;
      markListeningPlaybackStart();
      updatePlayPauseIcons(true);
      startYTProgressTracker();
      if (streamFallbackActive && !track.isLocal && !String(track.id || '').startsWith('local-')) {
        armStreamWatchdog(track, playTrackSeq);
      }
      return;
    } catch (err) {
      console.warn('[Playback] Resume failed; re-routing through playTrack:', err);
    }
  }
  await playTrack(track, { startRadio: false });
}

function pausePlayback(reason = 'user') {
  flushListeningStats();
  lastPauseReason = reason || 'user';
  lastExplicitPauseAt = Date.now();
  // Invalidate any in-flight playTrack/stream load so it cannot resume on its own
  // after the user paused (including pause from the notification / lock screen).
  playTrackSeq++;
  cancelPendingAutoSkip();
  clearYTFallback();
  clearStreamWatchdog();
  transportSwitching = false;
  if (isYTActive && ytPlayer && typeof ytPlayer.pauseVideo === 'function') {
    try { ytPlayer.pauseVideo(); } catch (e) { console.debug('YT pause warning:', e); }
  }
  if (audio && !audio.paused) {
    try { audio.pause(); } catch (e) { console.debug('Audio pause warning:', e); }
  }
  state.isPlaying = false;
  stopYTProgressTracker();
  if ('mediaSession' in navigator) {
    try { navigator.mediaSession.playbackState = 'paused'; } catch (e) { /* ignore */ }
  }
  updatePlayPauseIcons(false);
}

function handleNativePlaybackAction(event) {
  const payload = event && typeof event === 'object' ? event : {};
  const action = payload.action;
  const rawPos = Number(payload.positionMs);
  const positionMs = Number.isFinite(rawPos) && rawPos >= 0 ? rawPos : null;
  if (!action) return;
  switch (action) {
    case 'play':
      resumePlayback('native').catch((err) => console.warn('[Playback] Native play failed:', err));
      break;
    case 'pause':
      pausePlayback('native');
      break;
    case 'next':
      lastPauseReason = null;
      playNextTrack(true);
      break;
    case 'prev':
      lastPauseReason = null;
      playPrevTrack();
      break;
    case 'stop':
      stopCurrentPlayback({ clearTrack: false });
      break;
    case 'seek':
      if (positionMs !== null) seekPlayerTo(positionMs / 1000);
      break;
    case 'screen_off':
      if (state.screenOffPlayback) {
        if (state.isPlaying) enableBackgroundAudioSession();
      } else if (state.isPlaying) {
        pausePlayback('screen_off_off');
      }
      break;
    case 'screen_on':
      updateScreenOffUI();
      break;
    case 'noisy':
      if (state.isPlaying) {
        pausePlayback('noisy');
      } else {
        lastPauseReason = 'noisy';
        lastExplicitPauseAt = Date.now();
      }
      break;
    default:
      break;
  }
}

function setupNativePlayback() {
  if (nativePlaybackActionListener) return;
  const plugin = getNativePlaybackPlugin();
  if (!plugin || typeof plugin.addListener !== 'function') return;
  try {
    const handle = plugin.addListener('action', handleNativePlaybackAction);
    nativePlaybackActionListener = handle || true;
    if (handle && typeof handle.catch === 'function') {
      handle.catch((err) => {
        nativePlaybackActionListener = null;
        console.warn('[Playback] Native listener failed:', err);
      });
    }
  } catch (err) {
    console.warn('[Playback] Native listener setup failed:', err);
  }
}

// ============================================================================
// Built-in Fallback Catalog (offline / backend-down safety net)
// Every YouTube ID below was verified against YouTube's oEmbed endpoint, so the
// embedded player and thumbnails resolve. Used for Top Charts when /api/trending
// fails, for mobile "Popular picks" when search cannot reach the backend, and
// to top up Auto Playlist when /api/radio is unreachable.
// ============================================================================
const FALLBACK_CATALOG_ROWS = [
  ['4NRXx6U8ABQ', 'Blinding Lights', 'The Weeknd', '3:20'],
  ['34Na4j8AVgA', 'Starboy', 'The Weeknd ft. Daft Punk', '3:50'],
  ['XXYlFuWEuKI', 'Save Your Tears', 'The Weeknd', '3:35'],
  ['yzTuBuRdAyA', 'The Hills', 'The Weeknd', '4:02'],
  ['KEI4qSrkPAs', "Can't Feel My Face", 'The Weeknd', '3:35'],
  ['qFLhGq0060w', 'I Feel It Coming', 'The Weeknd ft. Daft Punk', '4:29'],
  ['M4ZoCHID9GI', 'Call Out My Name', 'The Weeknd', '3:48'],
  ['waU75jdUnYw', 'Earned It', 'The Weeknd', '4:37'],
  ['TUVcZfQe-Kw', 'Levitating', 'Dua Lipa', '3:23'],
  ['oygrmJFKYZY', "Don't Start Now", 'Dua Lipa', '3:03'],
  ['k2qgadSvNyU', 'New Rules', 'Dua Lipa', '3:29'],
  ['kTJczUoc26U', 'STAY', 'The Kid LAROI, Justin Bieber', '2:21'],
  ['tQ0yjYUFKAE', 'Peaches', 'Justin Bieber ft. Daniel Caesar, Giveon', '3:18'],
  ['fRh_vgS2dFE', 'Sorry', 'Justin Bieber', '3:20'],
  ['oyEuk8j8imI', 'Love Yourself', 'Justin Bieber', '3:53'],
  ['0-7IHOXkiV8', 'Way Down We Go', 'KALEO', '3:39'],
  ['JGwWNGJdvx8', 'Shape of You', 'Ed Sheeran', '3:53'],
  ['2Vv-BfVoq4g', 'Perfect', 'Ed Sheeran', '4:23'],
  ['nSDgHBxUbVQ', 'Photograph', 'Ed Sheeran', '4:18'],
  ['lp-EO5I60KA', 'Thinking Out Loud', 'Ed Sheeran', '4:41'],
  ['orJSJGHjBLI', 'Bad Habits', 'Ed Sheeran', '3:51'],
  ['_NGQfFCFUn4', 'Afterglow', 'Ed Sheeran', '3:05'],
  ['e-ORhEE9VVg', 'Blank Space', 'Taylor Swift', '3:52'],
  ['nfWlot6h_JM', 'Shake It Off', 'Taylor Swift', '3:39'],
  ['b1kbLwvqugk', 'Anti-Hero', 'Taylor Swift', '3:20'],
  ['ic8j13piAhQ', 'Cruel Summer', 'Taylor Swift', '2:58'],
  ['3tmd-ClpJxA', 'Look What You Made Me Do', 'Taylor Swift', '3:31'],
  ['QcIy9NiNbmo', 'Bad Blood', 'Taylor Swift', '3:31'],
  ['_f4yoKJL7IQ', 'Hits Different', 'Taylor Swift', '3:54'],
  ['Sl6en1NPTYM', 'I Can Do It With A Broken Heart', 'Taylor Swift', '3:38'],
  ['QUwxKWT6m7U', 'Back To December', 'Taylor Swift', '4:53'],
  ['ko70cExuzZM', 'The Fate of Ophelia', 'Taylor Swift', '3:46'],
  ['DyDfgMOUjCI', 'bad guy', 'Billie Eilish', '3:14'],
  ['V1Pl8CzNzCw', 'lovely', 'Billie Eilish, Khalid', '3:20'],
  ['wXhTHyIgQ_U', 'Circles', 'Post Malone', '3:35'],
  ['ApXoWvfEYVU', 'Sunflower', 'Post Malone, Swae Lee', '2:38'],
  ['E07s5ZYygMg', 'Watermelon Sugar', 'Harry Styles', '2:54'],
  ['ZmDBbnmKpqQ', 'drivers license', 'Olivia Rodrigo', '4:02'],
  ['gl1aHhXnN1k', 'thank u, next', 'Ariana Grande', '3:27'],
  ['Pkh8UtuejGw', 'Señorita', 'Shawn Mendes, Camila Cabello', '3:11'],
  ['nfs8NYg7yQM', 'Attention', 'Charlie Puth', '3:28'],
  ['rYEDA3JcQqw', 'Rolling in the Deep', 'Adele', '3:48'],
  ['hLQl3WQQoQ0', 'Someone Like You', 'Adele', '4:45'],
  ['U3ASj1L6_sY', 'Easy On Me', 'Adele', '3:44'],
  ['yKNxeF4KMsY', 'Yellow', 'Coldplay', '4:26'],
  ['dvgZkm1xWPE', 'Viva La Vida', 'Coldplay', '4:02'],
  ['1G4isv_Fylg', 'Paradise', 'Coldplay', '4:21'],
  ['7wtfhZwyrcc', 'Believer', 'Imagine Dragons', '3:24'],
  ['fKopy74weus', 'Thunder', 'Imagine Dragons', '3:07'],
  ['09R8_2nJtjg', 'Sugar', 'Maroon 5', '3:55'],
  ['SlPhMPnQ58k', 'Memories', 'Maroon 5', '3:09'],
  ['hT_nvWreIhg', 'Counting Stars', 'OneRepublic', '4:17'],
  ['ZSM3w1v-A_Y', 'Apologize', 'OneRepublic', '3:28'],
  ['LjhCEhWiKXk', 'Just The Way You Are', 'Bruno Mars', '3:40'],
  ['OPf0YbXqDm0', 'Uptown Funk', 'Mark Ronson ft. Bruno Mars', '4:30'],
  ['QGJuMBdaqIw', 'Firework', 'Katy Perry', '3:47'],
  ['CevxZvSJLk8', 'Roar', 'Katy Perry', '3:42'],
  ['lWA2pjMjpBs', 'Diamonds', 'Rihanna', '3:45'],
  ['CvBfHwUxHIk', 'Umbrella', 'Rihanna ft. Jay-Z', '4:36'],
  ['bESGLojNYSo', 'Poker Face', 'Lady Gaga', '3:56'],
  ['bo_efYhYU2A', 'Shallow', 'Lady Gaga, Bradley Cooper', '3:36'],
  ['eVTXPUF4Oz4', 'In The End', 'Linkin Park', '3:36'],
  ['kXYiU_JCYtU', 'Numb', 'Linkin Park', '3:07'],
  ['hTWKbfoikeg', 'Smells Like Teen Spirit', 'Nirvana', '5:01'],
  ['1w7OgIMMRc4', "Sweet Child O' Mine", "Guns N' Roses", '5:03'],
  ['lDK9QqIzhwk', "Livin' On A Prayer", 'Bon Jovi', '4:09'],
  ['1k8craCGpgs', "Don't Stop Believin'", 'Journey', '4:11'],
  ['fJ9rUzIMcZQ', 'Bohemian Rhapsody', 'Queen', '5:59'],
  ['BciS5krYL80', 'Hotel California', 'Eagles', '6:30'],
  ['v2AC41dglnM', 'Thunderstruck', 'AC/DC', '4:52'],
  ['W1LsRShUPtY', 'Old Time Rock & Roll', 'Bob Seger', '3:12'],
  ['BOTIIw76qiE', 'Paranoid', 'Black Sabbath', '2:48'],
  ['GCdwKhTtNNw', 'Sweater Weather', 'The Neighbourhood', '4:00'],
  ['XFkzRNyygfk', 'Creep', 'Radiohead', '3:58'],
  ['_Yhyp-_hX2s', 'Lose Yourself', 'Eminem', '5:26'],
  ['uelHwf8o7_U', 'Love The Way You Lie', 'Eminem ft. Rihanna', '4:23'],
  ['YVkUvmDQ3HY', 'Without Me', 'Eminem', '4:50'],
  ['XbGs_qK2PQA', 'Rap God', 'Eminem', '6:03'],
  ['5qm8PH4xAss', 'In Da Club', '50 Cent', '3:15'],
  ['_CL6n0FJZpk', 'Still D.R.E.', 'Dr. Dre ft. Snoop Dogg', '4:30'],
  ['tvTRZJ-4EyI', 'HUMBLE.', 'Kendrick Lamar', '2:57'],
  ['T6eK-2OQtew', 'Not Like Us', 'Kendrick Lamar', '4:34'],
  ['JQbjS0_ZfJ0', 'All The Stars', 'Kendrick Lamar, SZA', '3:55'],
  ['xpVfcZ0ZcFM', "God's Plan", 'Drake', '3:19'],
  ['uxpDa-c-4Mc', 'Hotline Bling', 'Drake', '4:27'],
  ['S-sJp1FfG7Q', 'Bad and Boujee', 'Migos ft. Lil Uzi Vert', '5:34'],
  ['6ONRf7h3Mdk', 'SICKO MODE', 'Travis Scott', '5:12'],
  ['Dst9gZkq1a8', 'goosebumps', 'Travis Scott', '4:03'],
  ['PsO6ZnUZI0g', 'Stronger', 'Kanye West', '5:11'],
  ['6vwNcNOTVzY', 'Gold Digger', 'Kanye West ft. Jamie Foxx', '3:27'],
  ['Co0tTeuUVhU', 'Heartless', 'Kanye West', '3:31'],
  ['LDZX4ooRsWs', 'Anaconda', 'Nicki Minaj', '4:20'],
  ['PEGccV-NOm8', 'Bodak Yellow', 'Cardi B', '3:43'],
  ['w2Ov5jzm3j8', 'Old Town Road', 'Lil Nas X ft. Billy Ray Cyrus', '2:37'],
  ['Umqb9KENgmk', 'Tum Hi Ho', 'Arijit Singh', '4:22'],
  ['284Ov7ysmfA', 'Channa Mereya', 'Arijit Singh', '4:49'],
  ['BddP6PYo2gs', 'Kesariya', 'Arijit Singh', '4:28'],
  ['ElZfdU54Cp8', 'Apna Bana Le', 'Arijit Singh', '4:21'],
  ['9MX-QejdVaQ', 'Chaiyya Chaiyya', 'Sukhwinder Singh', '6:50'],
  ['RlSRxyxFwXI', 'Aankhon Se Tune Kya Keh Diya', 'Kumar Sanu, Alka Yagnik', '4:00'],
  ['OGj3b6Gw1tI', 'Ore Mon Udashi', 'Arijit Singh', '4:15']
];

const FALLBACK_CATALOG = FALLBACK_CATALOG_ROWS.map(([id, title, artist, duration_formatted]) => ({
  id,
  title,
  artist,
  duration_formatted,
  thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`
}));

function getFallbackCatalog() {
  return FALLBACK_CATALOG.map((track) => ({ ...track }));
}

// Normalize free text for local catalog matching: lowercase, strip accents and
// punctuation, collapse whitespace. Letters/digits from non-Latin scripts stay
// intact so Hindi queries simply score zero locally and go to the server.
function normalizeCatalogText(value) {
  let text = String(value || '');
  try {
    text = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  } catch (e) {
    // String.prototype.normalize is missing on very old engines; fall through.
  }
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\u00c0-\u024f\u0900-\u097f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Bounded Levenshtein distance; bails out with max + 1 as soon as it is exceeded.
function boundedEditDistance(a, b, max) {
  const s = String(a || '');
  const t = String(b || '');
  if (s === t) return 0;
  if (Math.abs(s.length - t.length) > max) return max + 1;
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  let prev = new Array(t.length + 1);
  let cur = new Array(t.length + 1);
  for (let j = 0; j <= t.length; j++) prev[j] = j;
  for (let i = 1; i <= s.length; i++) {
    cur[0] = i;
    let rowMin = i;
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    const swap = prev;
    prev = cur;
    cur = swap;
  }
  return prev[t.length];
}

// Search the built-in 101-track catalog for real matches to a query. Used for
// instant typeahead results and as the offline fallback when the backend is slow
// or unreachable, so a search never dead-ends on unrelated "popular picks".
function searchFallbackCatalog(query, limit = 12) {
  const q = normalizeCatalogText(query);
  if (!q) return [];
  const tokens = q.split(' ').filter(Boolean);
  if (!tokens.length) return [];
  const maxResults = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 12;
  const scored = [];
  FALLBACK_CATALOG.forEach((track, index) => {
    const title = normalizeCatalogText(track.title);
    const artist = normalizeCatalogText(track.artist);
    const combined = `${title} ${artist}`;
    const words = combined.split(' ').filter(Boolean);
    let score = 0;
    if (title === q) score += 220;
    else if (title.startsWith(q)) score += 150;
    else if (title.includes(q)) score += 110;
    if (artist === q) score += 160;
    else if (artist.startsWith(q)) score += 110;
    else if (artist.includes(q)) score += 80;
    if (!score && tokens.length > 1 && combined.includes(q)) score += 90;

    let matchedTokens = 0;
    let fuzzyTokens = 0;
    tokens.forEach((token) => {
      if (words.some((word) => word.startsWith(token))) {
        matchedTokens += 1;
        return;
      }
      if (token.length >= 3 && combined.includes(token)) {
        matchedTokens += 1;
        return;
      }
      if (token.length >= 4 && words.some((word) => word.length >= 4 && boundedEditDistance(token, word, 1) <= 1)) {
        fuzzyTokens += 1;
      }
    });
    if (matchedTokens === tokens.length) score += 70 + tokens.length * 4;
    else if (matchedTokens > 0) score += (matchedTokens / tokens.length) * 35;
    if (fuzzyTokens > 0 && matchedTokens === 0) score += 45 + fuzzyTokens * 8;
    if (score > 0) scored.push({ track, score, index });
  });
  scored.sort((a, b) => (b.score - a.score) || (a.index - b.index));
  return scored.slice(0, maxResults).map((entry) => ({ ...entry.track }));
}

// Recent successful searches, kept in localStorage so re-typing a query paints
// results instantly and a flaky connection can still show the last good answer.
const SEARCH_CACHE_KEY = 'songbuddy_search_cache_v1';
const SEARCH_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SEARCH_CACHE_MAX = 24;

function readSearchCacheMap() {
  try {
    const raw = localStorage.getItem(SEARCH_CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const now = Date.now();
    const out = {};
    Object.keys(parsed).forEach((key) => {
      const entry = parsed[key];
      if (!entry || typeof entry !== 'object' || !Array.isArray(entry.tracks)) return;
      if (!Number.isFinite(entry.t) || now - entry.t > SEARCH_CACHE_TTL_MS) return;
      out[key] = entry;
    });
    return out;
  } catch (e) {
    return {};
  }
}

function getCachedSearchResults(query) {
  const key = normalizeCatalogText(query);
  if (!key) return [];
  const entry = readSearchCacheMap()[key];
  return entry ? entry.tracks : [];
}

function saveCachedSearchResults(query, tracks) {
  const key = normalizeCatalogText(query);
  if (!key || !Array.isArray(tracks) || !tracks.length) return;
  try {
    const map = readSearchCacheMap();
    map[key] = { t: Date.now(), tracks: tracks.slice(0, 20) };
    Object.keys(map)
      .sort((a, b) => (map[b].t || 0) - (map[a].t || 0))
      .slice(SEARCH_CACHE_MAX)
      .forEach((oldKey) => { delete map[oldKey]; });
    localStorage.setItem(SEARCH_CACHE_KEY, JSON.stringify(map));
  } catch (e) {
    // Quota or private mode: the cache is optional.
  }
}

// ============================================================================
// Curated Data: Hero Slides, Top Artists & Initial Charts
// ============================================================================
const HERO_SLIDES = [
  {
    id: "kTJczUoc26U",
    title: "STAY",
    artist: "The Kid LAROI, Justin Bieber",
    plays: "63 Million Plays",
    tag: "Trending New Hits",
    image: "https://i.ytimg.com/vi/kTJczUoc26U/hqdefault.jpg",
    thumbnail: "https://i.ytimg.com/vi/kTJczUoc26U/hqdefault.jpg",
    duration_formatted: "2:21"
  },
  {
    id: "4NRXx6U8ABQ",
    title: "Blinding Lights",
    artist: "The Weeknd",
    plays: "95 Million Plays",
    tag: "Global Viral Top 1",
    image: "/assets/artists/the_weeknd.jpg",
    thumbnail: "https://i.ytimg.com/vi/4NRXx6U8ABQ/hqdefault.jpg",
    duration_formatted: "3:20"
  },
  {
    id: "TUVcZfQe-Kw",
    title: "Levitating",
    artist: "Dua Lipa",
    plays: "78 Million Plays",
    tag: "Retro Pop Anthem",
    image: "/assets/artists/dua_lipa.jpg",
    thumbnail: "https://i.ytimg.com/vi/TUVcZfQe-Kw/hqdefault.jpg",
    duration_formatted: "3:23"
  },
  {
    id: "0-7IHOXkiV8",
    title: "Way Down We Go",
    artist: "KALEO",
    plays: "84 Million Plays",
    tag: "Alt-Rock Anthem",
    image: "https://i.ytimg.com/vi/0-7IHOXkiV8/hqdefault.jpg",
    thumbnail: "https://i.ytimg.com/vi/0-7IHOXkiV8/hqdefault.jpg",
    duration_formatted: "3:39"
  }
];

const TOP_ARTISTS = [
  {
    name: "Travis Scott",
    plays: "44M Plays",
    avatar: "/assets/artists/travis_scott.jpg",
    search: "Travis Scott popular hits"
  },
  {
    name: "Billie Eilish",
    plays: "203M Plays",
    avatar: "/assets/artists/billie_eilish.jpg",
    search: "Billie Eilish hits"
  },
  {
    name: "The Weeknd",
    plays: "60M Plays",
    avatar: "/assets/artists/the_weeknd.jpg",
    search: "The Weeknd hits"
  },
  {
    name: "Kanye West",
    plays: "15M Plays",
    avatar: "/assets/artists/kanye_west.jpg",
    search: "Kanye West songs"
  },
  {
    name: "Nicki Minaj",
    plays: "100M Plays",
    avatar: "/assets/artists/nicki_minaj.jpg",
    search: "Nicki Minaj hits"
  },
  {
    name: "Dua Lipa",
    plays: "100M Plays",
    avatar: "/assets/artists/dua_lipa.jpg",
    search: "Dua Lipa popular songs"
  }
];

// Helper to safely get element
const $ = (id) => document.getElementById(id);

// Audio Engine Instance
let audio = null;
let ytPlayer = null;
let ytReady = false;
let isYTActive = false;
let pendingYTTrack = null;
let ytProgressInterval = null;
// True while the backend stream is the chosen transport, so a stream error does
// not bounce the track back to a YouTube frame that already failed.
let streamFallbackActive = false;
let streamStartWatchdog = null;
// Transport that produced the audio element's current source: 'direct' (native
// on-device googlevideo URL), 'backend' (/api/stream), 'secondary-direct'
// (opt-in fallback CDN URL) or 'secondary-proxy' (/api/secondary/stream);
// '' means none/local. activeStreamDirectRetried remembers whether the one
// fresh direct re-resolve has already been spent for this load so errors and
// the watchdog never loop. activeStreamSecondaryStage tracks which opt-in
// fallback stage ('direct' or 'proxy') is active so it gets at most one try.
let activeStreamTransport = '';
let activeStreamDirectRetried = false;
let activeStreamSecondaryStage = '';
let activeStreamAttempt = 1;
const STREAM_QUALITY = 'high';

// Silences both playback engines before a new track starts. Only one engine may
// ever be audible: the inactive one is paused, muted and (for <audio>) unloaded
// so a stale stream or YouTube frame cannot bleed over the active track.
function haltAllEngines({ keepAudio = false } = {}) {
  if (audio) {
    try { audio.pause(); } catch (e) { console.debug('Audio pause warning:', e); }
    try { audio.muted = true; } catch (e) { /* ignore */ }
    if (!keepAudio) {
      try {
        if (audio.getAttribute('src')) {
          audio.removeAttribute('src');
          audio.load();
        }
      } catch (e) { console.debug('Audio unload warning:', e); }
      try { delete audio.dataset.trackId; } catch (e) { /* ignore */ }
      activeStreamTransport = '';
      activeStreamDirectRetried = false;
      activeStreamSecondaryStage = '';
      activeStreamAttempt = 1;
    }
  }
  if (ytPlayer) {
    try { if (typeof ytPlayer.mute === 'function') ytPlayer.mute(); } catch (e) { /* ignore */ }
    try { if (typeof ytPlayer.pauseVideo === 'function') ytPlayer.pauseVideo(); } catch (e) { /* ignore */ }
  }
}

function clearStreamWatchdog() {
  if (streamStartWatchdog) {
    clearTimeout(streamStartWatchdog);
    streamStartWatchdog = null;
  }
}

// Native direct-stream bridge (public/direct-stream.js). On the Android shell
// audio is resolved on-device and played straight from the googlevideo CDN; on
// the web, or whenever resolution fails, playback uses the backend /api/stream.
function getDirectStreamApi() {
  try {
    const api = (typeof window !== 'undefined') ? window.SBDirectStream : null;
    return (api && typeof api.resolve === 'function') ? api : null;
  } catch (e) {
    return null;
  }
}

// True only for YouTube-backed tracks on a native shell that have no
// authoritative local/external stream URL of their own. Local files (blob:/
// local- ids), imported external URLs and non-YouTube ids are never redirected.
function isDirectStreamCandidate(track) {
  if (!track || !track.id || track.isLocal) return false;
  const id = String(track.id);
  if (id.startsWith('local-') || id.startsWith('url-') || id.startsWith('online-query-')) return false;
  const raw = track.streamUrl ? String(track.streamUrl).trim() : '';
  if (raw) {
    if (raw.startsWith('blob:') || raw.startsWith('data:') || raw.startsWith('file:')) return false;
    // Backend /api/stream URLs are replaced by direct CDN playback on native;
    // any other URL is a real external stream and stays authoritative.
    if (!raw.includes('/api/stream')) return false;
  }
  const api = getDirectStreamApi();
  if (!api || typeof api.isNative !== 'function' || !api.isNative()) return false;
  if (typeof api.isAllowedVideoId === 'function') return api.isAllowedVideoId(id);
  return isValidYouTubeId(id);
}

// Resolves a direct googlevideo URL on-device (native only). `refresh: true`
// invalidates the cached URL and visitor identity first so a 403/expired URL
// gets a brand-new resolve. Never throws; returns the result object or null.
async function resolveDirectStreamUrl(track, { refresh = false } = {}) {
  const api = getDirectStreamApi();
  if (!api) return null;
  const id = String((track && track.id) || '');
  try {
    if (refresh && typeof api.invalidate === 'function') {
      try { api.invalidate(id, STREAM_QUALITY); } catch (invalidateErr) { console.debug('DirectStream invalidate warning:', invalidateErr); }
    }
    const result = await api.resolve(id, STREAM_QUALITY);
    if (!result || typeof result.stream_url !== 'string' || !result.stream_url) return null;
    if (!/^https?:\/\//i.test(result.stream_url)) return null;
    return result;
  } catch (e) {
    console.debug('DirectStream resolve warning:', e);
    return null;
  }
}

// Opt-in secondary playback bridge (public/secondary-playback.js). It is only
// consulted after the primary direct + backend ladder fails, and stays dark
// unless the server reports the feature enabled. Missing module = fail open.
function getSecondaryPlaybackApi() {
  try {
    const api = (typeof window !== 'undefined') ? window.SBSecondaryPlayback : null;
    return (api && typeof api.resolve === 'function' && typeof api.shouldTriggerFallback === 'function') ? api : null;
  } catch (e) {
    return null;
  }
}

// True only for YouTube-backed tracks with no authoritative local/external
// stream URL of their own — the same boundary as direct-stream candidates.
function isSecondaryCandidate(track) {
  if (!track || !track.id || track.isLocal) return false;
  const id = String(track.id);
  if (id.startsWith('local-') || id.startsWith('url-') || id.startsWith('online-query-')) return false;
  const raw = track.streamUrl ? String(track.streamUrl).trim() : '';
  if (raw) {
    if (raw.startsWith('blob:') || raw.startsWith('data:') || raw.startsWith('file:')) return false;
    if (!raw.includes('/api/stream')) return false;
  }
  const api = getSecondaryPlaybackApi();
  if (!api) return false;
  if (typeof api.isAllowedVideoId === 'function') return api.isAllowedVideoId(id);
  return isValidYouTubeId(id);
}

// Resolves a secondary stream URL: native on-device multi-client InnerTube
// first, then the backend JSON resolver. Never uses the proxy URL and never
// throws; returns the result object or null.
async function resolveSecondaryStreamUrl(track, { refresh = false } = {}) {
  const api = getSecondaryPlaybackApi();
  if (!api || !isSecondaryCandidate(track)) return null;
  const id = String((track && track.id) || '');
  try {
    if (refresh && typeof api.invalidate === 'function') {
      try { api.invalidate(id, STREAM_QUALITY); } catch (invalidateErr) { console.debug('SecondaryPlayback invalidate warning:', invalidateErr); }
    }
    const result = await api.resolve(id, STREAM_QUALITY);
    if (!result || typeof result.stream_url !== 'string' || !result.stream_url) return null;
    if (!/^https?:\/\//i.test(result.stream_url)) return null;
    return result;
  } catch (e) {
    console.debug('SecondaryPlayback resolve warning:', e);
    return null;
  }
}

// Backend proxy URL for the single last-resort secondary attempt. Skipped when
// the capability probe already reported the feature disabled (404).
function buildSecondaryProxyUrl(track, attempt = 1) {
  const api = getSecondaryPlaybackApi();
  if (!api || typeof api.buildProxyUrl !== 'function' || !isSecondaryCandidate(track)) return '';
  try {
    if (typeof api.isEnabledCached === 'function' && api.isEnabledCached() === false) return '';
    const url = api.buildProxyUrl(String(track.id), STREAM_QUALITY, attempt);
    return (typeof url === 'string' && url) ? url : '';
  } catch (e) {
    console.debug('SecondaryPlayback proxy URL warning:', e);
    return '';
  }
}

// Warms the URL cache for the next track using resolution only (never the
// proxy). Only runs once the opt-in feature is known enabled or after a track
// actually needed the secondary transport, so disabled installs see no probes.
function prewarmSecondaryTrackStream(track) {
  if (!track || !track.id) return;
  const api = getSecondaryPlaybackApi();
  if (!api || typeof api.prefetch !== 'function' || !isSecondaryCandidate(track)) return;
  let enabled = null;
  try {
    enabled = typeof api.isEnabledCached === 'function' ? api.isEnabledCached() : null;
  } catch (e) {
    enabled = null;
  }
  const onSecondary = activeStreamTransport === 'secondary-direct' || activeStreamTransport === 'secondary-proxy';
  if (!onSecondary && enabled !== true) return;
  try {
    const pending = api.prefetch(String(track.id), STREAM_QUALITY);
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch (e) {
    console.debug('SecondaryPlayback prewarm warning:', e);
  }
}

function buildStreamUrl(track, attempt = 1) {
  let url;
  if (track && track.streamUrl && !String(track.streamUrl).startsWith('blob:')) {
    url = String(track.streamUrl);
  } else {
    url = apiUrl(`/api/stream?id=${encodeURIComponent(track.id)}&quality=${STREAM_QUALITY}`);
  }
  if (url.includes('/api/stream') && !/[?&]quality=/.test(url)) {
    url += (url.includes('?') ? '&' : '?') + `quality=${STREAM_QUALITY}`;
  }
  if (attempt > 1) {
    url += (url.includes('?') ? '&' : '?') + `_retry=${attempt}`;
  }
  return url;
}

function isValidYouTubeId(id) {
  return /^[A-Za-z0-9_-]{6,20}$/.test(String(id || ''));
}

// Ask the backend to download the complete validated file into its disk cache so
// the active track starts instantly and the next track is ready before it ends.
function prewarmTrackStream(track) {
  if (!track || !track.id || track.isLocal) return;
  const id = String(track.id);
  if (!isValidYouTubeId(id)) return;
  // Native shells pre-resolve (or reuse the cached) direct CDN URL on-device;
  // the backend prewarm/refresh endpoints are never called for native playback.
  const directApi = getDirectStreamApi();
  if (directApi && typeof directApi.isNative === 'function' && directApi.isNative()) {
    if (isDirectStreamCandidate(track) && typeof directApi.prefetch === 'function') {
      try {
        const pending = directApi.prefetch(id, STREAM_QUALITY);
        if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      } catch (e) {
        console.debug('Direct prewarm warning:', e);
      }
    }
    return;
  }
  try {
    fetch(apiUrl(`/api/stream/prewarm?id=${encodeURIComponent(id)}&quality=${STREAM_QUALITY}`), { method: 'GET' }).catch(() => {});
  } catch (e) {
    console.debug('Prewarm request warning:', e);
  }
}

function peekNextTrack(current) {
  if (Array.isArray(state.queue) && state.queue.length > 0) {
    return state.queue[0];
  }
  const rq = Array.isArray(state.radioQueue) ? state.radioQueue : [];
  for (const cand of rq) {
    if (!cand || !cand.id) continue;
    if (current && String(cand.id) === String(current.id)) continue;
    if (typeof isTrackRecentlyPlayed === 'function' && isTrackRecentlyPlayed(cand)) continue;
    return cand;
  }
  return null;
}

function prewarmNextTrackStream(track) {
  const next = peekNextTrack(track);
  if (next) {
    prewarmTrackStream(next);
    prewarmSecondaryTrackStream(next);
  }
  prefetchNextTrackLyrics(track);
}

// Auto-skip guard: when a track cannot be played on either transport (for
// example /api/stream returning 502 from the hosted backend), advance to the
// next track after a short pause instead of stalling. Three consecutive failed
// tracks stop playback with an honest message rather than burning the queue.
let consecutivePlaybackFailures = 0;
let streamAutoSkipTimer = null;
let lastFailedTrackKey = null;
let lastFailedAt = 0;

function resetPlaybackFailures() {
  consecutivePlaybackFailures = 0;
  lastFailedTrackKey = null;
  lastFailedAt = 0;
  if (streamAutoSkipTimer) {
    clearTimeout(streamAutoSkipTimer);
    streamAutoSkipTimer = null;
  }
}

function cancelPendingAutoSkip() {
  if (streamAutoSkipTimer) {
    clearTimeout(streamAutoSkipTimer);
    streamAutoSkipTimer = null;
  }
}

function scheduleAutoSkipAfterFailure() {
  const track = state.currentTrack;
  const key = track && track.id ? String(track.id) : '';
  const now = Date.now();
  // A failed audio source surfaces twice (play() rejection + error event);
  // count it once.
  if (key && key === lastFailedTrackKey && now - lastFailedAt < 2000) {
    return;
  }
  lastFailedTrackKey = key;
  lastFailedAt = now;
  consecutivePlaybackFailures += 1;
  cancelPendingAutoSkip();
  if (consecutivePlaybackFailures >= 3) {
    state.isPlaying = false;
    updatePlayPauseIcons(false);
    showToastNotification('Could not play 3 tracks in a row. Check your connection or Server Connection settings.', 4200);
    return;
  }
  showToastNotification('Could not play this track — skipping to the next one...', 2200);
  streamAutoSkipTimer = setTimeout(() => {
    streamAutoSkipTimer = null;
    if (!state.currentTrack) return;
    playNextTrack(true);
  }, 1200);
}

// YouTube Official Player Audio Driver (100% Genuine Songs, No IP Blocks, Zero Buffer Lag)
let ytApiScriptRequested = false;
let ytPlaybackRequested = false;
let ytDriverWaiters = [];
let ytDriverNeedsReset = false;

function resolveYtDriverWaiters(ready) {
  const waiters = ytDriverWaiters;
  ytDriverWaiters = [];
  for (const done of waiters) {
    try { done(!!ready); } catch (err) { console.debug('YT waiter warning:', err); }
  }
}

// A YT.Player constructed while the embed network was blocked stays a stub
// (no loadVideoById). Reset that stub so the next attempt gets a fresh iframe.
function resetYouTubeDriverStub() {
  if (!ytPlayer || ytDriverReady()) return;
  try {
    if (typeof ytPlayer.destroy === 'function') ytPlayer.destroy();
  } catch (err) { console.debug('YT stub destroy warning:', err); }
  ytPlayer = null;
  ytReady = false;
  isYTActive = false;
  const playerEl = $('yt-audio-player');
  if (playerEl) {
    const fresh = document.createElement('div');
    fresh.id = 'yt-audio-player';
    try {
      playerEl.replaceWith(fresh);
    } catch (err) {
      playerEl.innerHTML = '';
    }
  }
}

function ensureYouTubeApiScript() {
  if (window.YT && window.YT.Player) return;
  if (ytApiScriptRequested) return;
  ytApiScriptRequested = true;
  try {
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.async = true;
    script.dataset.songbuddyYtApi = '1';
    script.onerror = () => {
      ytApiScriptRequested = false;
      try { script.remove(); } catch (err) { console.debug('YT script remove warning:', err); }
      console.warn('[Playback] YouTube IFrame API script failed to load.');
      resolveYtDriverWaiters(false);
    };
    document.head.appendChild(script);
  } catch (err) {
    ytApiScriptRequested = false;
    console.warn('[Playback] YouTube IFrame API injection failed:', err);
    resolveYtDriverWaiters(false);
  }
}

// Loads the YouTube IFrame API on demand and waits (bounded) for a usable
// player driver. Startup never waits on third-party scripts; playTrack awaits
// this only when a YouTube-backed track is actually requested. A warm-up call
// may resolve false without failing a real playback attempt.
function ensureYouTubeDriver(timeoutMs = 4500, { warmup = false } = {}) {
  if (!warmup) ytPlaybackRequested = true;
  if (ytDriverReady()) return Promise.resolve(true);
  if (ytPlayer && ytDriverNeedsReset) {
    resetYouTubeDriverStub();
    ytDriverNeedsReset = false;
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(!!ok && ytDriverReady());
    };
    const timer = setTimeout(() => {
      if (!ytDriverReady()) ytDriverNeedsReset = true;
      if (!warmup) console.info('[Playback] YouTube driver did not become ready in time.');
      done(false);
    }, Math.max(500, timeoutMs));
    ytDriverWaiters.push(done);
    ensureYouTubeApiScript();
    if (window.YT && window.YT.Player && ytPlaybackRequested) {
      initYouTubeAudioDriver();
    }
  });
}

function scheduleYouTubeWarmup() {
  // Warm only the small IFrame API script; do not construct YT.Player (and its
  // iframe/decoder pipeline) until a track is actually requested. Constructing
  // it at idle kept a full YouTube embed alive on the home screen.
  const run = () => {
    if (document.visibilityState === 'hidden') return;
    if (navigator.onLine === false) return;
    if (window.YT && window.YT.Player) return;
    ensureYouTubeApiScript();
  };
  if ('requestIdleCallback' in window) {
    requestIdleCallback(() => setTimeout(run, 900), { timeout: 2500 });
  } else {
    setTimeout(run, 900);
  }
}

function scheduleDeferredWebFonts() {
  if (document.getElementById('songbuddy-webfonts')) return;
  const inject = () => {
    if (document.getElementById('songbuddy-webfonts')) return;
    try {
      const preconnect = document.createElement('link');
      preconnect.rel = 'preconnect';
      preconnect.href = 'https://fonts.googleapis.com';
      const preconnectStatic = document.createElement('link');
      preconnectStatic.rel = 'preconnect';
      preconnectStatic.href = 'https://fonts.gstatic.com';
      preconnectStatic.crossOrigin = 'anonymous';
      const sheet = document.createElement('link');
      sheet.id = 'songbuddy-webfonts';
      sheet.rel = 'stylesheet';
      sheet.href = 'https://fonts.googleapis.com/css2?family=Syne:wght@700;800&family=Space+Grotesk:wght@500;700&family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=Inter:wght@400;500;600;700&display=swap';
      sheet.media = 'print';
      sheet.onload = () => { sheet.media = 'all'; };
      document.head.append(preconnect, preconnectStatic, sheet);
      setTimeout(() => { sheet.media = 'all'; }, 3000);
    } catch (err) {
      console.debug('Deferred webfont injection warning:', err);
    }
  };
  if ('requestIdleCallback' in window) {
    requestIdleCallback(inject, { timeout: 3000 });
  } else {
    setTimeout(inject, 1200);
  }
}

function initYouTubeAudioDriver() {
  // One player instance per page. If the embed never handshakes, the instance
  // stays a stub and playback routes through /api/stream instead.
  if (ytPlayer) return;
  if (!window.YT || !window.YT.Player) return;

  const playerEl = $('yt-audio-player');
  if (!playerEl) return;

  try {
    ytPlayer = new YT.Player('yt-audio-player', {
      height: '100%',
      width: '100%',
      playerVars: {
        autoplay: 1,
        controls: 1,
        disablekb: 0,
        fs: 1,
        playsinline: 1,
        rel: 0,
        modestbranding: 1,
        origin: window.location.origin
      },
      events: {
        onReady: onYTPlayerReady,
        onStateChange: onYTPlayerStateChange,
        onError: onYTPlayerError
      }
    });
  } catch (err) {
    console.warn('[YT.Player init warning]:', err);
    resolveYtDriverWaiters(false);
  }
}
window.initYouTubeAudioDriver = initYouTubeAudioDriver;
window.onYouTubeIframeAPIReady = function() {
  window.__ytApiReadyFired = true;
  if (ytPlaybackRequested) initYouTubeAudioDriver();
};
if ((window.__ytApiReadyFired || (window.YT && window.YT.Player)) && ytPlaybackRequested) {
  initYouTubeAudioDriver();
}

function onYTPlayerReady() {
  ytReady = true;
  ytDriverNeedsReset = false;
  resolveYtDriverWaiters(true);
  if (ytPlayer && typeof ytPlayer.setVolume === 'function') {
    ytPlayer.setVolume(state.volume * 100);
  }
  const iframe = document.querySelector('#yt-player-wrapper iframe');
  if (iframe) {
    iframe.setAttribute('allow', 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share');
    iframe.setAttribute('allowfullscreen', 'true');
  }
  if (pendingYTTrack) {
    const t = pendingYTTrack;
    pendingYTTrack = null;
    playTrack(t, { startRadio: false, resumeAt: t._resumeAt || 0 });
  }
}

function onYTPlayerStateChange(event) {
  // 1 = PLAYING, 2 = PAUSED, 0 = ENDED, 3 = BUFFERING
  // A frame that was already abandoned can still emit events; ignoring them
  // keeps it from advancing the queue or overwriting stream progress.
  if (streamFallbackActive || !isYTActive) return;
  if (event.data === 1) {
    lastPauseReason = null;
    state.isPlaying = true;
    markListeningPlaybackStart();
    updatePlayPauseIcons(true);
    syncNativePlayback({ force: true, playing: true });
    startYTProgressTracker();
    clearYTFallback();
    resetPlaybackFailures();
    enableBackgroundAudioSession();
    if (state.currentTrack) updateMediaSession(state.currentTrack);
  } else if (event.data === 2) {
    // If paused because screen was locked / turned off, and screen-off playback is enabled:
    // A pause requested by the user, the notification, a disconnected headset, or
    // the screen-off toggle being OFF sets the pause-reason guard so this handler
    // never auto-resumes it.
    const explicitPauseRecently = !!lastPauseReason && (Date.now() - lastExplicitPauseAt < 2500);
    if (document.hidden && state.isPlaying && state.screenOffPlayback && !explicitPauseRecently) {
      console.log('[SongBuddy] Screen turned off. Keeping audio active in background...');
      enableBackgroundAudioSession();
      if (isYTActive && ytPlayer && typeof ytPlayer.playVideo === 'function') {
        setTimeout(() => {
          if (isYTActive && state.isPlaying && !(lastPauseReason && (Date.now() - lastExplicitPauseAt < 2500))) {
            try { ytPlayer.playVideo(); } catch (e) { console.debug('Playback trigger error:', e); }
          }
        }, 80);
      }
      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'playing';
      }
      return;
    }
    flushListeningStats();
    state.isPlaying = false;
    updatePlayPauseIcons(false);
    stopYTProgressTracker();
    stopBackgroundAudioSession();
    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = 'paused';
    }
  } else if (event.data === 0) {
    flushListeningStats();
    stopYTProgressTracker();
    // stopVideo() during an explicit stop/pause also reports state 0; only a
    // natural end while still playing should advance the queue.
    if (!state.isPlaying) return;
    if (consumeEndOfTrackSleepTimer()) return;
    if (state.isRepeat) {
      resetListeningPlaySession();
      if (ytPlayer && typeof ytPlayer.seekTo === 'function') {
        ytPlayer.seekTo(0, true);
        ytPlayer.playVideo();
      }
    } else {
      playNextTrack(false);
    }
  }
}

function onYTPlayerError(e) {
  console.warn('[YouTube Player Error]:', e && e.data, e);
  // 2, 5, 100, 101 and 150 all mean the same thing for this app: the frame will
  // not deliver this track. The YouTube frame is only engaged after the backend
  // stream already failed, so one more dead transport means skipping ahead
  // (capped by consecutivePlaybackFailures) instead of looping between engines.
  if (!isYTActive || streamFallbackActive || !state.currentTrack || !state.isPlaying) return;
  stopYTProgressTracker();
  updatePlayPauseIcons(false);
  state.isPlaying = false;
  scheduleAutoSkipAfterFailure();
}

function updateProgressUI(cur, dur) {
  if ($('scrub-current-time')) $('scrub-current-time').textContent = formatTime(cur);
  if ($('cinema-current-time')) $('cinema-current-time').textContent = formatTime(cur);
  if (!isNaN(dur) && dur > 0) {
    if ($('scrub-total-time')) $('scrub-total-time').textContent = formatTime(dur);
    if ($('cinema-total-time')) $('cinema-total-time').textContent = formatTime(dur);
    const pct = (cur / dur) * 100;
    if ($('scrubber-played-bar')) $('scrubber-played-bar').style.width = `${pct}%`;
    const mobProg = $('mobile-mini-progress');
    if (mobProg) mobProg.style.width = `${pct}%`;
    const cinFill = $('cinema-scrubber-fill');
    if (cinFill) cinFill.style.width = `${pct}%`;
  }
  updateLyricsSync(cur);
  syncMediaSessionPosition(cur, dur);
  if (state.isPlaying && state.currentTrack && Date.now() - lastPlaybackSnapshotAt >= 5000) {
    lastPlaybackSnapshotAt = Date.now();
    saveNowPlayingToStorage(cur);
    saveRadioQueueToStorage();
  }
}

// Unified 100 ms playback/lyrics sync loop. Drives the progress bar, lyric line
// and word-level highlighting from whichever engine is actually active.
function startYTProgressTracker() {
  stopYTProgressTracker();
  ytProgressInterval = setInterval(() => {
    if (!state.isPlaying) return;
    if (isYTActive) {
      if (!ytPlayer || typeof ytPlayer.getCurrentTime !== 'function') return;
      const cur = Number(ytPlayer.getCurrentTime ? ytPlayer.getCurrentTime() : 0) || 0;
      let dur = typeof ytPlayer.getDuration === 'function' ? Number(ytPlayer.getDuration()) || 0 : 0;
      if (!dur) dur = getPlaybackDurationSeconds(state.currentTrack);
      updateProgressUI(cur, dur);
      return;
    }
    if (audio && audioMatchesTrack(state.currentTrack)) {
      const cur = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
      const dur = (Number.isFinite(audio.duration) && audio.duration > 0)
        ? audio.duration
        : getPlaybackDurationSeconds(state.currentTrack);
      updateProgressUI(cur, dur);
    }
  }, 100);
}

function stopYTProgressTracker() {
  if (ytProgressInterval) {
    clearInterval(ytProgressInterval);
    ytProgressInterval = null;
  }
}

// The YouTube frame only exposes video controls once its embed has actually
// loaded. A constructed-but-stubbed player is truthy yet lacks loadVideoById,
// so every `typeof x === 'function'` guard has to be checked together.
function ytDriverReady() {
  return !!(ytPlayer
    && typeof ytPlayer.loadVideoById === 'function'
    && typeof ytPlayer.playVideo === 'function'
    && typeof ytPlayer.getPlayerState === 'function');
}

let ytFallbackTimer = null;

function clearYTFallback() {
  if (ytFallbackTimer) {
    clearTimeout(ytFallbackTimer);
    ytFallbackTimer = null;
  }
}

// Watchdog: the embed can sit in BUFFERING forever when its network requests
// are blocked. Only playback progress proves the frame is alive, so compare the
// reported position against the value seen when playback was requested.
function armYTFallback(track, resumeAt) {
  clearYTFallback();
  const baseTime = (ytPlayer && typeof ytPlayer.getCurrentTime === 'function')
    ? (ytPlayer.getCurrentTime() || 0)
    : 0;
  ytFallbackTimer = setTimeout(() => {
    ytFallbackTimer = null;
    if (!isYTActive || !state.currentTrack || state.currentTrack.id !== track.id || !state.isPlaying) return;
    const frameTime = (ytPlayer && typeof ytPlayer.getCurrentTime === 'function')
      ? (ytPlayer.getCurrentTime() || 0)
      : 0;
    if (frameTime > baseTime + 0.5) return;
    console.info('[Playback] YouTube fallback frame made no progress; skipping.');
    stopYTProgressTracker();
    updatePlayPauseIcons(false);
    state.isPlaying = false;
    scheduleAutoSkipAfterFailure();
  }, 9000);
}

// Stream watchdog: a stalled backend relay (no bytes/decoder progress) must not
// leave the player stuck. It re-arms every 10 s so stalls later in the track are
// caught too, and any position change counts as progress — a backward seek (e.g.
// tapping an earlier lyric line) must never look like a stalled start.
function armStreamWatchdog(track, requestId) {
  clearStreamWatchdog();
  const baseTime = audio && Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  streamStartWatchdog = setTimeout(() => {
    streamStartWatchdog = null;
    if (requestId !== playTrackSeq || isYTActive || !state.isPlaying || !streamFallbackActive) return;
    if (!state.currentTrack || String(state.currentTrack.id) !== String(track.id)) return;
    if (!audio || !audioMatchesTrack(track)) return;
    const nowTime = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    if (Math.abs(nowTime - baseTime) > 0.25) {
      armStreamWatchdog(track, requestId);
      return;
    }
    console.info('[Playback] Stream made no progress; trying the next transport.');
    handleStreamFailure(track, nowTime > 0.5 ? nowTime : 0, {
      requestId,
      attempt: activeStreamTransport === 'direct' ? 1 : 2,
      transport: activeStreamTransport,
      directRetried: activeStreamDirectRetried,
      secondaryStage: activeStreamSecondaryStage,
      reason: 'watchdog_stall'
    });
  }, 10000);
}

// Terminal stage of the transport ladder: use the YouTube iframe as a last
// resort, then auto-skip (capped).
async function fallThroughToYouTube(track, resumeAt, requestId) {
  if (requestId !== playTrackSeq) return false;
  streamFallbackActive = false;
  try { if (audio) audio.pause(); } catch (e) { /* ignore */ }
  let ready = ytDriverReady();
  if (!ready && isValidYouTubeId(track.id)) {
    try { await ensureYouTubeDriver(4500); } catch (e) { console.debug('YouTube driver wait warning:', e); }
    if (requestId !== playTrackSeq) return false;
    ready = ytDriverReady();
  }
  if (ready && startYouTubeFallback(track, resumeAt, requestId)) return true;
  updatePlayPauseIcons(false);
  state.isPlaying = false;
  scheduleAutoSkipAfterFailure();
  return false;
}

// Secondary fallback stage. A failed secondary direct stream gets one backend
// proxy attempt; a failed proxy falls through to the YouTube iframe ladder.
function handleSecondaryStreamFailure(track, resumeAt, {
  requestId,
  attempt,
  transport,
  secondaryStage,
  reason
}) {
  if (requestId !== playTrackSeq || !state.isPlaying || !track || !track.id) return false;
  const stage = secondaryStage || (transport === 'secondary-direct' ? 'direct' : 'proxy');
  if (stage === 'direct') {
    const proxyUrl = buildSecondaryProxyUrl(track, attempt);
    if (proxyUrl) {
      console.info(`[Playback] Secondary direct stream ${reason}; trying the backend proxy once.`);
      return playViaAudioStream(track, resumeAt, {
        requestId,
        attempt,
        direct: false,
        directRetried: true,
        secondaryStage: 'proxy',
        reason: `${reason}_secondary_proxy`
      });
    }
  }
  return fallThroughToYouTube(track, resumeAt, requestId);
}

// Returns true only when the failed primary load qualifies for secondary
// fallback (502/503/504, timeout, ORB/blocked, media format error), the track
// is eligible, and the opt-in capability probe says enabled. Never throws.
async function shouldAttemptSecondaryFallback(track, { requestId, error, mediaErrorCode, reason }) {
  if (!isSecondaryCandidate(track)) return false;
  const api = getSecondaryPlaybackApi();
  if (!api) return false;
  let trigger = false;
  try {
    trigger = api.shouldTriggerFallback({
      error: error || null,
      reason: reason || '',
      mediaErrorCode: (mediaErrorCode != null) ? mediaErrorCode : undefined
    });
  } catch (e) {
    trigger = false;
  }
  if (!trigger) return false;
  let enabled = false;
  try {
    enabled = await api.isEnabled();
  } catch (e) {
    enabled = false;
  }
  if (!enabled) return false;
  return requestId === playTrackSeq && state.isPlaying;
}

// Stage 2 of the transport ladder: a stream attempt failed or stalled.
//  - Secondary direct failed: one secondary proxy attempt, then YouTube.
//  - Secondary proxy failed: fall through to the YouTube iframe ladder.
//  - Direct native stream failed: invalidate + resolve fresh once, resume near
//    the same position, then fall through to the backend ladder below.
//  - Backend attempt 1 failed: retry /api/stream once (attempt 2, _retry=2).
//  - Backend attempt 2 failed: opt-in secondary fallback when enabled and the
//    failure qualifies; otherwise the YouTube iframe then auto-skip (capped).
async function handleStreamFailure(track, resumeAt, {
  requestId = playTrackSeq,
  attempt = 1,
  transport = '',
  direct = null,
  directRetried = false,
  secondaryStage = '',
  error = null,
  mediaErrorCode = null,
  reason = 'failure'
} = {}) {
  if (requestId !== playTrackSeq || !state.isPlaying || !track || !track.id) return false;
  clearStreamWatchdog();
  if (transport === 'secondary-direct' || transport === 'secondary-proxy' || secondaryStage) {
    return handleSecondaryStreamFailure(track, resumeAt, {
      requestId,
      attempt,
      transport,
      secondaryStage,
      reason
    });
  }
  const directFailed = transport === 'direct' || direct === true;
  if (directFailed && !directRetried) {
    console.info(`[Playback] Direct stream ${reason}; re-resolving once.`);
    return playViaAudioStream(track, resumeAt, {
      requestId,
      attempt,
      direct: true,
      directRefresh: true,
      directRetried: true,
      reason: `${reason}_direct_retry`
    });
  }
  if (attempt < 2) {
    return playViaAudioStream(track, resumeAt, {
      requestId,
      attempt: attempt + 1,
      direct: false,
      directRetried: true,
      reason: `${reason}_backend_retry`
    });
  }
  if (await shouldAttemptSecondaryFallback(track, { requestId, error, mediaErrorCode, reason })) {
    console.info(`[Playback] Primary stream ${reason}; trying opt-in secondary playback.`);
    return playViaAudioStream(track, resumeAt, {
      requestId,
      attempt,
      direct: false,
      directRetried: true,
      secondaryStage: 'direct',
      reason: `${reason}_secondary`
    });
  }
  return fallThroughToYouTube(track, resumeAt, requestId);
}

// Engages the YouTube iframe driver as the active engine and guarantees the
// audio element is silenced and unloaded so the two transports never overlap.
function startYouTubeFallback(track, resumeAt = 0, requestId = playTrackSeq) {
  if (requestId !== playTrackSeq) return false;
  if (!track || !track.id || !ytDriverReady()) return false;
  clearStreamWatchdog();
  clearYTFallback();
  isYTActive = true;
  streamFallbackActive = false;
  pendingYTTrack = null;
  if (audio) {
    try { audio.pause(); } catch (e) { /* ignore */ }
    try { audio.muted = true; } catch (e) { /* ignore */ }
    try {
      if (audio.getAttribute('src')) {
        audio.removeAttribute('src');
        audio.load();
      }
    } catch (e) { console.debug('Audio unload warning:', e); }
    try { delete audio.dataset.trackId; } catch (e) { /* ignore */ }
    activeStreamTransport = '';
    activeStreamDirectRetried = false;
    activeStreamSecondaryStage = '';
    activeStreamAttempt = 1;
  }
  try {
    if (typeof ytPlayer.unMute === 'function') ytPlayer.unMute();
    if (typeof ytPlayer.setVolume === 'function') ytPlayer.setVolume(state.volume * 100);
  } catch (e) {
    console.debug('Player audio level setup warning:', e);
  }
  try {
    if (resumeAt > 0) {
      ytPlayer.loadVideoById({ videoId: track.id, startSeconds: resumeAt });
    } else {
      ytPlayer.loadVideoById(track.id);
    }
    ytPlayer.playVideo();
  } catch (e) {
    console.warn('[Playback] YouTube fallback failed to start:', e);
    isYTActive = false;
    return false;
  }
  state.isPlaying = true;
  updatePlayPauseIcons(true);
  syncNativePlayback({ force: true, playing: true, track, positionSec: resumeAt });
  startYTProgressTracker();
  armYTFallback(track, resumeAt);
  return true;
}

// Primary transport. Native shells resolve the track on-device (direct
// googlevideo URL via SBDirectStream) so audio never round-trips through the
// backend. Web and failed native resolves use /api/stream. A direct load that
// fails gets one fresh re-resolve with position preserved (handleStreamFailure)
// before the existing backend retry runs. After both primary transports are
// exhausted, the opt-in secondary ladder (direct CDN URL then one backend
// proxy) is tried before the iframe -> auto-skip fallback.
// `options.secondaryStage` ('direct' | 'proxy') bypasses the primary ladder.
async function playViaAudioStream(track, resumeAt = 0, options = {}) {
  if (!track || !track.id || !audio) return false;
  const requestId = options.requestId != null ? options.requestId : playTrackSeq;
  const attempt = Math.max(1, Number(options.attempt) || 1);
  const secondaryStage = (options.secondaryStage === 'direct' || options.secondaryStage === 'proxy')
    ? options.secondaryStage : '';
  const directEligible = !secondaryStage && options.direct !== false && isDirectStreamCandidate(track);
  const directAlreadyRetried = options.directRetried === true;
  clearYTFallback();
  clearStreamWatchdog();
  isYTActive = false;
  streamFallbackActive = true;
  pendingYTTrack = null;
  stopYTProgressTracker();
  // Mute and pause the iframe so an abandoned YouTube buffer can never be heard
  // alongside the stream.
  if (ytPlayer) {
    try { if (typeof ytPlayer.mute === 'function') ytPlayer.mute(); } catch (e) { /* ignore */ }
    try { if (typeof ytPlayer.pauseVideo === 'function') ytPlayer.pauseVideo(); } catch (e) { /* ignore */ }
  }
  transportSwitching = true;
  let transport = secondaryStage === 'direct' ? 'secondary-direct'
    : (secondaryStage === 'proxy' ? 'secondary-proxy' : 'backend');
  let loadError = null;
  let failureReason = 'load_error';
  try {
    let streamUrl = '';
    let secondaryStageUsed = '';
    if (secondaryStage === 'direct') {
      // Resolve before touching audio.src; the await is guarded below so a fast
      // track switch, pause, or stop can never start the wrong song.
      const secondary = await resolveSecondaryStreamUrl(track, { refresh: options.secondaryRefresh === true });
      if (requestId !== playTrackSeq || !state.isPlaying) return false;
      if (secondary) {
        streamUrl = secondary.stream_url;
        transport = 'secondary-direct';
        secondaryStageUsed = 'direct';
      }
    } else if (secondaryStage === 'proxy') {
      streamUrl = buildSecondaryProxyUrl(track, attempt);
      if (requestId !== playTrackSeq || !state.isPlaying) return false;
      transport = 'secondary-proxy';
      secondaryStageUsed = streamUrl ? 'proxy' : '';
    } else {
      if (directEligible) {
        // Resolve before touching audio.src; the await is guarded below so a fast
        // track switch, pause, or stop can never start the wrong song.
        const direct = await resolveDirectStreamUrl(track, { refresh: options.directRefresh === true });
        if (requestId !== playTrackSeq || !state.isPlaying) return false;
        if (direct) {
          // Use the googlevideo URL exactly as resolved (no quality=/_retry=).
          streamUrl = direct.stream_url;
          transport = 'direct';
        }
      }
      if (!streamUrl) {
        streamUrl = buildStreamUrl(track, attempt);
        transport = 'backend';
      }
    }
    if (streamUrl) {
      activeStreamTransport = transport;
      activeStreamDirectRetried = directAlreadyRetried;
      activeStreamSecondaryStage = secondaryStageUsed;
      activeStreamAttempt = attempt;
      try {
        try { audio.pause(); } catch (pauseErr) { console.debug('Audio pause warning:', pauseErr); }
        audio.muted = false;
        audio.src = streamUrl;
        audio.dataset.trackId = String(track.id || '');
        audio.load();
        if (resumeAt > 0) {
          const applyResume = () => {
            try { audio.currentTime = resumeAt; } catch (seekErr) { console.debug('Resume seek warning:', seekErr); }
          };
          if (audio.readyState >= 1) applyResume();
          else audio.addEventListener('loadedmetadata', applyResume, { once: true });
        }
        await audio.play();
        // A newer track, pause, or stop superseded this load while it was pending.
        if (requestId !== playTrackSeq || !state.isPlaying) return false;
        state.isPlaying = true;
        updatePlayPauseIcons(true);
        syncNativePlayback({ force: true, playing: true, track, positionSec: resumeAt });
        startYTProgressTracker();
        armStreamWatchdog(track, requestId);
        prewarmTrackStream(track);
        prewarmNextTrackStream(track);
        return true;
      } catch (err) {
        // A pause/stop/newer request invalidated this load; never auto-skip for it.
        if (requestId !== playTrackSeq) return false;
        console.warn('[Audio play exception]:', err);
        if (err && err.name === 'AbortError'
          && !/timeout|timed out|timedout/i.test(String(err.message || ''))) {
          // A newer play request or a user pause interrupted this load; not a failure.
          return false;
        }
        if (err && err.name === 'NotAllowedError') {
          // Autoplay policy blocked play() before the audio source was even tried.
          // That is not a broken track, so never auto-skip; ask for a tap instead.
          updatePlayPauseIcons(false);
          state.isPlaying = false;
          showToastNotification('Tap play to start audio playback.', 2800);
          return false;
        }
        loadError = err || null;
      }
    } else if (secondaryStage) {
      // Secondary resolution/proxy URL unavailable: let the secondary ladder
      // advance (direct -> proxy -> YouTube) without touching primary sources.
      failureReason = 'secondary_resolve_failed';
    }
  } finally {
    if (requestId === playTrackSeq) transportSwitching = false;
  }
  // Failure path: transportSwitching is cleared so stray media error events are
  // ignored and the retry / fallback ladder is driven from one place. `transport`
  // tells handleStreamFailure whether the failed source was direct, backend or
  // one of the secondary stages.
  return handleStreamFailure(track, resumeAt, {
    requestId,
    attempt,
    transport,
    direct: transport === 'direct' ? true : false,
    directRetried: directAlreadyRetried,
    secondaryStage: transport === 'secondary-direct' ? 'direct'
      : (transport === 'secondary-proxy' ? 'proxy' : ''),
    error: loadError,
    reason: failureReason
  });
}

function seekPlayerTo(seconds) {
  const cur = Number(seconds);
  if (!Number.isFinite(cur)) return;
  const duration = getPlaybackDurationSeconds(state.currentTrack)
    || (audio && Number.isFinite(audio.duration) ? audio.duration : 0);
  const max = duration > 0 ? duration : 24 * 60 * 60;
  const target = Math.min(Math.max(cur, 0), max);
  if (isYTActive && ytPlayer && typeof ytPlayer.seekTo === 'function') {
    ytPlayer.seekTo(target, true);
  }
  if (audio && Number.isFinite(audio.duration) && audio.duration > 0) {
    try { audio.currentTime = Math.min(target, audio.duration); } catch (seekErr) { console.debug('Seek warning:', seekErr); }
  }
  updateProgressUI(target, duration);
  syncNativePlayback({ force: true, positionSec: target });
}

// ============================================================================
// Authentication & User Presets
// ============================================================================
const DEFAULT_USER = {
  id: 'usr_dave_cooper',
  name: 'Dave Cooper',
  email: 'dave@songbuddy.studio',
  avatar: GUEST_AVATAR_SRC,
  plan: 'Hi-Fi Studio VIP'
};

const SPOTIFY_USER = {
  id: 'usr_spotify_alex',
  name: 'Alex Rivera (Spotify)',
  email: 'alex.rivera@spotify.com',
  avatar: GUEST_AVATAR_SRC,
  plan: 'Spotify Premium Hi-Fi'
};

const GOOGLE_USER = {
  id: 'usr_google_dave',
  name: 'Dave Cooper (Google)',
  email: 'dave.cooper@gmail.com',
  avatar: GUEST_AVATAR_SRC,
  plan: 'Google Hi-Fi Member'
};

function checkAuthState() {
  const overlay = $('auth-overlay');
  const user = state.user;

  // Always keep overlay hidden by default on state check so guest users are never blocked
  overlay?.classList.add('hidden');

  if (user) {
    if ($('user-name')) $('user-name').textContent = user.name;
    setAvatarImage($('user-avatar'), user.avatar);
    if ($('user-local-sub')) {
      $('user-local-sub').textContent = 'Cloud Synced';
      $('user-local-sub').classList.remove('hidden');
    }
    if ($('dropdown-user-name')) $('dropdown-user-name').textContent = user.name;
    if ($('dropdown-user-email')) $('dropdown-user-email').textContent = user.email;
    setAvatarImage($('dropdown-avatar'), user.avatar);
    if ($('dropdown-badge')) $('dropdown-badge').textContent = 'Cloud Synced';
    if ($('guest-storage-note')) $('guest-storage-note').classList.add('hidden');
    if ($('btn-sync-cloud')) $('btn-sync-cloud').classList.remove('hidden');
    if ($('btn-menu-switch-account-label')) $('btn-menu-switch-account-label').textContent = 'Switch Account';
    if ($('btn-menu-logout')) $('btn-menu-logout').classList.remove('hidden');
    if ($('made-for-user-heading')) $('made-for-user-heading').textContent = user.name ? `Made for ${user.name}` : 'Made for You';
  } else {
    if ($('user-name')) $('user-name').textContent = 'Guest';
    setAvatarImage($('user-avatar'), GUEST_AVATAR_SRC);
    setAvatarImage($('dropdown-avatar'), GUEST_AVATAR_SRC);
    if ($('user-local-sub')) {
      $('user-local-sub').textContent = 'Sign in to sync';
      $('user-local-sub').classList.remove('hidden');
    }
    if ($('dropdown-user-name')) $('dropdown-user-name').textContent = 'Guest Listener';
    if ($('dropdown-user-email')) $('dropdown-user-email').textContent = 'Sign in for cloud backup';
    if ($('dropdown-badge')) $('dropdown-badge').textContent = 'Local Only';
    if ($('guest-storage-note')) $('guest-storage-note').classList.remove('hidden');
    if ($('btn-sync-cloud')) $('btn-sync-cloud').classList.add('hidden');
    if ($('btn-menu-switch-account-label')) $('btn-menu-switch-account-label').textContent = 'Sign In / Cloud Sync';
    if ($('btn-menu-logout')) $('btn-menu-logout').classList.add('hidden');
    if ($('made-for-user-heading')) $('made-for-user-heading').textContent = 'Made for You';
  }

  // A local profile name or photo takes priority over the guest/cloud identity.
  const identity = getProfileIdentity();
  if (identity.profile.name && $('dropdown-user-name')) $('dropdown-user-name').textContent = identity.profile.name;
  if (identity.profile.photo) setAvatarImage($('dropdown-avatar'), identity.profile.photo);

  updateMobileMasthead();
  updateDockPopoverUser();
}

function updateMobileMasthead() {
  const greetingEl = $('sb-masthead-greeting');
  if (greetingEl) {
    const hour = new Date().getHours();
    const part = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
    greetingEl.textContent = part;
  }
  const chip = $('sb-masthead-chip');
  if (chip) {
    const user = state.user;
    const profile = loadLocalProfile();
    const localName = profile.name ? profile.name.split(/\s+/)[0] : '';
    const name = localName || (user && user.name ? String(user.name).trim().split(/\s+/)[0] : 'Guest');
    chip.textContent = name;
    chip.title = localName ? 'Local profile' : (user ? (user.plan || 'Cloud Synced') : 'Listening locally');
  }
}

const _modalReturnFocus = new WeakMap();
function isFocusableVisible(el) {
  if (!el || el === document.body || el === document.documentElement) return false;
  if (!document.contains(el) || typeof el.focus !== 'function') return false;
  if (el.disabled || el.tabIndex < 0) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  if (el.closest('.hidden, [aria-hidden="true"]')) return false;
  return el.getClientRects().length > 0;
}

function resolveFallbackReturnFocus(overlay, prev) {
  const candidates = [];
  if (prev && typeof prev.closest === 'function') {
    if (prev.closest('#user-profile-container')) {
      candidates.push($('user-profile-pill'));
    }
    if (prev.closest('#dock-user-popover')) {
      candidates.push($('dock-btn-user'));
    }
  }
  switch (overlay?.id) {
    case 'auth-overlay':
      candidates.push($('user-profile-pill'), $('dock-btn-user'));
      break;
    case 'music-drop-modal':
      candidates.push($('btn-sidebar-drop-music'), $('btn-library-open-drop'), $('btn-mq-drop'));
      break;
    case 'queue-drawer-overlay':
      candidates.push($('btn-neu-queue'), $('dock-btn-queue'), $('nav-queue'));
      break;
    case 'lyrics-overlay':
      candidates.push($('chip-lyrics'), $('dock-btn-music'));
      break;
    case 'cinema-ambilight-modal':
      candidates.push($('btn-cinema-top'), $('btn-cinema-mode'));
      break;
    case 'mobile-search-drawer':
      candidates.push($('btn-neu-search-mobile'), $('search-input'));
      break;
    case 'server-settings-modal':
      candidates.push($('user-profile-pill'), $('dock-btn-user'), $('search-input'));
      break;
    case 'stats-modal':
      candidates.push($('btn-menu-stats'), $('dock-action-stats'), $('user-profile-pill'), $('dock-btn-user'), $('search-input'));
      break;
    case 'bluetooth-modal':
      candidates.push($('btn-menu-bluetooth'), $('dock-action-bluetooth'), $('user-profile-pill'), $('dock-btn-user'), $('search-input'));
      break;
    case 'app-update-modal':
      candidates.push($('btn-menu-updates'), $('dock-action-updates'), $('user-profile-pill'), $('dock-btn-user'), $('search-input'));
      break;
    default:
      break;
  }
  candidates.push($('user-profile-pill'), $('search-input'));
  for (const el of candidates) {
    if (isFocusableVisible(el)) return el;
  }
  return null;
}

function saveModalReturnFocus(overlay, fallbackReturnEl = null) {
  if (!overlay) return;
  const active = document.activeElement;
  const target = isFocusableVisible(active)
    ? active
    : (isFocusableVisible(fallbackReturnEl) ? fallbackReturnEl : resolveFallbackReturnFocus(overlay, active));
  _modalReturnFocus.set(overlay, target || null);
}

function restoreModalFocus(overlay) {
  if (!overlay) return;
  const prev = _modalReturnFocus.get(overlay);
  _modalReturnFocus.delete(overlay);
  const target = isFocusableVisible(prev) ? prev : resolveFallbackReturnFocus(overlay, prev);
  if (target && typeof target.focus === 'function') {
    target.focus({ preventScroll: true });
  }
}

function openAccessibleModal(overlay, initialFocusEl, fallbackReturnEl = null) {
  if (!overlay) return;
  if (overlay.classList.contains('hidden')) {
    saveModalReturnFocus(overlay, fallbackReturnEl);
  }
  overlay.classList.remove('hidden');
  overlay.setAttribute('aria-hidden', 'false');
  if (initialFocusEl && typeof initialFocusEl.focus === 'function') {
    // Focus synchronously so assistive tech and keyboard users land inside the
    // dialog immediately; rAF is only a fallback if the element cannot focus yet.
    initialFocusEl.focus({ preventScroll: true });
    if (document.activeElement !== initialFocusEl) {
      requestAnimationFrame(() => {
        if (!overlay.classList.contains('hidden') && overlay.contains(initialFocusEl)) {
          initialFocusEl.focus({ preventScroll: true });
        }
      });
    }
  }
}

function closeAccessibleModal(overlay) {
  if (!overlay || overlay.classList.contains('hidden')) return;
  overlay.classList.add('hidden');
  overlay.setAttribute('aria-hidden', 'true');
  restoreModalFocus(overlay);
}

function closeServerSettingsModal() {
  const modal = $('server-settings-modal');
  if (!modal || !modal.classList.contains('active')) return;
  modal.classList.remove('active');
  modal.setAttribute('aria-hidden', 'true');
  restoreModalFocus(modal);
}

function getScrollBehavior() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
}

function openAuthModal(returnFocusEl = null) {
  // First-run onboarding never stacks under or over sign-in: if it is still
  // open (for example from the native welcome "Sign in" link), finish it so
  // the auth modal owns focus.
  if (isOnboardingOpen()) {
    completeOnboarding('auth');
  }
  const overlay = $('auth-overlay');
  if (overlay) {
    openAccessibleModal(overlay, $('auth-input-email') || $('btn-close-auth-overlay'), returnFocusEl);
  }
  // Firebase SDK chunks load lazily on first auth interaction instead of on startup.
  if (window.SongBuddyCloud && typeof window.SongBuddyCloud.init === 'function') {
    Promise.resolve(window.SongBuddyCloud.init()).catch(() => {});
  }
}

function closeAuthModal() {
  const overlay = $('auth-overlay');
  if (overlay) {
    closeAccessibleModal(overlay);
  }
}

function loginUser(userData, remember = true) {
  state.user = userData;
  if (remember) {
    localStorage.setItem('songbuddy_user', JSON.stringify(userData));
  } else {
    sessionStorage.setItem('songbuddy_user', JSON.stringify(userData));
  }
  closeAuthModal();
  checkAuthState();
  closeUserDropdown();
  showToastNotification(`Welcome back, ${userData.name}`);
}

async function logoutUser() {
  try {
    await window.SongBuddyCloud?.signOutUser();
  } catch (err) {
    console.warn('[SongBuddy Cloud] Sign out warning:', err);
  }
  state.user = null;
  localStorage.removeItem('songbuddy_user');
  sessionStorage.removeItem('songbuddy_user');
  closeUserDropdown();
  closeAuthModal();
  checkAuthState();
  showToastNotification('Signed out of SongBuddy Cloud');
}

let _cloudSyncTimer = null;
let _cloudHydrating = false;

function mergeUniqueById(primary = [], secondary = [], limit = 200) {
  const seen = new Set();
  const out = [];
  for (const list of [primary, secondary]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const key = item.id || item.query || item.name;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(item);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

function getCurrentCloudLibraryPayload(user = state.user) {
  return {
    likedTracks: state.likedTracks || [],
    customPlaylists: getCustomPlaylists(),
    history: state.history || [],
    email: user?.email || '',
    displayName: user?.name || ''
  };
}

function scheduleCloudSync() {
  const uid = state.user?.uid || state.user?.id;
  if (_cloudHydrating || !uid || !window.SongBuddyCloud?.isConfigured()) return;
  clearTimeout(_cloudSyncTimer);
  _cloudSyncTimer = setTimeout(async () => {
    try {
      await window.SongBuddyCloud.syncLibraryToCloud(uid, getCurrentCloudLibraryPayload());
    } catch (err) {
      console.warn('[SongBuddy Cloud] Background sync failed:', err);
    }
  }, 800);
}

async function syncCloudNow() {
  const uid = state.user?.uid || state.user?.id;
  if (!uid) {
    openAuthModal();
    return false;
  }
  if (!window.SongBuddyCloud?.isConfigured()) {
    showToastNotification('Firebase is not configured yet (see public/firebase-config.js).');
    return false;
  }
  try {
    await window.SongBuddyCloud.syncLibraryToCloud(uid, getCurrentCloudLibraryPayload());
    showToastNotification('Cloud library synced.');
    return true;
  } catch (err) {
    showToastNotification(`Cloud sync failed: ${err?.message || 'Unknown error'}`);
    return false;
  }
}

async function hydrateFromCloud(user) {
  const uid = user?.uid || user?.id;
  if (!uid || !window.SongBuddyCloud?.isConfigured()) return;
  _cloudHydrating = true;
  try {
    const remote = await window.SongBuddyCloud.loadLibraryFromCloud(uid);
    const localLiked = state.likedTracks || [];
    const localPlaylists = getCustomPlaylists();
    const localHistory = state.history || [];

    if (remote && typeof remote === 'object') {
      const mergedLiked = sanitizeTrackArray(mergeUniqueById(remote.likedTracks, localLiked, 500));
      const mergedPlaylists = mergeUniqueById(remote.customPlaylists, localPlaylists, 100);
      const mergedHistory = sanitizeTrackArray(mergeUniqueById(remote.history, localHistory, 50));

      state.likedTracks = mergedLiked;
      state.history = mergedHistory;
      localStorage.setItem('songbuddy_liked_tracks', JSON.stringify(mergedLiked));
      localStorage.setItem('songbuddy_custom_playlists', JSON.stringify(mergedPlaylists));
      localStorage.setItem('songbuddy_history', JSON.stringify(mergedHistory));

      renderLikedTracks();
      if (state.activeView === 'library') renderLibraryHistory();
      renderSidebarPlaylists();
      renderPersonalizedHomeFeed();

      const localHadExtra =
        mergedLiked.length > (remote.likedTracks?.length || 0) ||
        mergedPlaylists.length > (remote.customPlaylists?.length || 0) ||
        mergedHistory.length > (remote.history?.length || 0);
      if (localHadExtra) {
        await window.SongBuddyCloud.syncLibraryToCloud(uid, getCurrentCloudLibraryPayload(user));
      }
    } else {
      await window.SongBuddyCloud.syncLibraryToCloud(uid, getCurrentCloudLibraryPayload(user));
    }
  } catch (err) {
    console.warn('[SongBuddy Cloud] Failed to load cloud library:', err);
  } finally {
    _cloudHydrating = false;
  }
}

let _cloudListenerBound = false;
function initCloudAuthSync() {
  if (_cloudListenerBound || !window.SongBuddyCloud) return;
  _cloudListenerBound = true;
  window.SongBuddyCloud.onAuthChange((cloudUser) => {
    if (cloudUser) {
      state.user = cloudUser;
      localStorage.setItem('songbuddy_user', JSON.stringify(cloudUser));
      checkAuthState();
      hydrateFromCloud(cloudUser);
    } else if (window.SongBuddyCloud.isConfigured()) {
      state.user = null;
      localStorage.removeItem('songbuddy_user');
      sessionStorage.removeItem('songbuddy_user');
      checkAuthState();
    }
  });
}

function exportLibraryBackup() {
  const customPlaylists = getCustomPlaylists();
  const payload = {
    app: 'SongBuddy',
    exportedAt: new Date().toISOString(),
    storage: 'localStorage',
    likedTracks: state.likedTracks || [],
    customPlaylists,
    history: state.history || [],
    queue: state.queue || []
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  const dateStamp = new Date().toISOString().slice(0, 10);
  link.href = url;
  link.download = `songbuddy-library-backup-${dateStamp}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToastNotification(
    `Exported library backup (${payload.likedTracks.length} favourites, ${customPlaylists.length} playlists).`
  );
}

function closeUserDropdown() {
  $('user-profile-container')?.classList.remove('open');
  $('user-dropdown-menu')?.classList.add('hidden');
  $('user-profile-pill')?.setAttribute('aria-expanded', 'false');
}

function toggleUserDropdown() {
  const container = $('user-profile-container');
  const menu = $('user-dropdown-menu');
  if (!menu || !container) return;
  const isHidden = menu.classList.contains('hidden');
  if (isHidden) {
    menu.classList.remove('hidden');
    container.classList.add('open');
    $('user-profile-pill')?.setAttribute('aria-expanded', 'true');
  } else {
    menu.classList.add('hidden');
    container.classList.remove('open');
    $('user-profile-pill')?.setAttribute('aria-expanded', 'false');
  }
}

function showAuthAlert(msg, type = 'error') {
  const alertBox = $('auth-alert');
  if (!alertBox) return;
  const safeType = type === 'success' ? 'success' : 'error';
  alertBox.className = `auth-alert ${safeType}`;
  alertBox.innerHTML = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16">
      ${safeType === 'error'
        ? '<circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line>' 
        : '<path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path><polyline points="22 4 12 14.01 9 11.01"></polyline>'}
    </svg>
    <span>${escapeHTML(msg)}</span>
  `;
  alertBox.classList.remove('hidden');
}

function hideAuthAlert() {
  const alertBox = $('auth-alert');
  if (alertBox) alertBox.classList.add('hidden');
}

function setAuthMode(mode) {
  const tabSignIn = $('tab-sign-in');
  const tabRegister = $('tab-register');
  const nameGroup = $('field-name-group');
  const submitText = $('btn-auth-submit-text');
  const emailLabel = $('auth-label-email');

  hideAuthAlert();

  if (mode === 'register') {
    tabSignIn?.classList.remove('active');
    tabSignIn?.setAttribute('aria-selected', 'false');
    tabRegister?.classList.add('active');
    tabRegister?.setAttribute('aria-selected', 'true');
    nameGroup?.classList.remove('hidden');
    if ($('auth-input-name')) $('auth-input-name').required = true;
    if (submitText) submitText.textContent = 'Create SongBuddy Account';
    if (emailLabel) emailLabel.textContent = 'Email Address';
  } else {
    tabRegister?.classList.remove('active');
    tabRegister?.setAttribute('aria-selected', 'false');
    tabSignIn?.classList.add('active');
    tabSignIn?.setAttribute('aria-selected', 'true');
    nameGroup?.classList.add('hidden');
    if ($('auth-input-name')) $('auth-input-name').required = false;
    if (submitText) submitText.textContent = 'Sign In to SongBuddy';
    if (emailLabel) emailLabel.textContent = 'Email or Username';
  }
}

async function handleAuthFormSubmit() {
  const isRegister = $('tab-register')?.classList.contains('active');
  const emailInput = $('auth-input-email');
  const pwInput = $('auth-input-password');
  const nameInput = $('auth-input-name');
  const submitBtn = $('btn-auth-submit');

  const emailVal = emailInput?.value.trim();
  const pwVal = pwInput?.value;

  if (!emailVal || !pwVal) {
    showAuthAlert('Please enter both email and password.');
    return;
  }

  if (pwVal.length < 6) {
    showAuthAlert('Password must be at least 6 characters.');
    return;
  }

  if (!window.SongBuddyCloud) {
    showAuthAlert('Authentication service is still loading. Please try again.');
    return;
  }

  hideAuthAlert();
  if (submitBtn) submitBtn.disabled = true;

  try {
    let userData;
    if (isRegister) {
      const nameVal = nameInput?.value.trim() || emailVal.split('@')[0];
      userData = await window.SongBuddyCloud.registerWithEmail(nameVal, emailVal, pwVal);
    } else {
      userData = await window.SongBuddyCloud.signInWithEmail(emailVal, pwVal);
    }
    loginUser(userData, true);
    await hydrateFromCloud(userData);
  } catch (err) {
    showAuthAlert(window.SongBuddyCloud.formatAuthError(err));
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

// ============================================================================
// Theme Management & Dynamic Toasts
// ============================================================================
function initTheme() {
  // Light is the only palette the app ships with. Any value an older build
  // left in storage is cleared so a returning visitor cannot boot dark.
  try {
    localStorage.removeItem('songbuddy_theme');
  } catch (err) {
    // Storage is unavailable in some private modes; the fixed palette stands.
  }
  state.theme = 'neumorphic';
  document.documentElement.setAttribute('data-theme', 'neumorphic');
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', '#f7f7fc');
}

function showToastNotification(message, duration = 2800) {
  let toast = $('app-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'app-toast';
    toast.className = 'app-toast';
    document.body.appendChild(toast);
  }
  toast.innerHTML = `
    <svg viewBox="0 0 24 24" fill="currentColor" width="16" height="16" style="flex-shrink:0;">
      <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z"/>
    </svg>
    <span>${escapeHTML(message)}</span>
  `;
  toast.classList.add('show');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => {
    toast.classList.remove('show');
  }, duration);
}
window.showToast = (message) => showToastNotification(message);

// Publish the visual viewport size as CSS variables so fixed mobile overlays
// (the search drawer) sit above the soft keyboard even when the WebView does not
// resize its layout viewport. Android phones with adjustResize resize both
// innerHeight and visualViewport, so the overlay simply matches the visible area.
function setupVisualViewportFit() {
  const vv = window.visualViewport;
  if (!vv) return;
  const root = document.documentElement;
  const apply = () => {
    const height = Math.round(vv.height || window.innerHeight || 0);
    const top = Math.max(0, Math.round(vv.offsetTop || 0));
    if (height > 0) {
      root.style.setProperty('--sb-vv-height', `${height}px`);
      root.style.setProperty('--sb-vv-top', `${top}px`);
    }
  };
  vv.addEventListener('resize', apply);
  vv.addEventListener('scroll', apply);
  apply();
}

// ============================================================================
// Background Job Queue Status Indicator
// ============================================================================
const QUEUE_STATUS_POLL_MS = 15000;
const queueStatusMonitor = { timer: null, inFlight: false, visibilityBound: false };

function renderQueueStatusIndicator(state, summary = null) {
  const pill = $('queue-status-pill');
  if (!pill) return;
  const labelEl = $('queue-status-label');
  const detailEl = $('queue-status-detail');
  const toCount = (value) => {
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
  };
  let label = 'Queue idle';
  let detail = 'No background jobs';
  let nextState = state || 'idle';
  if (nextState === 'offline') {
    label = 'Queue offline';
    detail = 'Status unavailable';
  } else if (summary && typeof summary === 'object') {
    const queued = toCount(summary.queued);
    const running = toCount(summary.running);
    const retrying = toCount(summary.retrying);
    const completed = toCount(summary.completed);
    const failed = toCount(summary.failed);
    const active = Math.max(toCount(summary.active), queued + running + retrying);
    if (failed > 0) {
      nextState = 'failed';
      label = 'Queue failed';
      detail = `${failed} failed${active > 0 ? ` · ${active} active` : ''}`;
    } else if (active > 0) {
      nextState = 'active';
      label = 'Queue active';
      const waiting = queued + retrying;
      detail = running > 0
        ? `${running} running${waiting > 0 ? ` · ${waiting} waiting` : ''}`
        : `${waiting} waiting`;
    } else {
      nextState = 'idle';
      label = 'Queue idle';
      detail = completed > 0 ? `${completed} completed` : 'No background jobs';
    }
  }
  pill.dataset.state = nextState;
  if (labelEl) labelEl.textContent = label;
  if (detailEl) detailEl.textContent = detail;
  const description = `Background job queue: ${label} (${detail})`;
  pill.setAttribute('aria-label', description);
  pill.title = description;
}

async function refreshQueueStatusIndicator() {
  const pill = $('queue-status-pill');
  if (!pill || queueStatusMonitor.inFlight) return;
  queueStatusMonitor.inFlight = true;
  try {
    const response = await fetchWithTimeout(apiUrl('/api/jobs/summary'), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store'
    }, 8000);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const summary = await response.json();
    if (!summary || typeof summary !== 'object') throw new Error('Invalid queue summary');
    renderQueueStatusIndicator('idle', summary);
  } catch (err) {
    renderQueueStatusIndicator('offline');
  } finally {
    queueStatusMonitor.inFlight = false;
  }
}

function initQueueStatusIndicator() {
  const pill = $('queue-status-pill');
  if (!pill) return;
  if (!pill.dataset.queueBound) {
    pill.dataset.queueBound = '1';
    pill.addEventListener('click', () => {
      refreshQueueStatusIndicator();
    });
  }
  if (!queueStatusMonitor.visibilityBound) {
    queueStatusMonitor.visibilityBound = true;
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) refreshQueueStatusIndicator();
    });
  }
  refreshQueueStatusIndicator();
  if (!queueStatusMonitor.timer) {
    queueStatusMonitor.timer = setInterval(() => {
      if (!document.hidden) refreshQueueStatusIndicator();
    }, QUEUE_STATUS_POLL_MS);
  }
}

// ============================================================================
// Initialization
// ============================================================================
async function initApp() {
  initTheme();

  audio = $('audio-engine');
  if (!audio) {
    audio = document.createElement('audio');
    audio.id = 'audio-engine';
    audio.preload = 'auto';
    document.body.appendChild(audio);
  }

  // Check auth state & show login if unauthenticated
  checkAuthState();

  // Set initial volume
  audio.volume = state.volume;
  if ($('volume-slider')) $('volume-slider').value = state.volume;

  // Lyrics engine settings (font scale, timing mode) are non-blocking.
  // Apply locally saved settings first so the legacy lyrics UI matches
  // localStorage even if the lyrics server can't be reached.
  applyLyricsSettings();
  loadLyricsSettings();

  // Render static components FIRST
  renderTopArtists();
  renderPersonalizedHomeFeed();
  loadPersonalizedRecommendations();
  updateHeroSlide(0);

  // Restore saved playback track, timestamp & radio queue (UI only; no autoplay)
  restoreSavedPlaybackState();

  // Attach event listeners safely
  setupEventListeners();
  initListeningStats();
  initStatsFeature();
  initBluetoothFeature();
  initAppUpdateFeature();
  initPlayerSurface();
  initSettingsHub();
  setupVisualViewportFit();
  syncMobileSearchEntry();
  window.addEventListener('resize', () => {
    syncMobileSearchEntry();
    if (window.innerWidth > 768) document.body.classList.remove('dock-popover-open');
    syncMobilePlayerPagesVisibility();
    applyPlayerUiSettings();
  });
  setupAudioListeners();
  setupMediaSession();
  setupNativePlayback();
  updateScreenOffUI();
  initPWA();

  scheduleDeferredWebFonts();
  scheduleYouTubeWarmup();

  // Seed session anti-repetition memory from recent history
  if (Array.isArray(state.history)) {
    state.history.forEach(t => markTrackAsPlayed(t));
  }

  // Mobile opens on Home (Explore) first — the Now Playing tab is always a
  // deliberate tap away (dock Player button or the mini-player bar). Applied
  // before any network wait so the phone never flashes the desktop grid on launch.
  if (isMobileTabLayout()) {
    document.body.classList.add('mobile-tab-explore');
    document.body.classList.remove('dock-popover-open');
    switchView('home');
    updateDockActive('dock-btn-home');
  }

  // First-run web onboarding (Step E) — appears after the native welcome
  // screen hands off to MainActivity and never stacks under the sign-in modal.
  initOnboarding();

  // Let the native bridge finish its startup health check / hosted fallback
  // before the first API call goes out. Bounded wait so a wedged check can
  // never stall app startup.
  if (window.songBuddyApi && window.songBuddyApi.ready && typeof window.songBuddyApi.ready.then === 'function') {
    try {
      await Promise.race([
        window.songBuddyApi.ready,
        new Promise((resolve) => setTimeout(resolve, 7000))
      ]);
    } catch (e) {
      console.warn('[Startup] apiConfig.ready wait failed:', e);
    }
  }

  initQueueStatusIndicator();

  // Load live trending tracks from server
  await loadTrendingTracks();
  renderLikedTracks();

  updateQueueBadge();

  // Rotate Hero slide every 10 seconds if not currently playing
  setInterval(() => {
    if (!state.isPlaying) {
      const nextIdx = (state.currentHeroIndex + 1) % HERO_SLIDES.length;
      updateHeroSlide(nextIdx);
    }
  }, 10000);
}

// ============================================================================
// Hero Spotlight Slider Logic
// ============================================================================
function updateHeroSlide(index) {
  state.currentHeroIndex = index;
  const slide = HERO_SLIDES[index];
  if (!slide) return;

  if ($('hero-title')) $('hero-title').textContent = slide.title;
  if ($('hero-artist')) $('hero-artist').textContent = slide.artist;
  if ($('hero-plays')) $('hero-plays').textContent = slide.plays;
  if ($('hero-artist-img')) $('hero-artist-img').src = slide.image;

  document.querySelectorAll('.h-dot').forEach((dot, idx) => {
    dot.classList.toggle('active', idx === index);
  });

  // Check liked status
  const isLiked = Array.isArray(state.likedTracks) && state.likedTracks.some(t => t && typeof t === 'object' && t.id === slide.id);
  $('hero-heart-btn')?.classList.toggle('liked', isLiked);
}

// ============================================================================
// Top Artists Rendering
// ============================================================================
function renderTopArtists() {
  const container = $('artists-row');
  if (!container) return;
  container.innerHTML = '';

  TOP_ARTISTS.forEach(artist => {
    const card = document.createElement('div');
    card.className = 'artist-card';
    card.innerHTML = `
      <div class="artist-avatar-wrapper">
        <img src="${escapeHTML(artist.avatar)}" alt="${escapeHTML(artist.name)}" class="artist-avatar" loading="lazy">
      </div>
      <span class="artist-name">${escapeHTML(artist.name)}</span>
      <span class="artist-plays">${escapeHTML(artist.plays)}</span>
    `;
    card.addEventListener('click', () => {
      const input = $('search-input');
      if (input) input.value = artist.search;
      handleSearch(artist.search);
      switchView('search');
    });
    container.appendChild(card);
  });
}

// ============================================================================
// Personalized "Made for You" Home Feed
// ============================================================================
let staticHomeCardsCache = null;
let isHomeFeedPersonalized = false;

function extractPrimaryArtist(rawArtist) {
  if (!rawArtist || typeof rawArtist !== 'string') return '';
  const first = rawArtist
    .split(/,|;|\s+(?:feat\.?|ft\.?|featuring)\s+/i)[0]
    .trim();
  if (!first || first.toLowerCase() === 'unknown artist') return '';
  return first;
}

function getTopArtists(history, liked, limit = 8) {
  const safeLiked = Array.isArray(liked) ? liked : [];
  const safeHistory = Array.isArray(history) ? history : [];
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 8;
  const counts = new Map();

  const tally = (list, weight, offset) => {
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (!item || typeof item !== 'object') continue;
      const artist = extractPrimaryArtist(item.artist);
      if (!artist) continue;
      const key = artist.toLowerCase();
      const recencyRank = i * 2 + offset;
      const rawThumb = typeof item.thumbnail === 'string' ? item.thumbnail : '';
      const cleanThumb = rawThumb.includes('hq720.jpg')
        ? rawThumb.replace('hq720.jpg', 'hqdefault.jpg')
        : rawThumb;

      const existing = counts.get(key);
      if (existing) {
        existing.score += weight;
        if (recencyRank < existing.bestRecency) {
          existing.bestRecency = recencyRank;
          existing.artist = artist;
        }
        if (!existing.thumbnail && cleanThumb) {
          existing.thumbnail = cleanThumb;
        }
      } else {
        counts.set(key, {
          artist,
          score: weight,
          bestRecency: recencyRank,
          thumbnail: cleanThumb
        });
      }
    }
  };

  tally(safeLiked, 2, 0);
  tally(safeHistory, 1, 1);

  return Array.from(counts.values())
    .sort((a, b) => (b.score - a.score) || (a.bestRecency - b.bestRecency))
    .slice(0, cap)
    .map(({ artist, score, thumbnail }) => ({ artist, score, thumbnail }));
}

function snapshotStaticHomeCards() {
  if (staticHomeCardsCache) return staticHomeCardsCache;
  const quickCards = Array.from(document.querySelectorAll('#spotify-quick-grid .spotify-quick-card'));
  const madeForCards = Array.from(document.querySelectorAll('#spotify-made-for-grid .spotify-album-card'));
  const recentCards = Array.from(document.querySelectorAll('#spotify-recents-grid .spotify-album-card'));
  const all = [...quickCards, ...madeForCards, ...recentCards];
  if (all.length === 0) return [];

  staticHomeCardsCache = all.map(el => {
    const img = el.querySelector('img');
    const titleEl = el.querySelector('.quick-card-title') || el.querySelector('.spotify-album-title');
    const descEl = el.querySelector('.spotify-album-desc');
    return {
      personalized: false,
      query: el.dataset.query || '',
      title: el.dataset.title || titleEl?.textContent?.trim() || 'Playlist',
      quickTitle: titleEl?.textContent?.trim() || el.dataset.title || 'Playlist',
      desc: descEl?.textContent?.trim() || '',
      imgSrc: img?.getAttribute('src') || '/assets/spotify_covers/daily_mix_1.jpg',
      fallbackImgSrc: img?.getAttribute('src') || '/assets/spotify_covers/daily_mix_1.jpg',
      imgAlt: img?.getAttribute('alt') || 'Playlist',
      loading: img?.getAttribute('loading') || 'lazy'
    };
  });
  return staticHomeCardsCache;
}

function createPlayPolygonSvg(size) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
  poly.setAttribute('points', size <= 20 ? '6 4 20 12 6 20 6 4' : '7 4 20 12 7 20 7 4');
  svg.appendChild(poly);
  return svg;
}

function buildQuickCardElement(item) {
  const card = document.createElement('div');
  card.className = 'spotify-quick-card';
  card.dataset.query = item.query;
  card.dataset.title = item.quickTitle || item.title;
  if (item.personalized) card.dataset.personalized = 'true';

  const coverWrap = document.createElement('div');
  coverWrap.className = 'quick-card-cover-wrap';

  const img = document.createElement('img');
  img.src = item.imgSrc;
  img.alt = item.imgAlt || item.title;
  img.className = 'quick-card-img';
  img.loading = 'eager';
  if (item.fallbackImgSrc && item.fallbackImgSrc !== item.imgSrc) {
    img.onerror = () => { img.onerror = null; img.src = item.fallbackImgSrc; };
  }
  coverWrap.appendChild(img);

  const label = document.createElement('span');
  label.className = 'quick-card-title';
  label.textContent = item.quickTitle || item.title;

  const btn = document.createElement('button');
  btn.className = 'quick-card-play-btn';
  btn.title = `Play ${item.quickTitle || item.title}`;
  btn.setAttribute('aria-label', `Play ${item.quickTitle || item.title}`);
  btn.appendChild(createPlayPolygonSvg(20));

  card.appendChild(coverWrap);
  card.appendChild(label);
  card.appendChild(btn);
  return card;
}

function buildAlbumCardElement(item) {
  const card = document.createElement('div');
  card.className = 'spotify-album-card';
  card.dataset.query = item.query;
  card.dataset.title = item.title;
  if (item.personalized) card.dataset.personalized = 'true';

  const artWrap = document.createElement('div');
  artWrap.className = 'spotify-album-artwork-wrap';

  const img = document.createElement('img');
  img.src = item.imgSrc;
  img.alt = item.imgAlt || item.title;
  img.className = 'spotify-album-art';
  img.loading = 'lazy';
  if (item.fallbackImgSrc && item.fallbackImgSrc !== item.imgSrc) {
    img.onerror = () => { img.onerror = null; img.src = item.fallbackImgSrc; };
  }

  const btn = document.createElement('button');
  btn.className = 'spotify-floating-play-btn';
  btn.title = `Play ${item.title}`;
  btn.setAttribute('aria-label', `Play ${item.title}`);
  btn.appendChild(createPlayPolygonSvg(22));

  artWrap.appendChild(img);
  artWrap.appendChild(btn);

  const heading = document.createElement('h3');
  heading.className = 'spotify-album-title';
  heading.textContent = item.title;

  const desc = document.createElement('p');
  desc.className = 'spotify-album-desc';
  desc.textContent = item.desc || item.artist || '';

  card.appendChild(artWrap);
  card.appendChild(heading);
  card.appendChild(desc);
  return card;
}

function renderPersonalizedHomeFeed() {
  const quickGrid = $('spotify-quick-grid');
  const madeForGrid = $('spotify-made-for-grid');
  const recentsGrid = $('spotify-recents-grid');
  if (!quickGrid || !madeForGrid || !recentsGrid) return;

  const staticCards = snapshotStaticHomeCards();
  if (staticCards.length === 0) return;

  const topArtists = getTopArtists(state.history, state.likedTracks, 8);
  if (topArtists.length === 0) {
    if (!isHomeFeedPersonalized) return;
    isHomeFeedPersonalized = false;
    quickGrid.replaceChildren(...staticCards.slice(0, 8).map(buildQuickCardElement));
    madeForGrid.replaceChildren(...staticCards.slice(8, 12).map(buildAlbumCardElement));
    recentsGrid.replaceChildren(...staticCards.slice(12, 18).map(buildAlbumCardElement));
    return;
  }

  const personalizedCards = topArtists.map((entry, idx) => {
    const fallbackCover = `/assets/spotify_covers/daily_mix_${(idx % 6) + 1}.jpg`;
    return {
      personalized: true,
      artist: entry.artist,
      query: `${entry.artist} songs`,
      title: `${entry.artist} Mix`,
      quickTitle: `${entry.artist} Mix`,
      desc: `Made for you • ${entry.artist}`,
      imgSrc: entry.thumbnail || fallbackCover,
      fallbackImgSrc: fallbackCover,
      imgAlt: entry.artist
    };
  });

  const artistKeys = personalizedCards.map(c => c.artist.toLowerCase());
  const nonDuplicateStatic = [];
  const skippedStatic = [];
  staticCards.forEach(sc => {
    const hay = `${sc.title} ${sc.desc} ${sc.query}`.toLowerCase();
    const duplicates = artistKeys.some(k => k.length >= 2 && hay.includes(k));
    if (duplicates) {
      skippedStatic.push(sc);
    } else {
      nonDuplicateStatic.push(sc);
    }
  });

  const targetCount = staticCards.length; // 18
  const combined = [...personalizedCards, ...nonDuplicateStatic];
  if (combined.length < targetCount) {
    combined.push(...skippedStatic.slice(0, targetCount - combined.length));
  }
  const finalCards = combined.slice(0, targetCount);

  isHomeFeedPersonalized = true;
  quickGrid.replaceChildren(...finalCards.slice(0, 8).map(buildQuickCardElement));
  madeForGrid.replaceChildren(...finalCards.slice(8, 12).map(buildAlbumCardElement));
  recentsGrid.replaceChildren(...finalCards.slice(12, 18).map(buildAlbumCardElement));
}

const RECS_CACHE_KEY = 'songbuddy_recs_cache';
const RECS_CACHE_TTL_MS = 30 * 60 * 1000;
const RECS_PROFILE_KEY = 'songbuddy_recs_profile_id';
const recommendedTracksById = new Map();
let recsFeedbackQueue = [];
let recsFeedbackTimer = null;

function getRecsProfileId() {
  try {
    let id = localStorage.getItem(RECS_PROFILE_KEY);
    if (!id || !/^[A-Za-z0-9_.:-]{8,128}$/.test(id)) {
      id = `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
      localStorage.setItem(RECS_PROFILE_KEY, id);
    }
    return id;
  } catch (err) {
    return 'anonymous';
  }
}

function flushRecsFeedback(useBeacon) {
  if (recsFeedbackQueue.length === 0) return;
  const events = recsFeedbackQueue.slice(0, 50);
  recsFeedbackQueue = recsFeedbackQueue.slice(50);
  const payload = JSON.stringify({ profile_id: getRecsProfileId(), events });

  if (useBeacon && navigator.sendBeacon) {
    try {
      const sent = navigator.sendBeacon(apiUrl('/api/feedback'), new Blob([payload], { type: 'application/json' }));
      if (sent) return;
    } catch (err) { /* fall through to fetch */ }
  }

  fetch(apiUrl('/api/feedback'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: payload,
    keepalive: true
  }).catch(() => { /* telemetry is best-effort */ });
}

function trackRecsEvent(action, track, facet = 'home', position = null) {
  if (!track || (!track.id && !track.artist)) return;
  recsFeedbackQueue.push({
    track_id: track.id ? String(track.id).slice(0, 64) : null,
    artist: track.artist ? String(track.artist).slice(0, 200) : null,
    action,
    facet,
    position: Number.isFinite(position) ? position : null
  });
  if (recsFeedbackQueue.length >= 20) {
    flushRecsFeedback(false);
    return;
  }
  if (recsFeedbackTimer) clearTimeout(recsFeedbackTimer);
  recsFeedbackTimer = setTimeout(() => flushRecsFeedback(false), 4000);
}

window.addEventListener('pagehide', () => flushRecsFeedback(true));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushRecsFeedback(true);
});

function readRecsCache(expectedSig) {
  try {
    const raw = localStorage.getItem(RECS_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.sig === expectedSig &&
      typeof parsed.ts === 'number' &&
      Number.isFinite(parsed.ts) &&
      (Date.now() - parsed.ts) >= 0 &&
      (Date.now() - parsed.ts) < RECS_CACHE_TTL_MS &&
      Array.isArray(parsed.data) &&
      parsed.data.length > 0
    ) {
      return parsed.data;
    }
  } catch (err) {
    console.warn('[Recommendations cache read warning]:', err);
  }
  return null;
}

function writeRecsCache(sig, tracks) {
  try {
    localStorage.setItem(RECS_CACHE_KEY, JSON.stringify({
      ts: Date.now(),
      sig,
      data: tracks
    }));
  } catch (err) {
    console.warn('[Recommendations cache write warning]:', err);
  }
}

function applyServerRecommendationsToFeed(recs, facet = 'home') {
  if (!Array.isArray(recs) || recs.length === 0) return;

  const madeForCards = Array.from(document.querySelectorAll('#spotify-made-for-grid .spotify-album-card'));
  const mixQuickCards = Array.from(document.querySelectorAll('#spotify-quick-grid .spotify-quick-card')).filter(card => {
    const title = (card.dataset.title || '').toLowerCase();
    return title.includes('daily mix') || title.includes('discover');
  });
  const targetCards = [...madeForCards, ...mixQuickCards];
  if (targetCards.length === 0) return;

  const impressions = [];
  const count = Math.min(recs.length, targetCards.length);
  for (let i = 0; i < count; i++) {
    const rec = recs[i];
    const card = targetCards[i];
    if (!rec || !rec.id || !card) continue;

    recommendedTracksById.set(String(rec.id), rec);
    const titleStr = String(rec.title || 'Recommended Mix');
    const artistStr = String(rec.artist || 'SongBuddy');
    const whyStr = typeof rec.why === 'string' ? rec.why : '';
    card.dataset.recommended = 'true';
    card.dataset.recId = String(rec.id);
    card.dataset.recFacet = facet;
    card.dataset.query = `${titleStr} ${artistStr}`.trim();
    card.dataset.title = titleStr;
    card.title = whyStr ? `${artistStr} — ${whyStr}` : artistStr;

    const titleEl = card.querySelector('.spotify-album-title') || card.querySelector('.quick-card-title');
    if (titleEl) titleEl.textContent = titleStr;

    const descEl = card.querySelector('.spotify-album-desc');
    if (descEl) descEl.textContent = whyStr ? `${artistStr} · ${whyStr}` : artistStr;

    const imgEl = card.querySelector('img');
    if (imgEl && rec.thumbnail) {
      const prevFallback = imgEl.getAttribute('src') || '/assets/spotify_covers/daily_mix_1.jpg';
      imgEl.onerror = () => {
        imgEl.onerror = null;
        imgEl.src = prevFallback;
      };
      imgEl.src = rec.thumbnail;
      imgEl.alt = titleStr;
    }

    impressions.push({
      track_id: String(rec.id).slice(0, 64),
      artist: artistStr.slice(0, 200),
      action: 'impression',
      facet,
      position: i
    });
  }

  if (impressions.length > 0) {
    recsFeedbackQueue.push(...impressions);
    flushRecsFeedback(false);
  }
}

async function loadPersonalizedRecommendations() {
  const safeHistory = Array.isArray(state.history) ? state.history : [];
  const safeLiked = Array.isArray(state.likedTracks) ? state.likedTracks : [];
  if (safeHistory.length === 0 && safeLiked.length === 0) {
    return;
  }

  const historyIds = [];
  const recentTracks = [];
  const seenIds = new Set();
  for (let i = 0; i < safeHistory.length && (historyIds.length < 50 || recentTracks.length < 20); i++) {
    const entry = safeHistory[i];
    const rawId = entry?.id;
    if (typeof rawId === 'string') {
      const cleanedId = rawId.trim();
      if (cleanedId && cleanedId.length <= 64 && !seenIds.has(cleanedId)) {
        seenIds.add(cleanedId);
        if (historyIds.length < 50) historyIds.push(cleanedId);
        if (recentTracks.length < 20) {
          recentTracks.push({
            id: cleanedId,
            title: typeof entry.title === 'string' ? entry.title.slice(0, 300) : undefined,
            artist: typeof entry.artist === 'string' ? entry.artist.slice(0, 200) : undefined
          });
        }
      }
    }
  }

  const topArtists = getTopArtists(safeHistory, safeLiked, 20);
  const likedArtists = topArtists.map(a => a.artist).filter(a => a && a.length <= 100).slice(0, 20);
  if (historyIds.length === 0 && likedArtists.length === 0) {
    return;
  }

  const facet = 'home';
  const profileId = getRecsProfileId();
  const sig = JSON.stringify({
    f: facet,
    p: profileId,
    h: historyIds.slice(0, 12),
    a: likedArtists.slice(0, 8)
  });
  const cached = readRecsCache(sig);
  if (cached) {
    applyServerRecommendationsToFeed(cached, facet);
    return;
  }

  try {
    const res = await fetch(apiUrl('/api/recommendations'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        history_ids: historyIds,
        liked_artists: likedArtists,
        recent_tracks: recentTracks,
        facet,
        profile_id: profileId
      })
    });
    if (!res.ok) return;
    const recs = await res.json();
    if (!Array.isArray(recs) || recs.length === 0) return;
    writeRecsCache(sig, recs);
    applyServerRecommendationsToFeed(recs, facet);
  } catch (err) {
    // Fall back silently to Phase 3 feed on failure
  }
}

// ============================================================================
// Trending Tracks & Top Charts
// ============================================================================
const TRENDING_CACHE_KEY = 'songbuddy_trending';
const TRENDING_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

function readTrendingCache() {
  try {
    const raw = localStorage.getItem(TRENDING_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.ts === 'number' &&
      Number.isFinite(parsed.ts) &&
      Array.isArray(parsed.data) &&
      parsed.data.length > 0
    ) {
      return parsed;
    }
  } catch (err) {
    console.warn('[Trending cache parse warning]:', err);
  }
  return null;
}

function writeTrendingCache(tracks) {
  try {
    localStorage.setItem(TRENDING_CACHE_KEY, JSON.stringify({
      ts: Date.now(),
      data: tracks
    }));
  } catch (err) {
    console.warn('[Trending cache write warning]:', err);
  }
}

async function fetchLiveTrendingTracks() {
  const res = await fetchWithTimeout(apiUrl('/api/trending'), { cache: 'no-store' }, 8000);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const tracks = await res.json();
  if (!Array.isArray(tracks)) throw new Error('Invalid trending payload');
  return tracks;
}

function applyTrendingFallback() {
  const fallbacks = getFallbackCatalog().slice(0, 24);
  state.trendingOffline = true;
  state.featuredTracks = fallbacks;
  renderTopCharts(fallbacks);
  return fallbacks;
}

async function loadTrendingTracks() {
  const cached = readTrendingCache();
  if (cached && Array.isArray(cached.data) && cached.data.length > 0) {
    state.trendingOffline = false;
    state.featuredTracks = cached.data;
    renderTopCharts(cached.data);

    const age = Date.now() - cached.ts;
    if (age >= 0 && age < TRENDING_CACHE_TTL_MS) {
      return;
    }

    // Expired cache: refresh silently in background and re-render only if data changed
    fetchLiveTrendingTracks()
      .then((freshTracks) => {
        if (freshTracks.length === 0) return;
        writeTrendingCache(freshTracks);
        state.trendingOffline = false;
        if (JSON.stringify(freshTracks) !== JSON.stringify(cached.data)) {
          state.featuredTracks = freshTracks;
          renderTopCharts(freshTracks);
        }
      })
      .catch(() => {
        // Keep showing cached trending tracks without surfacing an error
      });
    return;
  }

  try {
    const tracks = await fetchLiveTrendingTracks();
    if (tracks.length === 0) {
      applyTrendingFallback();
      return;
    }
    state.trendingOffline = false;
    state.featuredTracks = tracks;
    writeTrendingCache(tracks);
    renderTopCharts(tracks);
  } catch (err) {
    console.warn('[Error loading trending tracks]:', err);
    // Backend unreachable: real verified tracks from the built-in catalog, not
    // four placeholder slides that loop forever.
    applyTrendingFallback();
  }
}

function renderTopCharts(tracks) {
  const container = $('top-charts-list');
  if (!container) return;
  container.innerHTML = '';

  (Array.isArray(tracks) ? tracks : []).slice(0, 6).forEach((track, index) => {
    const row = createTrackRow(track, index + 1);
    container.appendChild(row);
  });
}

function createTrackRow(track, rankNumber) {
  if (!track || typeof track !== 'object' || Array.isArray(track)) {
    return document.createDocumentFragment();
  }
  const safeTitle = (track.title !== undefined && track.title !== null && String(track.title) !== '')
    ? String(track.title)
    : 'Unknown Title';
  const safeArtist = (track.artist !== undefined && track.artist !== null && String(track.artist) !== '')
    ? String(track.artist)
    : 'Unknown Artist';
  const safeId = (track.id !== undefined && track.id !== null) ? String(track.id) : '';

  const row = document.createElement('div');
  row.className = 'chart-row';
  row.dataset.trackId = safeId;
  if (track.query) row.dataset.query = String(track.query);
  if (state.currentTrack && state.currentTrack.id === safeId && safeId) {
    row.classList.add('active');
  }

  let thumb = (typeof track.thumbnail === 'string' && track.thumbnail)
    ? track.thumbnail
    : generateFallbackCover(safeTitle, safeArtist);
  if (thumb.includes('hq720.jpg')) {
    thumb = thumb.replace('hq720.jpg', 'hqdefault.jpg');
  }
  const duration = (track.duration_formatted !== undefined && track.duration_formatted !== null && String(track.duration_formatted) !== '')
    ? String(track.duration_formatted)
    : '3:30';
  const rank = String(rankNumber).padStart(2, '0');

  row.innerHTML = `
    <span class="chart-rank">${rank}</span>
    <img src="${escapeHTML(thumb)}" alt="${escapeHTML(safeTitle)}" class="chart-thumb" loading="lazy">
    <div class="chart-info">
      <span class="chart-title">${escapeHTML(safeTitle)}</span>
      <span class="chart-artist">${escapeHTML(safeArtist)}</span>
      ${buildLyricsBadgeHTML(track)}
    </div>
    <span class="chart-time">${escapeHTML(duration)}</span>
    <button class="chart-queue-btn" title="Add to Queue" aria-label="Add to Queue">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" width="16" height="16">
        <line x1="12" y1="5" x2="12" y2="19"></line>
        <line x1="5" y1="12" x2="19" y2="12"></line>
      </svg>
    </button>
    <button class="chart-play-icon" title="Play" aria-label="Play Track">
      <svg viewBox="0 0 24 24" fill="currentColor" width="16" height="16">
        <polygon points="5 3 19 12 5 21 5 3"></polygon>
      </svg>
    </button>
  `;
  setSafeCoverArt(row.querySelector('.chart-thumb'), track);

  // Attach queue button listener with stopPropagation to prevent auto-play
  const queueBtn = row.querySelector('.chart-queue-btn');
  queueBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    addToQueue(track);
  });

  row.addEventListener('click', () => {
    playTrack(track, { startRadio: true, append: false, force: true });
  });

  return row;
}

// ============================================================================
// Queue Management (Workstation "Up Next" Queue Engine)
// ============================================================================
function saveQueueToStorage() {
  try {
    localStorage.setItem('songbuddy_queue', JSON.stringify(state.queue));
  } catch (err) {
    console.warn('[Storage error]:', err);
  }
}

let lastPlaybackSnapshotAt = 0;

function getPlaybackCurrentTime() {
  if (isYTActive && ytPlayer && typeof ytPlayer.getCurrentTime === 'function') {
    const ytTime = Number(ytPlayer.getCurrentTime());
    return Number.isFinite(ytTime) && ytTime >= 0 ? ytTime : 0;
  }
  if (audio && Number.isFinite(audio.currentTime) && audio.currentTime >= 0) {
    return audio.currentTime;
  }
  return 0;
}

function saveRadioQueueToStorage() {
  try {
    const slice = Array.isArray(state.radioQueue) ? state.radioQueue.slice(0, 25) : [];
    localStorage.setItem('songbuddy_radio', JSON.stringify(slice));
  } catch (err) {
    console.warn('[Radio storage error]:', err);
  }
}

function saveNowPlayingToStorage(overrideTime = null) {
  try {
    if (!state.currentTrack) return;
    let timeVal = 0;
    if (typeof overrideTime === 'number' && Number.isFinite(overrideTime) && overrideTime >= 0) {
      timeVal = overrideTime;
    } else if (!state.isPlaying && typeof state.resumeAt === 'number' && state.resumeAt > 0) {
      timeVal = state.resumeAt;
    } else {
      timeVal = getPlaybackCurrentTime();
    }
    localStorage.setItem('songbuddy_now', JSON.stringify({
      track: state.currentTrack,
      time: Math.floor(timeVal * 100) / 100
    }));
  } catch (err) {
    console.warn('[Now playing storage error]:', err);
  }
}

function restoreSavedPlaybackState() {
  let restoredRadio = [];
  try {
    const rawRadio = localStorage.getItem('songbuddy_radio');
    if (rawRadio) {
      const parsedRadio = JSON.parse(rawRadio);
      if (Array.isArray(parsedRadio)) {
        restoredRadio = parsedRadio.map(sanitizeTrackEntry).filter(Boolean).slice(0, 25);
      }
    }
  } catch (err) {
    console.warn('[Radio restore warning]:', err);
    restoredRadio = [];
  }
  state.radioQueue = restoredRadio;

  let restoredTrack = null;
  let restoredTime = 0;
  try {
    const rawNow = localStorage.getItem('songbuddy_now');
    if (rawNow) {
      const parsedNow = JSON.parse(rawNow);
      const cleanNowTrack = parsedNow && parsedNow.track ? sanitizeTrackEntry(parsedNow.track) : null;
      if (cleanNowTrack) {
        restoredTrack = cleanNowTrack;
        const parsedTime = Number(parsedNow.time);
        if (Number.isFinite(parsedTime) && parsedTime > 0) {
          restoredTime = parsedTime;
        }
      }
    }
  } catch (err) {
    console.warn('[Now playing restore warning]:', err);
    restoredTrack = null;
    restoredTime = 0;
  }

  if (restoredTrack) {
    state.resumeAt = restoredTime;
    setTrackPreview(restoredTrack);
    if (restoredTime > 0) {
      updateProgressUI(restoredTime, Number(restoredTrack.duration) || 0);
    }
    // Hydrate lyrics (and the player lyric line) for the restored track even
    // though it stays paused until the user presses play.
    fetchLyrics(restoredTrack);
  } else {
    state.resumeAt = 0;
    setTrackPreview(HERO_SLIDES[3]); // Way Down We Go by default
  }

  if (state.radioQueue.length > 0) {
    const list = $('radio-tracks-list');
    if (list) {
      list.innerHTML = '';
      state.radioQueue.forEach((track, idx) => {
        list.appendChild(createTrackRow(track, idx + 1));
      });
    }
    const radioHeading = $('radio-seed-heading');
    if (radioHeading && state.currentTrack) {
      radioHeading.textContent = `Automix: ${state.currentTrack.title}`;
    }
    renderQueueDrawer();
  }
}

function addToQueue(track, silent = false) {
  if (!track || !track.id) return;

  const trackObj = {
    id: track.id,
    title: track.title || 'Unknown Title',
    artist: track.artist || 'Unknown Artist',
    thumbnail: track.thumbnail || '',
    duration_formatted: track.duration_formatted || '3:30',
    streamUrl: track.streamUrl || ''
  };

  state.queue.push(trackObj);
  saveQueueToStorage();
  updateQueueBadge();
  renderQueueDrawer();

  if (!silent) {
    showToastNotification(`Added "${trackObj.title}" to queue`);
  }
}

function removeFromQueue(index) {
  if (index >= 0 && index < state.queue.length) {
    const removed = state.queue.splice(index, 1)[0];
    saveQueueToStorage();
    updateQueueBadge();
    renderQueueDrawer();
    showToastNotification(`Removed "${removed?.title || 'track'}" from queue`);
  }
}

function clearQueue() {
  if (!state.queue || state.queue.length === 0) return;
  state.queue = [];
  saveQueueToStorage();
  updateQueueBadge();
  renderQueueDrawer();
  showToastNotification('Queue cleared');
}

function removeFromRadioQueue(index) {
  if (state.radioQueue && index >= 0 && index < state.radioQueue.length) {
    const removed = state.radioQueue.splice(index, 1)[0];
    if (removed) {
      markTrackAsPlayed(removed);
      if (removed.id) state.recentSkipIds.add(String(removed.id));
    }
    saveRadioQueueToStorage();
    updateQueueBadge();
    renderQueueDrawer();
    showToastNotification(`Removed "${removed?.title || 'track'}" from Auto Playlist`);
  }
}

function clearRadioQueue() {
  if (!state.radioQueue || state.radioQueue.length === 0) return;
  state.radioQueue.forEach(t => {
    if (t) {
      markTrackAsPlayed(t);
      if (t.id) state.recentSkipIds.add(String(t.id));
    }
  });
  state.radioQueue = [];
  saveRadioQueueToStorage();
  updateQueueBadge();
  renderQueueDrawer();
  showToastNotification('Auto Playlist cleared');
}

function playQueuedTrack(index) {
  if (index >= 0 && index < state.queue.length) {
    const track = state.queue.splice(index, 1)[0];
    saveQueueToStorage();
    updateQueueBadge();
    renderQueueDrawer();
    playTrack(track, { startRadio: false });
  }
}

function updateQueueBadge() {
  const badge = $('queue-count-badge');
  const badgeRow = $('queue-count-badge-row');
  const count = state.queue ? state.queue.length : 0;
  if (badge) {
    badge.textContent = count;
    badge.classList.toggle('hidden', count === 0);
  }
  if (badgeRow) {
    badgeRow.textContent = count;
    badgeRow.classList.toggle('hidden', count === 0);
  }

  const pill = $('queue-pill-count');
  if (pill) {
    const autoCount = state.radioQueue ? state.radioQueue.length : 0;
    if (count > 0 && autoCount > 0) {
      pill.textContent = `${count} queued • ${autoCount} auto`;
    } else if (count > 0) {
      pill.textContent = `${count} ${count === 1 ? 'track' : 'tracks'}`;
    } else if (autoCount > 0) {
      pill.textContent = `${autoCount} recommended`;
    } else {
      pill.textContent = '0 tracks';
    }
  }
}

function openQueueDrawer() {
  const overlay = $('queue-drawer-overlay');
  if (!overlay) return;
  $('pwa-install-toast')?.classList.add('hidden');
  if (isMobileTabLayout()) {
    // Phones: the queue is the second page of the swipeable player surface.
    showMobileNowPlayingTab();
    setMobilePlayerPage('queue');
    renderQueueDrawer();
    return;
  }
  openAccessibleModal(overlay, $('btn-close-queue'));
  updateDockActive('dock-btn-queue');
  renderQueueDrawer();
}

function closeQueueDrawer() {
  const overlay = $('queue-drawer-overlay');
  if (overlay && overlay.classList.contains('sb-mp-embedded')) {
    setMobilePlayerPage('now');
    return;
  }
  if (overlay) {
    closeAccessibleModal(overlay);
  }
  if (window.innerWidth <= 768) {
    updateDockActive(document.body.classList.contains('mobile-tab-explore') ? 'dock-btn-home' : 'dock-btn-music');
  } else if (state.activeView === 'home') {
    updateDockActive('dock-btn-home');
  } else {
    updateDockActive('dock-btn-music');
  }
}

// ============================================================================
// Mobile Dedicated Search & Discovery Drawer
// ============================================================================
let mobileSearchDebounce = null;
// Set while the mobile search drawer closes so restoring focus to the top
// search box cannot immediately reopen the drawer.
let mobileSearchFocusGuard = false;

function isMobileTabLayout() {
  return window.innerWidth <= 768;
}

function showMobileNowPlayingTab() {
  document.body.classList.remove('mobile-tab-explore');
  document.body.classList.remove('dock-popover-open');
  mobilePlayerPage = 'now';
  updateDockActive('dock-btn-music');
  syncMobilePlayerPagesVisibility();
}

function showMobileExploreTab(activeDockId = 'dock-btn-home') {
  document.body.classList.add('mobile-tab-explore');
  document.body.classList.remove('dock-popover-open');
  mobilePlayerPage = 'now';
  updateDockActive(activeDockId);
  syncMobilePlayerPagesVisibility();
}

// Android back button helper: steps back to the Home tab first. Returns true
// when the press was consumed (switched tabs or views).
function goHomeTab() {
  const mobile = isMobileTabLayout();
  if (mobile && !document.body.classList.contains('mobile-tab-explore')) {
    showMobileExploreTab('dock-btn-home');
    switchView('home');
    $('main-feed')?.scrollTo({ top: 0, behavior: getScrollBehavior() });
    return true;
  }
  if (state.activeView !== 'home') {
    switchView('home');
    if (mobile) $('main-feed')?.scrollTo({ top: 0, behavior: getScrollBehavior() });
    return true;
  }
  return false;
}

// On phones the top-nav search box becomes a tap target that opens the
// dedicated search drawer (one search UI instead of two competing inputs).
function syncMobileSearchEntry() {
  const input = $('search-input');
  if (!input) return;
  const mobile = isMobileTabLayout();
  const enteringMobile = mobile && !input.readOnly;
  const leavingMobile = !mobile && input.readOnly;
  if (!enteringMobile && !leavingMobile) return;
  if (mobile) {
    input.readOnly = true;
    input.setAttribute('readonly', '');
    input.setAttribute('inputmode', 'none');
    input.placeholder = 'Search songs, artists, albums...';
    input.setAttribute('aria-label', 'Open search and discovery');
    input.setAttribute('role', 'button');
    $('search-shortcut-badge')?.classList.add('hidden');
    $('search-clear-btn')?.classList.add('hidden');
  } else {
    input.readOnly = false;
    input.removeAttribute('readonly');
    input.setAttribute('inputmode', 'search');
    input.placeholder = 'What do you want to play?';
    input.removeAttribute('aria-label');
    input.removeAttribute('role');
    $('search-shortcut-badge')?.classList.remove('hidden');
  }
}

function updateMobileSearchClearButton(hasText) {
  $('mobile-search-clear')?.classList.toggle('hidden', !hasText);
}

function openMobileSearch(initialQuery = '', options = {}) {
  const overlay = $('mobile-search-drawer');
  if (!overlay) return;
  const focusInput = options.focusInput !== false;
  $('pwa-install-toast')?.classList.add('hidden');
  document.body.classList.remove('dock-popover-open');
  renderRecentSearches();
  const input = $('mobile-search-input');
  const closeBtn = $('btn-close-mobile-search');
  // When opened from a genre card, focus the close button instead of the input
  // so the soft keyboard does not cover the results we just loaded.
  openAccessibleModal(overlay, focusInput ? (input || closeBtn) : (closeBtn || input));
  updateDockActive('dock-btn-home');

  if (input) {
    if (initialQuery) {
      input.value = initialQuery;
    }
    updateMobileSearchClearButton(!!input.value.trim());
    syncRecentsVisibility();
    // Empty query renders "Popular right now" (trending merged with the offline
    // catalog); a leftover query is re-run fresh.
    searchMobileMusic(input.value.trim());
    if (focusInput) {
      setTimeout(() => input.focus({ preventScroll: true }), 150);
    } else {
      input.blur();
    }
  } else {
    searchMobileMusic('');
  }
}

function closeMobileSearch() {
  const overlay = $('mobile-search-drawer');
  const topInput = $('search-input');
  if (overlay) {
    // Keep the top search box from re-opening the drawer when closeAccessibleModal
    // restores focus to it on phones.
    mobileSearchFocusGuard = true;
    try {
      closeAccessibleModal(overlay);
    } finally {
      setTimeout(() => { mobileSearchFocusGuard = false; }, 0);
    }
  }
  // Dropping focus closes the soft keyboard and clears the shared typing class.
  const input = $('mobile-search-input');
  if (input && document.activeElement === input) input.blur();
  if (topInput && document.activeElement === topInput) topInput.blur();
  // Keep the (read-only) top box in step with the last drawer query so reopening
  // the drawer on phones prefills what the user was just looking at.
  if (input && topInput && isMobileTabLayout()) {
    topInput.value = input.value;
    $('search-clear-btn')?.classList.toggle('hidden', !input.value.trim());
  }
  document.body.classList.remove('search-input-focused');
  if (isMobileTabLayout()) {
    updateDockActive(document.body.classList.contains('mobile-tab-explore') ? 'dock-btn-home' : 'dock-btn-music');
  } else {
    updateDockActive(state.activeView === 'home' ? 'dock-btn-home' : 'dock-btn-music');
  }
}

let mobileSearchAbort = null;
let mobileSearchSeq = 0;

// Merge server-provided tracks with the verified offline catalog, de-duplicated
// by YouTube id and cleaned title, so Popular/list fallbacks always have real,
// playable tracks (24 by default) instead of a 4-slide loop.
function mergeWithFallbackCatalog(primaryTracks, limit = 24) {
  const out = [];
  const seenIds = new Set();
  const seenTitles = new Set();
  const push = (track) => {
    if (!track || typeof track !== 'object' || Array.isArray(track) || !track.id) return;
    const id = String(track.id);
    if (seenIds.has(id)) return;
    const clean = getCleanTrackTitle(track.title);
    if (clean && clean.length >= 3 && seenTitles.has(clean)) return;
    seenIds.add(id);
    if (clean && clean.length >= 3) seenTitles.add(clean);
    out.push(track);
  };
  (Array.isArray(primaryTracks) ? primaryTracks : []).forEach(push);
  getFallbackCatalog().forEach(push);
  return out.slice(0, limit);
}

// ---- Step B search surface helpers: recents, link detection, actions -------
const SB_RECENT_SEARCHES_KEY = 'songbuddy_recent_searches_v1';
const SB_RECENT_SEARCHES_MAX = 8;
const SB_URL_IN_TEXT_RE = /https?:\/\/[^\s<>"']+/i;
const SB_BARE_MUSIC_URL_RE = /(?:^|\s)((?:[a-z0-9-]+\.)*(?:youtube\.com|youtu\.be|spotify\.com|music\.apple\.com|soundcloud\.com|deezer\.com|tidal\.com|music\.amazon\.com)\/[^\s<>"']*)/i;

const SB_ICON = {
  play: '<svg viewBox="0 0 24 24" fill="currentColor" width="15" height="15" aria-hidden="true"><polygon points="7 4 20 12 7 20 7 4"></polygon></svg>',
  queue: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" width="15" height="15" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>',
  queued: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" width="15" height="15" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>',
  heart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="15" height="15" aria-hidden="true"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path></svg>',
  share: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="15" height="15" aria-hidden="true"><circle cx="18" cy="5" r="3"></circle><circle cx="6" cy="12" r="3"></circle><circle cx="18" cy="19" r="3"></circle><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"></line><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"></line></svg>',
  wave: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" width="12" height="12" aria-hidden="true"><path d="M4 10v4"></path><path d="M8 7v10"></path><path d="M12 4v16"></path><path d="M16 8v8"></path><path d="M20 10v4"></path></svg>',
  note: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="11" height="11" aria-hidden="true"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" width="20" height="20" aria-hidden="true"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="13" height="13" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><polyline points="12 7 12 12 15 14"></polyline></svg>'
};

function extractMusicUrl(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  let candidate = null;
  const withScheme = raw.match(SB_URL_IN_TEXT_RE);
  if (withScheme) {
    candidate = withScheme[0];
  } else {
    const bare = raw.match(SB_BARE_MUSIC_URL_RE);
    if (bare && bare[1]) candidate = 'https://' + bare[1];
  }
  if (!candidate) return null;
  // Trim punctuation that commonly wraps links in shared text or chat messages.
  candidate = candidate.replace(/[)\].,;!?}>'"]+$/g, '');
  if (!/^https?:\/\//i.test(candidate)) return null;
  if (candidate.length > 2048) return null;
  return candidate;
}

// "Search as text" seed for an unresolvable link: prefer the words around the
// URL in shared text, otherwise pull descriptive words out of the URL path
// slug (e.g. Apple Music's ".../album/coastline/123456" -> "coastline").
// Returns '' when the link carries no readable words at all; callers then let
// the user edit the pasted text instead of searching noise like "tidal com".
const SB_URL_STOP_WORDS = new Set([
  'browse', 'track', 'tracks', 'album', 'albums', 'playlist', 'playlists',
  'artist', 'artists', 'song', 'songs', 'watch', 'list', 'video', 'videos',
  'status', 'share', 'embed', 'intl-de', 'intl-en', 'intl-fr', 'us', 'gb',
  'uk', 'in', 'ca', 'au', 'de', 'fr', 'jp', 'en', 'www', 'm', 'music', 'open'
]);

function linkTextFallbackQuery(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const urlMatch = text.match(SB_URL_IN_TEXT_RE) || text.match(SB_BARE_MUSIC_URL_RE);
  const urlStr = urlMatch ? (urlMatch[0] || urlMatch[1] || '') : '';
  if (!urlStr) return text.slice(0, 180);
  const outside = text.replace(urlStr, ' ').replace(/[^\p{L}\p{N}\s'’-]+/gu, ' ').replace(/\s+/g, ' ').trim();
  if (outside.length >= 2) return outside.slice(0, 180);
  let pathname = '';
  try {
    const parsed = new URL(/^https?:\/\//i.test(urlStr) ? urlStr : 'https://' + urlStr);
    pathname = parsed.pathname || '';
  } catch (e) {
    pathname = urlStr.replace(/^https?:\/\//i, '').replace(/^[^/]*/, '');
  }
  let slug = pathname;
  try { slug = decodeURIComponent(slug); } catch (e) { /* keep raw */ }
  const words = slug
    .split(/[/_+=&.\-?#]+/)
    .map((w) => w.trim())
    .filter((w) => w
      && !SB_URL_STOP_WORDS.has(w.toLowerCase())
      && !/^\d+$/.test(w)
      && !/^pl[a-z0-9_-]{10,}$/i.test(w)
      && !/^[a-z0-9]{16,}$/i.test(w));
  return words.join(' ').slice(0, 180);
}

function getRecentSearches() {
  try {
    // Stored as a plain JSON array of strings; parse directly because
    // safeParseStorageJSON's array mode keeps only object entries.
    const raw = JSON.parse(localStorage.getItem(SB_RECENT_SEARCHES_KEY) || '[]');
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    raw.forEach((item) => {
      if (typeof item !== 'string') return;
      const clean = item.trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push(clean);
    });
    return out.slice(0, SB_RECENT_SEARCHES_MAX);
  } catch (e) {
    return [];
  }
}

function saveRecentSearches(list) {
  try {
    const clean = (Array.isArray(list) ? list : [])
      .filter((q) => typeof q === 'string' && q.trim())
      .map((q) => q.trim())
      .slice(0, SB_RECENT_SEARCHES_MAX);
    localStorage.setItem(SB_RECENT_SEARCHES_KEY, JSON.stringify(clean));
  } catch (e) {
    // Storage may be unavailable in private mode; recents are optional.
  }
}

function rememberRecentSearch(query) {
  const clean = String(query || '').trim();
  if (!clean || extractMusicUrl(clean)) return;
  const key = clean.toLowerCase();
  const next = [clean, ...getRecentSearches().filter((q) => q.toLowerCase() !== key)].slice(0, SB_RECENT_SEARCHES_MAX);
  saveRecentSearches(next);
  renderRecentSearches();
}

function syncRecentsVisibility() {
  const wrap = $('mobile-search-recents');
  if (!wrap) return;
  const input = $('mobile-search-input');
  const hasText = !!(input && input.value.trim());
  const hasRecents = getRecentSearches().length > 0;
  wrap.classList.toggle('hidden', hasText || !hasRecents);
}

function renderRecentSearches() {
  const wrap = $('mobile-search-recents');
  const list = $('mobile-search-recents-list');
  if (!wrap || !list) { syncSettingsHubSearchScreen(); return; }
  list.innerHTML = '';
  getRecentSearches().forEach((q) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'sb-recent-chip';
    chip.dataset.query = q;
    chip.setAttribute('aria-label', `Search again for ${q}`);
    chip.innerHTML = `${SB_ICON.clock}<span>${escapeHTML(q)}</span>`;
    chip.addEventListener('click', () => {
      clearTimeout(mobileSearchDebounce);
      const input = $('mobile-search-input');
      if (input) input.value = q;
      document.querySelectorAll('.mobile-tag').forEach((t) => t.classList.remove('active'));
      updateMobileSearchClearButton(true);
      syncRecentsVisibility();
      searchMobileMusic(q);
      input?.blur();
    });
    list.appendChild(chip);
  });
  syncRecentsVisibility();
  syncSettingsHubSearchScreen();
}

async function requestLinkResolve(url, signal, timeoutMs = 12000) {
  const res = await fetchWithTimeout(
    apiUrl(`/api/link/resolve?url=${encodeURIComponent(url)}`),
    signal ? { signal } : {},
    timeoutMs
  );
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  if (!res.ok) {
    const err = new Error((data && data.error) || `Link resolve failed with status ${res.status}`);
    err.isHttpStatus = true;
    err.status = res.status;
    err.userMessage = (data && typeof data.error === 'string') ? data.error : '';
    throw err;
  }
  if (!data || typeof data !== 'object' || data.ok === false) {
    const err = new Error((data && data.error) || 'Could not resolve that link.');
    err.isHttpStatus = true;
    err.status = 422;
    err.userMessage = (data && typeof data.error === 'string') ? data.error : '';
    throw err;
  }
  return data;
}

function buildLyricsBadgeHTML(track) {
  if (!track || typeof track !== 'object') return '';
  const status = String(track.lyricsStatus || '').toLowerCase();
  const synced = track.hasSyncedLyrics === true || status === 'word' || status === 'synced';
  if (synced) {
    return `<span class="sb-sync-badge">${SB_ICON.wave}Synced lyrics</span>`;
  }
  if (status === 'plain') {
    return `<span class="sb-sync-badge is-plain">${SB_ICON.note}Lyrics</span>`;
  }
  return '';
}

function getSearchTrackDuration(track) {
  if (!track || typeof track !== 'object') return '';
  const formatted = track.duration_formatted ?? track.durationFormatted;
  if (formatted !== undefined && formatted !== null && String(formatted).trim() !== '') {
    return String(formatted).trim();
  }
  const secs = Number(track.duration);
  if (Number.isFinite(secs) && secs > 0) {
    const total = Math.round(secs);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }
  return '';
}

function isTrackQueued(trackOrId) {
  const id = (trackOrId && typeof trackOrId === 'object') ? String(trackOrId.id ?? '') : String(trackOrId ?? '');
  if (!id) return false;
  return Array.isArray(state.queue) && state.queue.some((q) => q && String(q.id) === id);
}

function isTrackSaved(trackOrId) {
  const id = (trackOrId && typeof trackOrId === 'object') ? String(trackOrId.id ?? '') : String(trackOrId ?? '');
  if (!id) return false;
  return Array.isArray(state.likedTracks) && state.likedTracks.some((t) => t && String(t.id) === id);
}

function isTrackCurrent(trackOrId) {
  const id = (trackOrId && typeof trackOrId === 'object') ? String(trackOrId.id ?? '') : String(trackOrId ?? '');
  return !!(id && state.currentTrack && String(state.currentTrack.id) === id);
}

function updateQueueButtonsForTrack(id, queued) {
  const safeId = String(id ?? '');
  if (!safeId) return;
  document.querySelectorAll('[data-search-action="queue"]').forEach((btn) => {
    if (btn.dataset.trackId !== safeId) return;
    btn.classList.toggle('is-queued', !!queued);
    btn.classList.toggle('queued', !!queued);
    btn.setAttribute('aria-pressed', queued ? 'true' : 'false');
    const label = btn.dataset.trackTitle || 'track';
    btn.title = queued ? 'In queue' : 'Add to queue';
    btn.setAttribute('aria-label', queued ? `${label} is in the queue` : `Add ${label} to queue`);
    btn.innerHTML = queued ? SB_ICON.queued : SB_ICON.queue;
  });
}

function updateSaveButtonsForTrack(id) {
  const safeId = String(id ?? '');
  if (!safeId) return;
  const saved = isTrackSaved(safeId);
  document.querySelectorAll('[data-search-action="save"]').forEach((btn) => {
    if (btn.dataset.trackId !== safeId) return;
    btn.classList.toggle('is-saved', saved);
    btn.setAttribute('aria-pressed', saved ? 'true' : 'false');
    const label = btn.dataset.trackTitle || 'track';
    btn.title = saved ? 'Remove from Liked Songs' : 'Save to Liked Songs';
    btn.setAttribute('aria-label', saved ? `Remove ${label} from Liked Songs` : `Save ${label} to Liked Songs`);
  });
}

function refreshSearchCurrentHighlight() {
  document.querySelectorAll('.sb-search-row, .sb-top-result-card, .sb-link-card[data-track-id]').forEach((el) => {
    const id = el.dataset.trackId || '';
    const current = !!(id && state.currentTrack && String(state.currentTrack.id) === id);
    el.classList.toggle('is-current', current);
  });
}

async function shareTrackFromSearch(track) {
  if (!track || !track.id) return;
  const title = track.title || 'Unknown Title';
  const artist = track.artist || 'Unknown Artist';
  const url = (typeof track.source_url === 'string' && /^https?:\/\//i.test(track.source_url))
    ? track.source_url
    : `https://www.youtube.com/watch?v=${encodeURIComponent(String(track.id))}`;
  const shareData = {
    title: `SongBuddy — ${title}`,
    text: `Listening to ${title} by ${artist} on SongBuddy Studio`,
    url
  };
  if (navigator.share) {
    try {
      await navigator.share(shareData);
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      // Other share failures fall back to copying the link.
    }
  }
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(`${shareData.text} • ${shareData.url}`);
      showToastNotification('Track link copied to clipboard');
      return;
    } catch (e) { /* fall through to toast */ }
  }
  showToastNotification(`Shared: ${title}`);
}

function playFromSearch(track, options = {}) {
  if (!track || !track.id) return;
  if (options.rememberQuery) rememberRecentSearch(options.rememberQuery);
  playTrack(track, { startRadio: true, append: false, force: true });
  if (options.fromMobile) closeMobileSearch();
  showToastNotification(`Playing: ${track.title || 'Unknown Title'}`);
  refreshSearchCurrentHighlight();
  updateQueueButtonsForTrack(track.id, isTrackQueued(track));
  updateSaveButtonsForTrack(track.id);
}

function buildCardActionButtonsHTML(track) {
  const id = escapeHTML(String(track.id ?? ''));
  const rawTitle = String(track.title || 'Unknown Title');
  const title = escapeHTML(rawTitle);
  const queued = isTrackQueued(track);
  const saved = isTrackSaved(track);
  return `
    <button type="button" class="sb-play-btn" data-search-action="play" data-track-id="${id}" data-track-title="${title}" aria-label="Play ${title}">
      ${SB_ICON.play}<span>Play</span>
    </button>
    <button type="button" class="sb-icon-btn${queued ? ' is-queued' : ''}" data-search-action="queue" data-track-id="${id}" data-track-title="${title}" aria-pressed="${queued ? 'true' : 'false'}" title="${queued ? 'In queue' : 'Add to queue'}" aria-label="${queued ? `${title} is in the queue` : `Add ${title} to queue`}">
      ${queued ? SB_ICON.queued : SB_ICON.queue}
    </button>
    <button type="button" class="sb-icon-btn${saved ? ' is-saved' : ''}" data-search-action="save" data-track-id="${id}" data-track-title="${title}" aria-pressed="${saved ? 'true' : 'false'}" title="${saved ? 'Remove from Liked Songs' : 'Save to Liked Songs'}" aria-label="${saved ? `Remove ${title} from Liked Songs` : `Save ${title} to Liked Songs`}">
      ${SB_ICON.heart}
    </button>
    <button type="button" class="sb-icon-btn" data-search-action="share" data-track-id="${id}" data-track-title="${title}" title="Share" aria-label="Share ${title}">
      ${SB_ICON.share}
    </button>
  `;
}

function bindSearchTrackActions(container, track, options = {}) {
  if (!container || !track || !track.id) return;
  const id = String(track.id);
  container.querySelectorAll('[data-search-action]').forEach((btn) => {
    if (btn.dataset.trackId !== id) return;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      const action = btn.dataset.searchAction;
      if (action === 'play') {
        playFromSearch(track, options);
      } else if (action === 'queue') {
        const already = isTrackQueued(id);
        if (!already) {
          addToQueue(track);
        } else {
          showToastNotification(`"${track.title || 'Track'}" is already in the queue`);
        }
        updateQueueButtonsForTrack(id, true);
      } else if (action === 'save') {
        toggleLike(track);
        updateSaveButtonsForTrack(id);
      } else if (action === 'share') {
        shareTrackFromSearch(track);
      }
    });
  });
}

function createTopResultCard(track, options = {}) {
  const card = document.createElement('div');
  card.className = 'sb-top-result-card';
  const safeId = String(track.id ?? '');
  const rawTitle = String(track.title || 'Unknown Title');
  const rawArtist = String(track.artist || 'Unknown Artist');
  const title = escapeHTML(rawTitle);
  const artist = escapeHTML(rawArtist);
  const thumb = (typeof track.thumbnail === 'string' && track.thumbnail) ? track.thumbnail : generateFallbackCover(rawTitle, rawArtist);
  const duration = getSearchTrackDuration(track);
  const badge = buildLyricsBadgeHTML(track);
  const eyebrow = escapeHTML(options.eyebrow || 'Top result');
  card.dataset.trackId = safeId;
  card.setAttribute('role', 'button');
  card.tabIndex = 0;
  card.classList.toggle('is-current', isTrackCurrent(safeId));
  card.innerHTML = `
    <div class="sb-top-result-main">
      <div class="sb-top-result-art"><img src="${escapeHTML(thumb)}" alt="${title}" loading="lazy"></div>
      <div class="sb-top-result-info">
        <span class="sb-eyebrow">${eyebrow}</span>
        <span class="sb-top-result-title">${title}</span>
        <span class="sb-top-result-artist">${artist}</span>
        <div class="sb-feedback-meta">
          ${duration ? `<span class="sb-meta-pill">${escapeHTML(duration)}</span>` : ''}
          ${badge}
        </div>
      </div>
    </div>
    <div class="sb-top-result-actions">${buildCardActionButtonsHTML(track)}</div>
  `;
  setSafeCoverArt(card.querySelector('.sb-top-result-art img'), track);
  bindSearchTrackActions(card, track, { fromMobile: !!options.fromMobile, rememberQuery: options.rememberQuery });
  if (options.cardClickPlays !== false) {
    const handlePlay = () => playFromSearch(track, { fromMobile: !!options.fromMobile, rememberQuery: options.rememberQuery });
    card.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      handlePlay();
    });
    card.addEventListener('keydown', (e) => {
      if (e.target !== card) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        handlePlay();
      }
    });
  }
  return card;
}

function createSearchRow(track, options = {}) {
  const row = document.createElement('div');
  row.className = 'sb-search-row';
  const safeId = String(track.id ?? '');
  const safeIdAttr = escapeHTML(safeId);
  const rawTitle = String(track.title || 'Unknown Title');
  const rawArtist = String(track.artist || 'Unknown Artist');
  const title = escapeHTML(rawTitle);
  const artist = escapeHTML(rawArtist);
  const duration = getSearchTrackDuration(track);
  const thumb = (typeof track.thumbnail === 'string' && track.thumbnail) ? track.thumbnail : generateFallbackCover(rawTitle, rawArtist);
  const badge = buildLyricsBadgeHTML(track);
  const queued = isTrackQueued(safeId);
  const saved = isTrackSaved(safeId);
  row.dataset.trackId = safeId;
  row.setAttribute('role', 'button');
  row.tabIndex = 0;
  row.classList.toggle('is-current', isTrackCurrent(safeId));
  row.innerHTML = `
    <div class="sb-search-row-art">
      <img src="${escapeHTML(thumb)}" alt="${title}" loading="lazy">
      ${duration ? `<span class="sb-row-duration">${escapeHTML(duration)}</span>` : ''}
    </div>
    <div class="sb-search-row-info">
      <span class="sb-search-row-title">${title}</span>
      <span class="sb-search-row-artist">${artist}</span>
      ${badge}
    </div>
    <div class="sb-row-actions" role="group" aria-label="Actions for ${title}">
      <button type="button" class="sb-action-btn" data-search-action="play" data-track-id="${safeIdAttr}" data-track-title="${title}" title="Play" aria-label="Play ${title}">${SB_ICON.play}</button>
      <button type="button" class="sb-action-btn${queued ? ' is-queued' : ''}" data-search-action="queue" data-track-id="${safeIdAttr}" data-track-title="${title}" aria-pressed="${queued ? 'true' : 'false'}" title="${queued ? 'In queue' : 'Add to queue'}" aria-label="${queued ? `${title} is in the queue` : `Add ${title} to queue`}">${queued ? SB_ICON.queued : SB_ICON.queue}</button>
      <button type="button" class="sb-action-btn${saved ? ' is-saved' : ''}" data-search-action="save" data-track-id="${safeIdAttr}" data-track-title="${title}" aria-pressed="${saved ? 'true' : 'false'}" title="${saved ? 'Remove from Liked Songs' : 'Save to Liked Songs'}" aria-label="${saved ? `Remove ${title} from Liked Songs` : `Save ${title} to Liked Songs`}">${SB_ICON.heart}</button>
      <button type="button" class="sb-action-btn" data-search-action="share" data-track-id="${safeIdAttr}" data-track-title="${title}" title="Share" aria-label="Share ${title}">${SB_ICON.share}</button>
    </div>
  `;
  setSafeCoverArt(row.querySelector('.sb-search-row-art img'), track);
  bindSearchTrackActions(row, track, { fromMobile: !!options.fromMobile, rememberQuery: options.rememberQuery });
  const handlePlay = () => playFromSearch(track, { fromMobile: !!options.fromMobile, rememberQuery: options.rememberQuery });
  row.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    handlePlay();
  });
  row.addEventListener('keydown', (e) => {
    if (e.target !== row) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handlePlay();
    }
  });
  return row;
}

function renderSearchSkeleton(label, count = 6, options = {}) {
  const statusEl = options.statusEl || $('mobile-search-status');
  const resultsEl = options.resultsEl || $('mobile-search-results');
  if (statusEl && label) statusEl.textContent = label;
  if (!resultsEl) return;
  // Skeleton rows animate at full opacity; do not dim them with `.is-searching`.
  resultsEl.classList.remove('is-searching');
  const rowCount = Math.max(2, Math.min(8, count));
  let html = '';
  if (options.withTopCard !== false) {
    html += `
      <div class="sb-skel-card" aria-hidden="true">
        <div class="sb-skel-card-inner">
          <div class="sb-skel sb-skel-art"></div>
          <div class="sb-skel-lines">
            <div class="sb-skel sb-skel-line sm" style="width:38%"></div>
            <div class="sb-skel sb-skel-line lg" style="width:82%"></div>
            <div class="sb-skel sb-skel-line" style="width:56%"></div>
          </div>
        </div>
        <div class="sb-skel sb-skel-bar"></div>
      </div>`;
  }
  for (let i = 0; i < rowCount; i++) {
    const w1 = 58 + ((i * 13) % 28);
    const w2 = 34 + ((i * 17) % 24);
    html += `
      <div class="sb-skel-row" aria-hidden="true">
        <div class="sb-skel sb-skel-thumb"></div>
        <div class="sb-skel-lines">
          <div class="sb-skel sb-skel-line" style="width:${w1}%"></div>
          <div class="sb-skel sb-skel-line sm" style="width:${w2}%"></div>
        </div>
        <div class="sb-skel sb-skel-pill"></div>
      </div>`;
  }
  resultsEl.innerHTML = html;
}

function renderMobileLinkLoading(url) {
  const statusEl = $('mobile-search-status');
  const resultsEl = $('mobile-search-results');
  if (statusEl) statusEl.textContent = 'Resolving link...';
  if (!resultsEl) return;
  resultsEl.classList.remove('is-searching');
  resultsEl.innerHTML = `
    <div class="sb-link-loading-card" aria-hidden="true">
      <div class="sb-skel sb-skel-line sm" style="width:34%"></div>
      <div class="sb-skel-card-inner">
        <div class="sb-skel sb-skel-link-art"></div>
        <div class="sb-skel-lines">
          <div class="sb-skel sb-skel-line lg" style="width:76%"></div>
          <div class="sb-skel sb-skel-line" style="width:48%"></div>
        </div>
      </div>
      <div class="sb-skel sb-skel-bar"></div>
    </div>
    <p class="sb-link-card-msg" style="margin:10px 4px 0;word-break:break-all;">Looking up ${escapeHTML(url)}</p>
  `;
}

function renderMobileLinkError(url, message, options = {}) {
  const statusEl = $('mobile-search-status');
  const resultsEl = $('mobile-search-results');
  if (statusEl) statusEl.textContent = "Couldn't open that link";
  if (!resultsEl) return;
  resultsEl.classList.remove('is-searching');
  resultsEl.innerHTML = '';
  const text = message || "We couldn't read that link. Check it, or search for the song by name.";
  const raw = String(options.retryQuery || url || '').trim();
  const card = document.createElement('div');
  card.className = 'sb-link-error-card';
  card.innerHTML = `
    <div class="sb-link-error-head">
      <span class="sb-link-error-icon" aria-hidden="true">!</span>
      <div>
        <div class="sb-link-error-title">Couldn't open that link</div>
        <div class="sb-link-error-url">${escapeHTML(url)}</div>
      </div>
    </div>
    <p class="sb-link-error-text">${escapeHTML(text)}</p>
    <div class="sb-link-error-actions">
      <button type="button" class="sb-ghost-btn" data-link-error-action="retry">Try again</button>
      <button type="button" class="sb-ghost-btn" data-link-error-action="text">Search as text</button>
    </div>
  `;
  resultsEl.appendChild(card);
  card.querySelector('[data-link-error-action="retry"]')?.addEventListener('click', () => {
    if (!raw) return;
    const input = $('mobile-search-input');
    if (input && input.value.trim() !== raw) input.value = raw;
    updateMobileSearchClearButton(true);
    syncRecentsVisibility();
    searchMobileMusic(raw);
  });
  card.querySelector('[data-link-error-action="text"]')?.addEventListener('click', () => {
    if (!raw) return;
    const seed = linkTextFallbackQuery(raw);
    const input = $('mobile-search-input');
    if (!seed) {
      // The link carries no readable words (e.g. a Tidal track ID): hand the
      // pasted text back to the user, selected, so they can type over it.
      if (input) {
        input.value = raw;
        updateMobileSearchClearButton(true);
        syncRecentsVisibility();
        input.focus();
        try { input.select(); } catch (e) { /* ignore */ }
      }
      showToastNotification('Edit the search text and press Enter');
      return;
    }
    if (input) input.value = seed;
    updateMobileSearchClearButton(true);
    syncRecentsVisibility();
    searchMobileMusic(seed, { forceText: true });
  });
}

function createLinkResultCard(resolved, options = {}) {
  const card = document.createElement('div');
  card.className = 'sb-link-card';
  const platform = String(resolved.platform || 'link');
  const label = String(resolved.platformLabel || platform);
  const title = String(resolved.title || 'Shared track');
  const artist = String(resolved.artist || '');
  const message = String(resolved.message || '');
  const kind = String(resolved.kind || 'track');
  const hasTrack = !!(resolved.track && resolved.track.id);
  const thumb = (typeof resolved.thumbnail === 'string' && resolved.thumbnail)
    ? resolved.thumbnail
    : generateFallbackCover(title, artist || label);
  card.dataset.platform = platform;
  if (hasTrack) card.dataset.trackId = String(resolved.track.id);
  card.innerHTML = `
    <div class="sb-link-card-top">
      <span class="sb-link-platform" data-platform="${escapeHTML(platform)}">${escapeHTML(label)}</span>
      <span class="sb-link-kind">${escapeHTML(kind)}</span>
    </div>
    <div class="sb-link-card-main">
      <div class="sb-link-card-art"><img src="${escapeHTML(thumb)}" alt="${escapeHTML(title)}" loading="lazy"></div>
      <div class="sb-link-card-info">
        <span class="sb-link-card-title">${escapeHTML(title)}</span>
        ${artist ? `<span class="sb-link-card-sub">${escapeHTML(artist)}</span>` : ''}
        ${message ? `<p class="sb-link-card-msg">${escapeHTML(message)}</p>` : ''}
      </div>
    </div>
    ${hasTrack ? `<div class="sb-top-result-actions">${buildCardActionButtonsHTML(resolved.track)}</div>` : ''}
  `;
  const img = card.querySelector('.sb-link-card-art img');
  if (img) {
    if (hasTrack) {
      setSafeCoverArt(img, resolved.track);
    } else {
      img.addEventListener('error', () => {
        img.onerror = null;
        img.src = generateFallbackCover(title, artist || label);
      }, { once: true });
    }
  }
  if (hasTrack) {
    const track = resolved.track;
    bindSearchTrackActions(card, track, { fromMobile: !!options.fromMobile, rememberQuery: options.rememberQuery });
    if (options.cardClickPlays !== false) {
      card.style.cursor = 'pointer';
      const handlePlay = () => playFromSearch(track, { fromMobile: !!options.fromMobile, rememberQuery: options.rememberQuery });
      card.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        handlePlay();
      });
      card.addEventListener('keydown', (e) => {
        if (e.target !== card) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handlePlay();
        }
      });
    }
  }
  return card;
}

function renderMobileLinkResult(resolved, relatedTracks, options = {}) {
  const statusEl = $('mobile-search-status');
  const resultsEl = $('mobile-search-results');
  if (!resultsEl) return;
  const platform = resolved.platform || 'link';
  const isYoutube = platform === 'youtube';
  const directTrack = options.directTrack || (isYoutube && resolved.track && resolved.track.id ? resolved.track : null);
  const directId = directTrack && directTrack.id ? String(directTrack.id) : '';
  const rememberQuery = options.rememberQuery || resolved.query || '';
  const fromMobile = options.fromMobile !== false;

  resultsEl.classList.remove('is-searching');
  resultsEl.innerHTML = '';

  if (statusEl) {
    statusEl.textContent = options.loadingRelated
      ? (isYoutube ? 'Shared track — finding more like this...' : 'Shared link — finding it on SongBuddy...')
      : (isYoutube ? 'Shared track' : 'Shared link');
  }

  resultsEl.appendChild(createLinkResultCard(resolved, {
    fromMobile,
    rememberQuery,
    cardClickPlays: !!directTrack
  }));

  if (options.loadingRelated) {
    const sk = document.createElement('div');
    sk.className = 'sb-related-skeleton';
    sk.setAttribute('aria-hidden', 'true');
    sk.innerHTML = Array.from({ length: 3 }).map((_, i) => {
      const w1 = 56 + i * 9;
      const w2 = 32 + i * 6;
      return `
        <div class="sb-skel-row">
          <div class="sb-skel sb-skel-thumb"></div>
          <div class="sb-skel-lines">
            <div class="sb-skel sb-skel-line" style="width:${w1}%"></div>
            <div class="sb-skel sb-skel-line sm" style="width:${w2}%"></div>
          </div>
          <div class="sb-skel sb-skel-pill"></div>
        </div>`;
    }).join('');
    resultsEl.appendChild(sk);
    return;
  }

  const seen = new Set();
  if (directId) seen.add(directId);
  const related = [];
  (Array.isArray(relatedTracks) ? relatedTracks : []).forEach((t) => {
    if (!t || typeof t !== 'object' || Array.isArray(t) || !t.id) return;
    const id = String(t.id);
    if (seen.has(id)) return;
    seen.add(id);
    related.push(t);
  });

  if (!directId && related.length === 0) {
    const nomatch = document.createElement('div');
    nomatch.className = 'sb-link-nomatch';
    const cleanTitle = String(resolved.title || 'this link');
    nomatch.innerHTML = `
      <p class="sb-link-nomatch-title">No match for "${escapeHTML(cleanTitle)}" in SongBuddy yet.</p>
      <p class="sb-search-empty-text">Try a different spelling or edit the search text.</p>
      <button type="button" class="sb-ghost-btn" data-link-nomatch-action="edit">Edit search</button>
    `;
    nomatch.querySelector('[data-link-nomatch-action="edit"]')?.addEventListener('click', () => {
      const seed = String(resolved.query || cleanTitle).trim();
      const input = $('mobile-search-input');
      if (input) {
        input.value = seed;
        updateMobileSearchClearButton(!!seed);
        syncRecentsVisibility();
        input.focus();
        try { input.select(); } catch (e) { /* ignore */ }
      }
    });
    resultsEl.appendChild(nomatch);
    return;
  }

  if (directId) {
    if (related.length === 0) return;
    const labelEl = document.createElement('div');
    labelEl.className = 'sb-section-label';
    labelEl.textContent = 'More like this';
    resultsEl.appendChild(labelEl);
    related.slice(0, 10).forEach((track) => {
      resultsEl.appendChild(createSearchRow(track, { fromMobile, rememberQuery }));
    });
    return;
  }

  const labelEl = document.createElement('div');
  labelEl.className = 'sb-section-label';
  labelEl.textContent = 'Best match on SongBuddy';
  resultsEl.appendChild(labelEl);
  resultsEl.appendChild(createTopResultCard(related[0], {
    fromMobile,
    eyebrow: 'Best match',
    rememberQuery
  }));
  if (related.length > 1) {
    const restLabel = document.createElement('div');
    restLabel.className = 'sb-section-label';
    restLabel.textContent = 'More songs';
    resultsEl.appendChild(restLabel);
    related.slice(1).forEach((track) => {
      resultsEl.appendChild(createSearchRow(track, { fromMobile, rememberQuery }));
    });
  }
}

async function resolveAndRenderMobileLink(linkUrl, rawQuery, seq, activeController, isCurrent) {
  renderMobileLinkLoading(linkUrl);

  const requestResolve = (timeoutMs) => requestLinkResolve(linkUrl, activeController.signal, timeoutMs);
  let resolved = null;
  try {
    try {
      resolved = await requestResolve(12000);
    } catch (firstErr) {
      if (!isCurrent() || (firstErr && firstErr.name === 'AbortError')) return;
      // 4xx errors are definitive (unsupported host, bad link); 5xx/network get one retry.
      if (firstErr && firstErr.isHttpStatus && firstErr.status < 500) throw firstErr;
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (!isCurrent()) return;
      try {
        resolved = await requestResolve(9000);
      } catch (secondErr) {
        if (!isCurrent() || (secondErr && secondErr.name === 'AbortError')) return;
        if (switchToHostedBackendIfNeeded()) {
          resolved = await requestResolve(10000);
        } else {
          throw secondErr;
        }
      }
    }
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    if (!isCurrent()) return;
    console.warn('Link resolve error:', err);
    const friendlyStatus = !!(err && err.isHttpStatus && err.status >= 400 && err.status < 500);
    const message = friendlyStatus
      ? ((err && (err.userMessage || err.message)) || "We couldn't read that link.")
      : "We couldn't reach the link service right now. Check your connection and try again.";
    renderMobileLinkError(linkUrl, message, { retryQuery: rawQuery || linkUrl });
    return;
  }
  if (!isCurrent()) return;

  const directTrack = (resolved && resolved.platform === 'youtube' && resolved.track && resolved.track.id)
    ? resolved.track
    : null;
  const rememberQuery = String(resolved.query || '');
  // Paint the resolved card plus a related-results skeleton right away.
  renderMobileLinkResult(resolved, [], {
    fromMobile: true,
    loadingRelated: true,
    directTrack,
    rememberQuery
  });

  const relatedQuery = rememberQuery.trim();
  if (!relatedQuery) {
    renderMobileLinkResult(resolved, [], { fromMobile: true, loadingRelated: false, directTrack, rememberQuery });
    return;
  }

  let related = [];
  try {
    const res = await fetchWithTimeout(
      apiUrl(`/api/search?q=${encodeURIComponent(relatedQuery)}&limit=12`),
      { signal: activeController.signal },
      10000
    );
    if (res.ok) {
      const data = await res.json();
      related = Array.isArray(data)
        ? data.filter((t) => t && typeof t === 'object' && !Array.isArray(t) && t.id)
        : [];
      if (related.length) saveCachedSearchResults(relatedQuery, related);
    }
  } catch (e) {
    if (e && e.name === 'AbortError') return;
    // Related tracks are optional; the resolved link card stays usable without them.
  }
  if (!isCurrent()) return;
  renderMobileLinkResult(resolved, related, {
    fromMobile: true,
    loadingRelated: false,
    directTrack,
    rememberQuery
  });
}

function renderMobileSearchRows(tracks, container, options = {}) {
  if (!container) return;
  (Array.isArray(tracks) ? tracks : []).forEach((track) => {
    if (!track || typeof track !== 'object' || Array.isArray(track) || !track.id) return;
    container.appendChild(createSearchRow(track, {
      fromMobile: options.fromMobile !== false,
      rememberQuery: options.rememberQuery || undefined
    }));
  });
}

function renderMobileSearchResults(tracks, label, options = {}) {
  const statusEl = $('mobile-search-status');
  const resultsEl = $('mobile-search-results');
  if (statusEl && label) statusEl.textContent = label;
  if (!resultsEl) return;
  const searching = !!options.searching;
  resultsEl.classList.toggle('is-searching', searching);
  resultsEl.innerHTML = '';

  const list = (Array.isArray(tracks) ? tracks : []).filter((t) => t && typeof t === 'object' && !Array.isArray(t) && t.id);
  if (!list.length) return;

  const fromMobile = options.fromMobile !== false;
  const rememberQuery = options.rememberQuery || '';
  const showTop = options.showTop !== false;

  let rest = list;
  if (showTop) {
    resultsEl.appendChild(createTopResultCard(list[0], {
      fromMobile,
      eyebrow: options.eyebrow || (searching ? 'Top result' : 'Top result'),
      rememberQuery: rememberQuery || undefined
    }));
    rest = list.slice(1);
    if (rest.length > 0) {
      const labelEl = document.createElement('div');
      labelEl.className = 'sb-section-label';
      labelEl.textContent = options.restLabel || 'More songs';
      resultsEl.appendChild(labelEl);
    }
  }
  rest.forEach((track) => {
    resultsEl.appendChild(createSearchRow(track, {
      fromMobile,
      rememberQuery: rememberQuery || undefined
    }));
  });

  if (options.skeleton) {
    const sk = document.createElement('div');
    sk.className = 'sb-related-skeleton';
    sk.setAttribute('aria-hidden', 'true');
    sk.innerHTML = Array.from({ length: 2 }).map(() => `
      <div class="sb-skel-row">
        <div class="sb-skel sb-skel-thumb"></div>
        <div class="sb-skel-lines">
          <div class="sb-skel sb-skel-line" style="width:62%"></div>
          <div class="sb-skel sb-skel-line sm" style="width:40%"></div>
        </div>
      </div>`).join('');
    resultsEl.appendChild(sk);
  }
}

// Instant, synchronous feedback while the user types: paint built-in catalog
// matches for the new query right away, show a link-loading card for pasted
// URLs, or dim the rows already on screen so the list never collapses.
function previewMobileSearch(rawQuery) {
  const statusEl = $('mobile-search-status');
  const resultsEl = $('mobile-search-results');
  const cleanQuery = (rawQuery || '').trim();
  if (!cleanQuery) {
    if (statusEl) statusEl.textContent = 'Loading popular picks...';
    return;
  }
  if (!resultsEl) return;
  const previewUrl = extractMusicUrl(cleanQuery);
  if (previewUrl) {
    renderMobileLinkLoading(previewUrl);
    return;
  }
  const local = searchFallbackCatalog(cleanQuery, 12);
  if (local.length > 0) {
    const label = `Matches for "${cleanQuery}" — searching online...`;
    renderMobileSearchResults(local, label, { searching: true, showTop: false, rememberQuery: cleanQuery });
  } else {
    resultsEl.classList.add('is-searching');
    if (statusEl) statusEl.textContent = `Searching for "${cleanQuery}"...`;
  }
}

function renderMobileSearchErrorCard(cleanQuery, options = {}) {
  const statusEl = $('mobile-search-status');
  const resultsEl = $('mobile-search-results');
  const localTracks = Array.isArray(options.localTracks) ? options.localTracks : [];
  const cachedTracks = Array.isArray(options.cachedTracks) ? options.cachedTracks : [];
  if (statusEl) {
    statusEl.textContent = localTracks.length
      ? `Offline — built-in matches for "${cleanQuery}"`
      : (cachedTracks.length ? `Offline — saved results for "${cleanQuery}"` : 'Search unavailable');
  }
  if (!resultsEl) return;
  resultsEl.classList.remove('is-searching');
  const serverLabel = (window.songBuddyApi && (window.songBuddyApi.baseUrl || window.songBuddyApi.hostedBase)) || 'the SongBuddy server';
  resultsEl.innerHTML = '';
  const card = document.createElement('div');
  card.className = 'mobile-search-error-card';
  card.innerHTML = `
    <div class="mobile-search-error-head">
      <span class="mobile-search-error-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="18" height="18">
          <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path>
          <line x1="12" y1="9" x2="12" y2="13"></line>
          <line x1="12" y1="17" x2="12.01" y2="17"></line>
        </svg>
      </span>
      <span class="mobile-search-error-title">Couldn't reach the search service</span>
    </div>
    <p class="mobile-search-error-text">We couldn't reach the backend to search for "${escapeHTML(cleanQuery)}". Check your internet connection and retry.</p>
    <p class="mobile-search-error-server">Server: <code>${escapeHTML(serverLabel)}</code></p>
    <div class="mobile-search-error-actions">
      <button type="button" class="mobile-search-error-btn primary" id="mobile-search-retry-btn">Retry search</button>
      <button type="button" class="mobile-search-error-btn" id="mobile-search-server-btn">Server settings</button>
    </div>
  `;
  resultsEl.appendChild(card);

  card.querySelector('#mobile-search-retry-btn')?.addEventListener('click', () => {
    searchMobileMusic(cleanQuery);
  });
  card.querySelector('#mobile-search-server-btn')?.addEventListener('click', () => {
    if (typeof window.openServerSettings === 'function') {
      window.openServerSettings();
    } else {
      showToastNotification('Server settings are unavailable right now.');
    }
  });

  const offlineLabel = document.createElement('div');
  offlineLabel.className = 'mobile-search-section-label';
  if (localTracks.length > 0) {
    offlineLabel.textContent = `Built-in matches for "${cleanQuery}"`;
  } else if (cachedTracks.length > 0) {
    offlineLabel.textContent = `Saved results for "${cleanQuery}"`;
  } else {
    offlineLabel.textContent = 'Popular picks while offline (not search results)';
  }
  resultsEl.appendChild(offlineLabel);
  renderMobileSearchRows(
    localTracks.length > 0 ? localTracks : (cachedTracks.length > 0 ? cachedTracks : getFallbackCatalog().slice(0, 16)),
    resultsEl,
    { fromMobile: true, rememberQuery: cleanQuery }
  );
}

async function searchMobileMusic(query, opts = {}) {
  const statusEl = $('mobile-search-status');
  const resultsEl = $('mobile-search-results');
  const rawQuery = typeof query === 'string' ? query : '';
  const cleanQuery = rawQuery.trim();
  const seq = ++mobileSearchSeq;

  updateMobileSearchClearButton(!!cleanQuery);
  syncRecentsVisibility();

  if (!cleanQuery) {
    if (mobileSearchAbort) {
      mobileSearchAbort.abort();
      mobileSearchAbort = null;
    }
    const hasFeatured = Array.isArray(state.featuredTracks) && state.featuredTracks.length > 0;
    const hasLiveFeatured = hasFeatured && !state.trendingOffline;
    const initialList = mergeWithFallbackCatalog(hasFeatured ? state.featuredTracks : [], 24);
    const landingOptions = { eyebrow: 'Trending now', restLabel: 'More to explore', rememberQuery: '' };
    renderMobileSearchResults(
      initialList,
      hasLiveFeatured ? 'Popular right now' : 'Popular picks (offline catalog)',
      landingOptions
    );

    // Refresh live trending in the background; the merged catalog list above
    // stays visible if the request fails.
    fetchWithTimeout(apiUrl('/api/trending'), {}, 6000)
      .then(r => (r.ok ? r.json() : null))
      .then(trending => {
        if (seq !== mobileSearchSeq) return;
        const inputNow = $('mobile-search-input');
        if (inputNow && inputNow.value.trim()) return; // user started typing
        if (!Array.isArray(trending) || trending.length === 0) {
          state.trendingOffline = true;
          renderMobileSearchResults(mergeWithFallbackCatalog([], 24), 'Popular picks (offline catalog)', landingOptions);
          return;
        }
        state.trendingOffline = false;
        renderMobileSearchResults(mergeWithFallbackCatalog(trending, 24), 'Popular right now', landingOptions);
      })
      .catch(() => {
        if (seq !== mobileSearchSeq) return;
        const inputNow = $('mobile-search-input');
        if (inputNow && inputNow.value.trim()) return;
        state.trendingOffline = true;
        renderMobileSearchResults(mergeWithFallbackCatalog([], 24), 'Popular picks (offline catalog)', landingOptions);
      });
    return;
  }

  if (mobileSearchAbort) {
    mobileSearchAbort.abort();
  }
  mobileSearchAbort = new AbortController();
  const activeController = mobileSearchAbort;
  const isCurrent = () => !activeController.signal.aborted && seq === mobileSearchSeq;

  const linkUrl = opts.forceText ? null : extractMusicUrl(cleanQuery);
  if (linkUrl) {
    await resolveAndRenderMobileLink(linkUrl, rawQuery, seq, activeController, isCurrent);
    return;
  }

  const localMatches = searchFallbackCatalog(cleanQuery, 12);
  const cachedMatches = getCachedSearchResults(cleanQuery);

  if (localMatches.length > 0) {
    renderMobileSearchResults(localMatches, `Matches for "${cleanQuery}" — searching online...`, {
      searching: true,
      showTop: false,
      rememberQuery: cleanQuery
    });
  } else if (cachedMatches.length > 0) {
    renderMobileSearchResults(cachedMatches, `Saved results for "${cleanQuery}" — updating...`, {
      searching: true,
      showTop: false,
      rememberQuery: cleanQuery
    });
  } else {
    renderSearchSkeleton(`Searching for "${cleanQuery}"...`, 6, { statusEl, resultsEl });
  }

  const requestSearch = async (timeoutMs) => {
    const res = await fetchWithTimeout(
      apiUrl(`/api/search?q=${encodeURIComponent(cleanQuery)}&limit=20`),
      { signal: activeController.signal },
      timeoutMs
    );
    if (!res.ok) {
      const httpErr = new Error('Search failed with status ' + res.status);
      httpErr.isHttpStatus = true;
      httpErr.status = res.status;
      throw httpErr;
    }
    const data = await res.json();
    return Array.isArray(data)
      ? data.filter((t) => t && typeof t === 'object' && !Array.isArray(t) && t.id)
      : [];
  };

  // After a few seconds of waiting, say so instead of leaving a stale label.
  const slowSearchTimer = setTimeout(() => {
    if (!isCurrent() || !statusEl) return;
    statusEl.textContent = `Still searching for "${cleanQuery}" — slow connection...`;
  }, 6000);

  try {
    let tracks;
    try {
      tracks = await requestSearch(12000);
    } catch (firstErr) {
      if (!isCurrent() || (firstErr && firstErr.name === 'AbortError')) return;
      // 4xx means the request itself is wrong; 5xx/gateway errors are worth one retry.
      if (firstErr && firstErr.isHttpStatus && firstErr.status < 500) throw firstErr;
      // One short retry for timeouts / dropped connections (wakes cold serverless functions).
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (!isCurrent()) return;
      try {
        tracks = await requestSearch(8000);
      } catch (secondErr) {
        if (!isCurrent() || (secondErr && secondErr.name === 'AbortError')) return;
        // A dead saved LAN server can heal itself by switching to SongBuddy Cloud.
        if (switchToHostedBackendIfNeeded()) {
          tracks = await requestSearch(10000);
        } else {
          throw secondErr;
        }
      }
    }
    clearTimeout(slowSearchTimer);
    if (!isCurrent()) return;

    if (tracks.length > 0) {
      saveCachedSearchResults(cleanQuery, tracks);
      renderMobileSearchResults(tracks, `Results for "${cleanQuery}"`, {
        rememberQuery: cleanQuery,
        eyebrow: 'Top result',
        restLabel: 'More songs'
      });
    } else {
      const localNow = searchFallbackCatalog(cleanQuery, 12);
      if (localNow.length > 0) {
        renderMobileSearchResults(localNow, `Built-in matches for "${cleanQuery}" (offline catalog)`, {
          rememberQuery: cleanQuery,
          eyebrow: 'Top result',
          restLabel: 'More songs'
        });
      } else {
        if (statusEl) statusEl.textContent = `No matches for "${cleanQuery}"`;
        if (resultsEl) {
          resultsEl.classList.remove('is-searching');
          resultsEl.innerHTML = `
            <div class="sb-search-empty">
              <span class="sb-search-empty-icon" aria-hidden="true">${SB_ICON.search}</span>
              <p class="sb-search-empty-title">No tracks found for "${escapeHTML(cleanQuery)}"</p>
              <p class="sb-search-empty-text">Try checking the spelling, a shorter query, or search by artist name.</p>
            </div>`;
        }
      }
    }
  } catch (e) {
    clearTimeout(slowSearchTimer);
    if (e && e.name === 'AbortError') return;
    if (!isCurrent()) return;
    console.warn('Mobile search error:', e);
    const freshLocal = searchFallbackCatalog(cleanQuery, 12);
    const freshCached = getCachedSearchResults(cleanQuery);
    renderMobileSearchErrorCard(cleanQuery, {
      localTracks: freshLocal.length ? freshLocal : localMatches,
      cachedTracks: freshCached.length ? freshCached : cachedMatches
    });
  }
}

function playRadioTrack(index) {
  if (index >= 0 && index < state.radioQueue.length) {
    const track = state.radioQueue.splice(index, 1)[0];
    saveRadioQueueToStorage();
    updateQueueBadge();
    renderQueueDrawer();
    playTrack(track, { startRadio: false });
    if (state.radioQueue.length < 8) {
      loadRadioQueue(track.id, { append: true });
    }
    showToastNotification(`Playing: ${track.title}`);
  }
}

function renderQueueDrawer() {
  // 1. Synchronize Autoplay Switch
  const autoplaySwitch = $('queue-autoplay-switch');
  if (autoplaySwitch) {
    autoplaySwitch.checked = (state.autoplay !== false);
  }

  // 2. Update Now Playing card inside queue drawer
  const npTitle = $('queue-np-title');
  const npArtist = $('queue-np-artist');
  const npThumb = $('queue-np-thumb');
  const npEq = $('queue-np-eq');

  if (state.currentTrack) {
    if (npTitle) npTitle.textContent = state.currentTrack.title || 'Unknown Title';
    if (npArtist) npArtist.textContent = state.currentTrack.artist || 'Unknown Artist';
    if (npThumb) setSafeCoverArt(npThumb, state.currentTrack);
    if (npEq) npEq.style.opacity = state.isPlaying ? '1' : '0.4';
  } else {
    if (npTitle) npTitle.textContent = 'No track playing';
    if (npArtist) npArtist.textContent = 'Choose a song to start listening';
    if (npEq) npEq.style.opacity = '0.2';
  }

  // 3. Update Manual Next Up Queue
  const listContainer = $('queue-items-list');
  const manualCountBadge = $('queue-manual-count');
  const clearBtn = $('btn-clear-queue');
  const manualCount = state.queue ? state.queue.length : 0;

  if (clearBtn) {
    clearBtn.style.display = manualCount > 0 ? 'inline-flex' : 'none';
  }

  if (manualCountBadge) {
    if (manualCount > 0) {
      manualCountBadge.textContent = `${manualCount}`;
      manualCountBadge.style.display = 'inline-block';
    } else {
      manualCountBadge.style.display = 'none';
    }
  }

  if (listContainer) {
    listContainer.innerHTML = '';
    if (manualCount > 0) {
      state.queue.forEach((track, index) => {
        if (!track || typeof track !== 'object' || Array.isArray(track)) return;
        const safeTitle = (track.title !== undefined && track.title !== null && String(track.title) !== '') ? String(track.title) : 'Unknown Title';
        const safeArtist = (track.artist !== undefined && track.artist !== null && String(track.artist) !== '') ? String(track.artist) : 'Unknown Artist';
        const item = document.createElement('div');
        item.className = 'queue-item-row';

        let thumb = (typeof track.thumbnail === 'string' && track.thumbnail) ? track.thumbnail : generateFallbackCover(safeTitle, safeArtist);
        if (thumb.includes('hq720.jpg')) {
          thumb = thumb.replace('hq720.jpg', 'hqdefault.jpg');
        }
        const duration = (track.duration_formatted !== undefined && track.duration_formatted !== null && String(track.duration_formatted) !== '') ? String(track.duration_formatted) : '3:30';

        item.innerHTML = `
          <span class="queue-item-order">${index + 1}</span>
          <img src="${escapeHTML(thumb)}" alt="${escapeHTML(safeTitle)}" class="queue-item-thumb" loading="lazy">
          <div class="queue-item-info">
            <span class="queue-item-title">${escapeHTML(safeTitle)}</span>
            <span class="queue-item-artist">${escapeHTML(safeArtist)}</span>
          </div>
          <span class="queue-item-time">${escapeHTML(duration)}</span>
          <button class="queue-item-play-btn" title="Play Now" aria-label="Play Now">
            <svg viewBox="0 0 24 24" fill="currentColor" width="15" height="15">
              <polygon points="5 3 19 12 5 21 5 3"></polygon>
            </svg>
          </button>
          <button class="queue-item-remove-btn" title="Remove from queue" aria-label="Remove from queue">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" width="15" height="15">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        `;
        setSafeCoverArt(item.querySelector('.queue-item-thumb'), track);

        item.querySelector('.queue-item-play-btn')?.addEventListener('click', (e) => {
          e.stopPropagation();
          playQueuedTrack(index);
        });

        item.querySelector('.queue-item-remove-btn')?.addEventListener('click', (e) => {
          e.stopPropagation();
          removeFromQueue(index);
        });

        item.addEventListener('click', () => {
          playQueuedTrack(index);
        });

        listContainer.appendChild(item);
      });
    } else {
      // Manual queue is empty
      if ((state.radioQueue && state.radioQueue.length > 0) || state.radioLoading) {
        listContainer.innerHTML = `
          <div class="queue-manual-empty-hint">
            Priority queue is empty. Recommended tracks in <strong>Auto Playlist</strong> below will play next.
          </div>
        `;
      } else {
        listContainer.innerHTML = `
          <div class="queue-empty-state">
            <div class="queue-empty-icon">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" width="26" height="26">
                <line x1="8" y1="6" x2="21" y2="6"></line>
                <line x1="8" y1="12" x2="21" y2="12"></line>
                <line x1="8" y1="18" x2="21" y2="18"></line>
                <circle cx="4" cy="6" r="1.5" fill="currentColor"></circle>
                <circle cx="4" cy="12" r="1.5" fill="currentColor"></circle>
                <circle cx="4" cy="18" r="1.5" fill="currentColor"></circle>
              </svg>
            </div>
            <span class="queue-empty-title">Your Queue is Empty</span>
            <p class="queue-empty-subtitle">Tap the <strong>+</strong> icon on any song in Top Charts or Search to queue it up next.</p>
          </div>
        `;
      }
    }
  }

  // 4. Render Auto Playlist Continuous Recommendations
  const autoListContainer = $('queue-auto-list');
  const autoHeader = $('queue-auto-header');
  const autoDesc = $('queue-auto-desc');

  if (autoListContainer) {
    autoListContainer.innerHTML = '';

    if (state.radioLoading) {
      if (autoHeader) autoHeader.style.display = 'flex';
      autoListContainer.innerHTML = `
        <div class="queue-auto-loading">
          <div class="queue-auto-spinner"></div>
          <span>Curating continuous recommendations...</span>
        </div>
      `;
    } else if (state.radioQueue && state.radioQueue.length > 0) {
      if (autoHeader) autoHeader.style.display = 'flex';
      if (autoDesc) {
        if (state.radioOffline) {
          autoDesc.textContent = 'Offline picks from the built-in catalog (server unavailable)';
        } else {
          autoDesc.textContent = state.currentTrack
            ? `Continuous radio matching "${state.currentTrack.title}" vibe`
            : 'Continuous radio recommendations';
        }
      }

      state.radioQueue.forEach((track, index) => {
        const row = document.createElement('div');
        row.className = 'queue-auto-row';

        let thumb = track.thumbnail || generateFallbackCover(track.title, track.artist);
        if (thumb.includes('hq720.jpg')) {
          thumb = thumb.replace('hq720.jpg', 'hqdefault.jpg');
        }

        row.innerHTML = `
          <span class="queue-auto-icon" title="Recommended Song">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14">
              <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/>
            </svg>
          </span>
          <img src="${escapeHTML(thumb)}" alt="${escapeHTML(track.title)}" class="queue-item-thumb" loading="lazy">
          <div class="queue-item-info">
            <span class="queue-item-title">${escapeHTML(track.title)}</span>
            <span class="queue-item-artist">${escapeHTML(track.artist)}</span>
          </div>
          <span class="queue-item-time">${escapeHTML(track.duration_formatted || '3:30')}</span>
          <button class="queue-item-play-btn" title="Play Now" aria-label="Play Now">
            <svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14">
              <polygon points="5 3 19 12 5 21 5 3"></polygon>
            </svg>
          </button>
          <button class="queue-item-add-btn" title="Add to Priority Queue" aria-label="Add to Queue">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" width="15" height="15">
              <line x1="12" y1="5" x2="12" y2="19"></line>
              <line x1="5" y1="12" x2="19" y2="12"></line>
            </svg>
          </button>
        `;
        setSafeCoverArt(row.querySelector('.queue-item-thumb'), track);

        row.querySelector('.queue-item-play-btn')?.addEventListener('click', (e) => {
          e.stopPropagation();
          playRadioTrack(index);
        });

        row.querySelector('.queue-item-add-btn')?.addEventListener('click', (e) => {
          e.stopPropagation();
          const added = state.radioQueue.splice(index, 1)[0];
          if (added) {
            addToQueue(added);
          }
        });

        row.addEventListener('click', () => {
          playRadioTrack(index);
        });

        autoListContainer.appendChild(row);
      });
    } else {
      if (autoHeader) autoHeader.style.display = 'none';
      if (state.currentTrack && !state.radioLoading) {
        // Throttle auto-refill so an exhausted offline catalog can never spin
        // renderQueueDrawer -> loadRadioQueue -> renderQueueDrawer in a loop.
        const now = Date.now();
        if (!state.radioLastAttemptAt || now - state.radioLastAttemptAt >= 9000) {
          loadRadioQueue(state.currentTrack.id);
        }
      }
    }
  }

  // 5. Update header pill count: manual + auto
  const pill = $('queue-pill-count');
  if (pill) {
    const autoCount = state.radioQueue ? state.radioQueue.length : 0;
    if (manualCount > 0 && autoCount > 0) {
      pill.textContent = `${manualCount} queued • ${autoCount} auto`;
    } else if (manualCount > 0) {
      pill.textContent = `${manualCount} ${manualCount === 1 ? 'track' : 'tracks'}`;
    } else if (autoCount > 0) {
      pill.textContent = `${autoCount} recommended`;
    } else {
      pill.textContent = '0 tracks';
    }
  }
}

// ============================================================================
// Audio Engine & Playback
// ============================================================================
async function playTrack(track, options = { startRadio: true }) {
  if (!track || !track.id) return;
  const requestId = ++playTrackSeq;
  // A manual or queued play decision supersedes any pending failure auto-skip.
  cancelPendingAutoSkip();
  if (recommendedTracksById.has(String(track.id))) {
    trackRecsEvent('play', track, 'home');
  }

  // Handle searchable / online query tracks from dropped text lists or playlists
  if (track.isSearchable || (track.id && String(track.id).startsWith('online-query-'))) {
    showToastNotification(`Loading "${track.title}"...`, 2500);
    try {
      const q = track.query || `${track.title} ${track.artist}`.trim();
      const res = await fetch(apiUrl(`/api/search?q=${encodeURIComponent(q)}&limit=1`));
      if (res.ok) {
        let results = await res.json();
        // If initial composite query had no results, retry with cleaned title
        if ((!results || results.length === 0) && track.title && track.title !== q) {
          const fallbackRes = await fetch(apiUrl(`/api/search?q=${encodeURIComponent(track.title)}&limit=1`));
          if (fallbackRes.ok) {
            results = await fallbackRes.json();
          }
        }
        if (Array.isArray(results) && results.length > 0) {
          const resolved = results[0];
          const oldId = track.id;
          track.id = resolved.id;
          track.title = resolved.title || track.title;
          track.artist = resolved.artist || track.artist;
          track.thumbnail = resolved.thumbnail || track.thumbnail;
          track.duration = resolved.duration;
          track.duration_formatted = resolved.duration_formatted || track.duration_formatted;
          track.streamUrl = resolved.streamUrl || apiUrl(`/api/stream?id=${encodeURIComponent(resolved.id)}`);
          track.isSearchable = false;

          updateTrackRowInDOM(track, oldId);

          // Sync back to custom playlists storage if open
          if (state.currentViewingPlaylist && state.currentViewingPlaylist.tracks) {
            const plTrack = state.currentViewingPlaylist.tracks.find(t => t.id === oldId || t.id === track.id || (t.query && t.query === track.query));
            if (plTrack) Object.assign(plTrack, track);
            const allPl = getCustomPlaylists();
            const curPl = allPl.find(p => p.id === state.currentViewingPlaylist.id);
            if (curPl) {
              const curTrack = curPl.tracks.find(t => t.id === oldId || t.id === track.id || (t.query && t.query === track.query));
              if (curTrack) Object.assign(curTrack, track);
              saveCustomPlaylists(allPl);
            }
          }
        }
      }
    } catch (err) {
      console.warn('[Online query resolution error]:', err);
    }
  }
  // A newer play/pause decision landed while an online-query track was resolving.
  if (requestId !== playTrackSeq) return;

  const resumeAt = (options && typeof options.resumeAt === 'number' && options.resumeAt > 0)
    ? options.resumeAt
    : (typeof state.resumeAt === 'number' && state.resumeAt > 0 && state.currentTrack && track.id === state.currentTrack.id ? state.resumeAt : 0);
  state.resumeAt = 0;

  beginListeningSession(track);
  state.currentTrack = track;
  state.isPlaying = true;
  lastPlaybackSnapshotAt = Date.now();
  saveNowPlayingToStorage(resumeAt);

  // Add to history (maintain recency order) and persist to storage
  const existingHistIdx = state.history.findIndex(t => t && typeof t === 'object' && t.id === track.id);
  if (existingHistIdx !== -1) {
    state.history.splice(existingHistIdx, 1);
  }
  state.history.unshift(track);
  if (state.history.length > 50) {
    state.history.pop();
  }
  try {
    localStorage.setItem('songbuddy_history', JSON.stringify(state.history));
  } catch (e) {
    console.debug('History persistence warning:', e);
  }
  scheduleCloudSync();

  // Mark as played in current session tracker
  markTrackAsPlayed(track);
  renderPersonalizedHomeFeed();

  // Handle local user audio files directly with native engine
  if (track.isLocal || (track.id && String(track.id).startsWith('local-'))) {
    clearYTFallback();
    clearStreamWatchdog();
    isYTActive = false;
    streamFallbackActive = true;
    stopYTProgressTracker();
    if (ytPlayer) {
      try { ytPlayer.mute(); } catch (e) { /* ignore */ }
      try { if (typeof ytPlayer.pauseVideo === 'function') ytPlayer.pauseVideo(); } catch (e) { /* ignore */ }
    }
    updatePlayerUI(track);
    updateMediaSession(track);
    syncNativePlayback({ playing: true, track, positionSec: resumeAt });
    transportSwitching = true;
    try {
      audio.pause();
      audio.muted = false;
      audio.src = track.streamUrl;
      audio.dataset.trackId = String(track.id || '');
      audio.load();
      if (resumeAt > 0) {
        const applyLocalResume = () => {
          try { audio.currentTime = resumeAt; } catch (seekErr) { console.debug('Local resume seek warning:', seekErr); }
        };
        if (audio.readyState >= 1) applyLocalResume();
        else audio.addEventListener('loadedmetadata', applyLocalResume, { once: true });
      }
      await audio.play();
      if (requestId !== playTrackSeq) return;
      state.isPlaying = true;
      updatePlayPauseIcons(true);
      startYTProgressTracker();
    } catch (err) {
      console.warn('[Local audio playback error]:', err);
      state.isPlaying = false;
      updatePlayPauseIcons(false);
    } finally {
      if (requestId === playTrackSeq) transportSwitching = false;
    }
    return;
  }

  updatePlayerUI(track);
  if (resumeAt > 0) {
    updateProgressUI(resumeAt, Number(track.duration) || 0);
  }
  updateMediaSession(track);

  // Mirror the play intent immediately so the foreground service / notification
  // appears on tap even if the stream still has to resolve.
  syncNativePlayback({ playing: true, track, positionSec: resumeAt });

  // Lyrics start loading in parallel with audio so they are ready by the time
  // playback starts (and prefetch the next track's lyrics once loaded).
  fetchLyrics(track);

  // Fetch automix recommendations in the background
  if (options.startRadio) {
    loadRadioQueue(track.id, { append: options.append !== false, force: !!options.force });
  }

  // Update ambient glow with soft color shift
  shiftAmbientAura(track.id);

  // Stream-first playback: /api/stream serves high-quality audio from the
  // backend (VISIONOS/Innertube + validated disk cache), works when embeds are
  // blocked and skips the iframe handshake completely. Before starting, every
  // other engine is muted so two tracks can never be heard at once.
  haltAllEngines({ keepAudio: true });
  await playViaAudioStream(track, resumeAt, { requestId });
}

function setTrackPreview(track) {
  state.currentTrack = track;
  updatePlayerUI(track);
}

function setSafeCoverArt(imgEl, track) {
  if (!imgEl || !track || typeof track !== 'object') return;
  const fallback = generateFallbackCover(track.title, track.artist);
  let src = typeof track.thumbnail === 'string' ? track.thumbnail : '';
  if (!src) {
    imgEl.src = fallback;
    return;
  }
  if (src.includes('hq720.jpg')) {
    src = src.replace('hq720.jpg', 'hqdefault.jpg');
  }
  imgEl.onerror = () => {
    if (imgEl.src.includes('hq720.jpg')) {
      imgEl.src = imgEl.src.replace('hq720.jpg', 'hqdefault.jpg');
    } else if (imgEl.src.includes('maxresdefault.jpg')) {
      imgEl.src = imgEl.src.replace('maxresdefault.jpg', 'hqdefault.jpg');
    } else {
      imgEl.onerror = null;
      imgEl.src = fallback;
    }
  };
  imgEl.src = src;
}

function updatePlayerUI(track) {
  if (!track || typeof track !== 'object') return;
  if ($('player-track-name')) $('player-track-name').textContent = track.title || 'Unknown Title';
  if ($('player-track-artist')) $('player-track-artist').textContent = track.artist || 'Unknown Artist';
  if ($('player-track-album')) $('player-track-album').textContent = `${track.album || 'SongBuddy Stream'} • Direct Opus`;
  if ($('player-track-submeta')) {
    const albumClean = String(track.album ?? '').trim();
    const artistClean = String(track.artist ?? '').trim();
    $('player-track-submeta').textContent = (albumClean && albumClean.toLowerCase() !== artistClean.toLowerCase())
      ? albumClean
      : 'Studio Master';
  }

  setSafeCoverArt($('player-cover-art'), track);
  // Step C art targets: full-bleed cover, lyrics side art, player-look preview.
  setSafeCoverArt($('sb-mp-cover-full-img'), track);
  setSafeCoverArt($('sb-lyrics-side-art-img'), track);
  setSafeCoverArt($('sb-player-preview-art'), track);

  // Sync Now Playing card in queue drawer
  if ($('queue-np-title')) $('queue-np-title').textContent = track.title || 'Unknown Title';
  if ($('queue-np-artist')) $('queue-np-artist').textContent = track.artist || 'Unknown Artist';
  const qnpThumb = $('queue-np-thumb');
  if (qnpThumb) setSafeCoverArt(qnpThumb, track);

  if ($('scrub-current-time')) $('scrub-current-time').textContent = '0:00';
  if ($('scrub-total-time')) $('scrub-total-time').textContent = track.duration_formatted || '3:45';
  if ($('scrubber-played-bar')) $('scrubber-played-bar').style.width = '0%';

  // Update active state in chart lists
  document.querySelectorAll('.chart-row').forEach(row => {
    const titleEl = row.querySelector('.chart-title');
    const idMatches = Boolean(row.dataset.trackId && track.id && row.dataset.trackId === String(track.id));
    const titleMatches = Boolean(titleEl && titleEl.textContent === track.title);
    if (idMatches || (!row.dataset.trackId && titleMatches) || titleMatches) {
      row.classList.add('active');
    } else {
      row.classList.remove('active');
    }
  });

  // Sync heart liked status on right player panel
  const isLiked = Array.isArray(state.likedTracks) && state.likedTracks.some(t => t && typeof t === 'object' && t.id === track.id);
  $('hero-heart-btn')?.classList.toggle('liked', isLiked);
  $('btn-neu-heart')?.classList.toggle('liked', isLiked);

  // Sync Mobile Mini-Player Bar
  const mobileMini = $('mobile-mini-player');
  if (mobileMini) {
    mobileMini.classList.remove('hidden');
    if ($('mobile-mini-title')) $('mobile-mini-title').textContent = track.title || 'Unknown Title';
    if ($('mobile-mini-artist')) $('mobile-mini-artist').textContent = track.artist || 'Unknown Artist';
    const miniThumb = $('mobile-mini-thumb');
    if (miniThumb) setSafeCoverArt(miniThumb, track);
  }

  // Sync Lyrics preview artwork and optional in-player lyric line
  const lyricsPreviewArt = $('lyrics-preview-art');
  if (lyricsPreviewArt) {
    lyricsPreviewArt.alt = `${track.title || 'Track'} cover`;
    setSafeCoverArt(lyricsPreviewArt, track);
  }
  updateLyricsInPlayerLine();

  // Sync Cinema Ambilight Mode & Dynamic Thumbnail Roaming Beam
  syncCinemaTrack(track);
  syncYTHud(track);
  updateAmbientThumbnailColors(track);
}

function updatePlayPauseIcons(isPlaying) {
  // Sync native desktop and mobile playback indicators
  notifyNativePlaybackState(isPlaying, state.currentTrack);

  const playSvg = $('play-svg');
  const pauseSvg = $('pause-svg');
  if (playSvg && pauseSvg) {
    if (isPlaying) {
      playSvg.classList.add('hidden');
      pauseSvg.classList.remove('hidden');
    } else {
      playSvg.classList.remove('hidden');
      pauseSvg.classList.add('hidden');
    }
  }

  // Sync Mobile Mini-Player Play/Pause icons
  const mobPlay = $('mobile-play-icon');
  const mobPause = $('mobile-pause-icon');
  if (mobPlay && mobPause) {
    if (isPlaying) {
      mobPlay.classList.add('hidden');
      mobPause.classList.remove('hidden');
    } else {
      mobPlay.classList.remove('hidden');
      mobPause.classList.add('hidden');
    }
  }

  // Sync Cinema Ambilight Play/Pause icons
  const cinPlay = $('cinema-play-svg');
  const cinPause = $('cinema-pause-svg');
  if (cinPlay && cinPause) {
    if (isPlaying) {
      cinPlay.classList.add('hidden');
      cinPause.classList.remove('hidden');
    } else {
      cinPlay.classList.remove('hidden');
      cinPause.classList.add('hidden');
    }
  }

  // Sync YouTube Fullscreen HUD Play/Pause icons
  updateYTHudPlayState(isPlaying);

  // Active roaming light pulse
  const ambilight = $('screen-ambilight');
  if (ambilight) {
    ambilight.classList.toggle('paused', !isPlaying);
  }

  // Sync Turntable Vinyl Spin & Tonearm Movement (Pinterest Winter Bear Aesthetic)
  const spinEnabled = state.vinylSpin !== false;
  const turntableDeck = $('turntable-deck');
  if (turntableDeck) {
    turntableDeck.classList.toggle('is-playing', !!isPlaying);
    turntableDeck.classList.toggle('vinyl-spin-disabled', !spinEnabled);
  }
  const discWell = $('neu-disc-well');
  if (discWell) {
    discWell.classList.toggle('is-playing', !!isPlaying);
    discWell.classList.toggle('vinyl-spin-disabled', !spinEnabled);
  }

  // Animate mini equalizer bars when playing
  const eqChip = $('chip-equalizer');
  if (eqChip) {
    eqChip.classList.toggle('playing', !!isPlaying);
  }

  const queueEq = $('queue-np-eq');
  if (queueEq) {
    queueEq.style.opacity = isPlaying ? '1' : '0.4';
  }

  // Step C: auto-hiding player controls follow playback state.
  schedulePlayerAutoHide();
}

function syncVinylSpinPreference() {
  const enabled = state.vinylSpin !== false;
  const toggleBtn = $('btn-toggle-vinyl-spin');
  if (toggleBtn) {
    toggleBtn.classList.toggle('is-on', enabled);
    toggleBtn.setAttribute('aria-checked', enabled ? 'true' : 'false');
    toggleBtn.title = enabled ? 'Disable spinning vinyl animation' : 'Enable spinning vinyl animation';
  }
  $('turntable-deck')?.classList.toggle('vinyl-spin-disabled', !enabled);
  $('neu-disc-well')?.classList.toggle('vinyl-spin-disabled', !enabled);
  syncSettingsHubDynamic();
}

function togglePlayPause() {
  if (!state.currentTrack) {
    if (state.featuredTracks.length > 0) {
      playTrack(state.featuredTracks[0]);
    } else {
      playTrack(HERO_SLIDES[0]);
    }
    return;
  }

  let ytPlaying = false;
  if (isYTActive && ytPlayer && typeof ytPlayer.getPlayerState === 'function') {
    try { ytPlaying = ytPlayer.getPlayerState() === 1; } catch (e) { ytPlaying = false; }
  }
  const audioPlaying = !!(audio && !isYTActive && !audio.paused);
  const effectivelyPlaying = !!state.isPlaying || ytPlaying || audioPlaying;

  if (effectivelyPlaying) {
    pausePlayback('toggle');
  } else {
    resumePlayback('toggle').catch((err) => console.warn('[Playback] Toggle resume failed:', err));
  }
}

function stopCurrentPlayback({ clearTrack = false } = {}) {
  flushListeningStats();
  resetListeningSession();
  playTrackSeq++;
  cancelPendingAutoSkip();
  clearYTFallback();
  clearStreamWatchdog();
  transportSwitching = false;
  haltAllEngines();
  if (ytPlayer && typeof ytPlayer.stopVideo === 'function') {
    try {
      ytPlayer.stopVideo();
    } catch (e) {
      console.debug('YT stop warning:', e);
    }
  }
  isYTActive = false;
  streamFallbackActive = false;
  if (typeof stopYTProgressTracker === 'function') {
    stopYTProgressTracker();
  }
  if (typeof stopBackgroundAudioSession === 'function') {
    stopBackgroundAudioSession();
  }

  lastPauseReason = 'stop';
  lastExplicitPauseAt = Date.now();
  state.isPlaying = false;
  state.resumeAt = 0;

  if (clearTrack) {
    state.currentTrack = null;
    try {
      localStorage.removeItem('songbuddy_now');
    } catch (e) {
      console.debug('Now playing clear warning:', e);
    }
    if ($('player-track-name')) $('player-track-name').textContent = 'Select a song';
    if ($('player-track-artist')) $('player-track-artist').textContent = 'SongBuddy Studio';
    if ($('player-track-submeta')) $('player-track-submeta').textContent = 'Master Audio';
    if ($('scrub-current-time')) $('scrub-current-time').textContent = '0:00';
    if ($('scrub-total-time')) $('scrub-total-time').textContent = '0:00';
    if ($('scrubber-played-bar')) $('scrubber-played-bar').style.width = '0%';
    document.querySelectorAll('.chart-row.active').forEach(r => r.classList.remove('active'));
    $('hero-heart-btn')?.classList.remove('liked');
    $('btn-neu-heart')?.classList.remove('liked');
    $('mobile-mini-player')?.classList.add('hidden');
    if ($('mobile-mini-progress')) $('mobile-mini-progress').style.width = '0%';
  }

  const prevSuppress = suppressNativeSync;
  suppressNativeSync = true;
  try {
    updatePlayPauseIcons(false);
  } finally {
    suppressNativeSync = prevSuppress;
  }
  stopNativePlayback();
}

function playNextTrack(isManual = false) {
  // If manual skip, mark current song as played and skipped immediately
  if (state.currentTrack) {
    markTrackAsPlayed(state.currentTrack);
    if (isManual && state.currentTrack.id) {
      state.recentSkipIds.add(String(state.currentTrack.id));
    }
  }

  // 1. User Priority Queue (state.queue)
  if (state.queue && state.queue.length > 0) {
    let next = null;
    if (state.isShuffle) {
      const idx = Math.floor(Math.random() * state.queue.length);
      next = state.queue.splice(idx, 1)[0];
    } else {
      next = state.queue.shift();
    }
    saveQueueToStorage();
    updateQueueBadge();
    renderQueueDrawer();
    if (next) {
      const prewarm = state.queue.length <= 1;
      playTrack(next, { startRadio: prewarm, append: true });
      showToastNotification(`Playing from queue: ${next.title}`);
      return;
    }
  }

  // 2. Continuous Auto Playlist / Radio Queue (state.radioQueue)
  if (state.autoplay !== false || isManual) {
    // Purge any stale/already played tracks from head of radioQueue
    state.radioQueue = state.radioQueue.filter(t => !isTrackRecentlyPlayed(t));

    if (state.radioQueue.length > 0) {
      let next = null;
      if (state.isShuffle) {
        const idx = Math.floor(Math.random() * state.radioQueue.length);
        next = state.radioQueue.splice(idx, 1)[0];
      } else {
        next = state.radioQueue.shift();
      }

      updateQueueBadge();
      renderQueueDrawer();
      saveRadioQueueToStorage();

      if (next) {
        // Replenish radio queue in background if running low (< 8 tracks)
        if (state.radioQueue.length < 8) {
          loadRadioQueue(next.id, { append: true });
        }
        playTrack(next, { startRadio: false });
        showToastNotification(`Autoplaying recommendation: ${next.title}`);
        return;
      }
    }

    // 3. Fallback: Find unplayed track from featuredTracks
    const unplayedFeatured = state.featuredTracks.filter(t => !isTrackRecentlyPlayed(t));
    if (unplayedFeatured.length > 0) {
      const next = state.isShuffle
        ? unplayedFeatured[Math.floor(Math.random() * unplayedFeatured.length)]
        : unplayedFeatured[0];
      playTrack(next, { startRadio: true, append: true });
      showToastNotification(`Discovering: ${next.title}`);
      return;
    }

    // 4. Fallback: Find unplayed track from HERO_SLIDES
    const unplayedHero = HERO_SLIDES.filter(t => !isTrackRecentlyPlayed(t));
    if (unplayedHero.length > 0) {
      playTrack(unplayedHero[0], { startRadio: true, append: true });
      return;
    }

    // 5. If all available tracks were played/skipped in this session:
    // Reset recent session trackers to loop cleanly without stalling
    state.sessionPlayedIds.clear();
    state.sessionPlayedSignatures = [];
    state.recentSkipIds.clear();
    if (state.featuredTracks.length > 0) {
      playTrack(state.featuredTracks[0], { startRadio: true, append: false, force: true });
      return;
    }
  } else if (state.autoplay === false && !isManual) {
    state.isPlaying = false;
    updatePlayPauseIcons(false);
  }
}

function playPrevTrack() {
  const curTime = (isYTActive && ytPlayer && typeof ytPlayer.getCurrentTime === 'function')
    ? ytPlayer.getCurrentTime()
    : (audio ? audio.currentTime : 0);

  if (curTime > 3) {
    seekPlayerTo(0);
    return;
  }
  if (state.history.length > 1) {
    state.history.shift(); // Remove current
    const prev = state.history.shift();
    if (prev) {
      if (prev.id) state.recentSkipIds.delete(String(prev.id));
      playTrack(prev, { startRadio: false });
      showToastNotification(`Playing previous: ${prev.title} ⏮`);
    }
  } else {
    seekPlayerTo(0);
  }
}

// ============================================================================
// Radio & Automix (Auto Playlist Recommendation Driver)
// ============================================================================
let radioFetchSeq = 0;

function collectNewRadioTracks(list, seedId, existingIds, existingTitles) {
  const added = [];
  if (!Array.isArray(list)) return added;
  const seedKey = String(seedId);
  for (const t of list) {
    if (!t || !t.id) continue;
    const tId = String(t.id);
    if (tId === seedKey) continue;
    if (existingIds.has(tId)) continue;
    if (isTrackRecentlyPlayed(t)) continue;
    const cleanT = getCleanTrackTitle(t.title);
    if (cleanT && cleanT.length >= 3 && existingTitles.has(cleanT)) continue;
    existingIds.add(tId);
    if (cleanT && cleanT.length >= 3) existingTitles.add(cleanT);
    added.push(t);
  }
  return added;
}

function buildRadioExistingSets(seedId) {
  const seedKey = String(seedId);
  const existingIds = new Set([
    seedKey,
    ...(state.currentTrack ? [String(state.currentTrack.id)] : []),
    ...state.queue.map(t => String(t.id)),
    ...state.radioQueue.map(t => String(t.id))
  ]);
  const existingTitles = new Set([
    ...(state.currentTrack ? [getCleanTrackTitle(state.currentTrack.title)] : []),
    ...state.queue.map(t => getCleanTrackTitle(t.title)),
    ...state.radioQueue.map(t => getCleanTrackTitle(t.title))
  ]);
  return { existingIds, existingTitles };
}

async function loadRadioQueue(seedId, options = {}) {
  if (!seedId) return;
  const append = options.append !== false;
  const force = !!options.force;

  // If append is requested, check if we already have plenty of unplayed tracks ahead.
  // This check runs before assigning a sequence number so a no-op call cannot
  // invalidate an in-flight request that is still doing real work.
  const unplayedCount = state.radioQueue.filter(t => !isTrackRecentlyPlayed(t)).length;
  if (append && unplayedCount >= 12 && !force) {
    return;
  }

  const seq = ++radioFetchSeq;
  state.radioLoading = true;
  state.radioLastAttemptAt = Date.now();
  renderQueueDrawer();

  try {
    const excludeIds = Array.from(state.sessionPlayedIds).slice(-25).join(',');
    const seedArtist = state.currentTrack?.artist || '';
    const seedTitle = state.currentTrack?.title || '';

    const { existingIds, existingTitles } = buildRadioExistingSets(seedId);

    let incoming = [];
    let backendFailed = false;

    // 1. Primary radio endpoint. Failures never early-return: fall through to
    //    search and then the built-in catalog so Auto Playlist stays populated.
    try {
      const url = apiUrl(`/api/radio?id=${encodeURIComponent(seedId)}&exclude=${encodeURIComponent(excludeIds)}&artist=${encodeURIComponent(seedArtist)}&title=${encodeURIComponent(seedTitle)}`);
      const res = await fetchWithTimeout(url, {}, 7500);
      if (seq !== radioFetchSeq) return;
      if (res.ok) {
        const rawTracks = await res.json();
        if (seq !== radioFetchSeq) return;
        incoming = collectNewRadioTracks(rawTracks, seedId, existingIds, existingTitles);
      } else {
        backendFailed = true;
      }
    } catch (radioErr) {
      if (seq !== radioFetchSeq) return;
      backendFailed = true;
      console.warn('[Automix radio fetch failed]:', radioErr);
    }

    // 2. Dynamic discovery fallback if fewer than 6 valid incoming tracks
    if (incoming.length < 6) {
      try {
        const queryTerm = seedArtist
          ? `${seedArtist} songs`
          : 'Trending Music Hits';
        const searchRes = await fetchWithTimeout(apiUrl(`/api/search?q=${encodeURIComponent(queryTerm)}&limit=15`), {}, 6000);
        if (seq !== radioFetchSeq) return;
        if (searchRes.ok) {
          const searchData = await searchRes.json();
          if (seq !== radioFetchSeq) return;
          incoming = incoming.concat(collectNewRadioTracks(searchData, seedId, existingIds, existingTitles));
        } else {
          backendFailed = true;
        }
      } catch (fbErr) {
        if (seq !== radioFetchSeq) return;
        backendFailed = true;
        console.warn('[Discovery fallback error]:', fbErr);
      }
    }

    // 3. Offline catalog top-up: when the backend is unreachable or thin, fill
    //    Auto Playlist from the verified built-in catalog.
    let usedCatalog = false;
    if (incoming.length < 12) {
      const catalogPicks = collectNewRadioTracks(getFallbackCatalog(), seedId, existingIds, existingTitles);
      if (catalogPicks.length > 0) {
        incoming = incoming.concat(catalogPicks.slice(0, Math.max(12 - incoming.length, 8)));
        usedCatalog = true;
      }
    }

    // A newer refill/seed request superseded this one while the fallbacks ran.
    if (seq !== radioFetchSeq) return;

    state.radioOffline = usedCatalog && backendFailed;

    if (append) {
      const validExisting = state.radioQueue.filter(t => !isTrackRecentlyPlayed(t));
      state.radioQueue = [...validExisting, ...incoming];
      if (state.radioQueue.length > 25) {
        state.radioQueue = state.radioQueue.slice(0, 25);
      }
    } else {
      state.radioQueue = incoming.slice(0, 25);
    }

    state.radioLoading = false;
    saveRadioQueueToStorage();

    // Update Radio Automix view if user navigated there
    const list = $('radio-tracks-list');
    if (list) {
      list.innerHTML = '';
      state.radioQueue.forEach((track, idx) => {
        const row = createTrackRow(track, idx + 1);
        list.appendChild(row);
      });
    }

    const radioHeading = $('radio-seed-heading');
    if (radioHeading && state.currentTrack) {
      radioHeading.textContent = `Automix: ${state.currentTrack.title}`;
    }

    // Refresh Queue Drawer badge and recommended song list
    updateQueueBadge();
    renderQueueDrawer();
  } catch (err) {
    console.warn('[Automix error]:', err);
    if (seq !== radioFetchSeq) return;
    // Last-resort safety net: never leave Auto Playlist empty after a failure.
    try {
      const { existingIds, existingTitles } = buildRadioExistingSets(seedId);
      const picks = collectNewRadioTracks(getFallbackCatalog(), seedId, existingIds, existingTitles);
      if (picks.length > 0) {
        state.radioQueue = (append
          ? [...state.radioQueue.filter(t => !isTrackRecentlyPlayed(t)), ...picks]
          : picks
        ).slice(0, 25);
        state.radioOffline = true;
      }
    } catch (fallbackErr) {
      console.warn('[Automix catalog fallback error]:', fallbackErr);
    }
    state.radioLoading = false;
    saveRadioQueueToStorage();
    updateQueueBadge();
    renderQueueDrawer();
  }
}

// ============================================================================
// Synchronized Lyrics Engine
// ============================================================================
const clientLyricsCache = new Map();
const LYRICS_OFFSET_LIMIT_MS = 30000;
const LYRICS_UI_SETTINGS_KEY = 'songbuddy_lyrics_ui_settings';
const LYRICS_SETTINGS_DEFAULTS = {
  font_scale: 100,
  timing_mode: 'best_timing',
  keep_screen_on: false,
  line_in_player: false,
  global_offset_ms: 0,
  multi_person: true,
  show_translation: false,
  show_transliteration: false
};
const LYRICS_LANGUAGE_SETTING_KEYS = ['multi_person', 'show_translation', 'show_transliteration'];
let lyricsRenderGuard = false;
let lyricsProviders = [];
let lyricsStats = null;

function readLocalLyricsSettings() {
  try {
    const parsed = JSON.parse(localStorage.getItem(LYRICS_UI_SETTINGS_KEY) || 'null');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (e) {
    return {};
  }
}

function normalizeLyricsSettings(raw) {
  const out = Object.assign({}, LYRICS_SETTINGS_DEFAULTS);
  if (!raw || typeof raw !== 'object') return out;
  if (raw.timing_mode === 'provider_order' || raw.timing_mode === 'best_timing') out.timing_mode = raw.timing_mode;
  const fs = Number(raw.font_scale);
  if (Number.isFinite(fs)) out.font_scale = Math.max(70, Math.min(200, Math.round(fs)));
  out.keep_screen_on = Boolean(raw.keep_screen_on);
  out.line_in_player = Boolean(raw.line_in_player);
  out.global_offset_ms = clampLyricsOffset(raw.global_offset_ms);
  if (raw.multi_person !== undefined) out.multi_person = Boolean(raw.multi_person);
  if (raw.show_translation !== undefined) out.show_translation = Boolean(raw.show_translation);
  if (raw.show_transliteration !== undefined) out.show_transliteration = Boolean(raw.show_transliteration);
  return out;
}

let lyricsUiSettings = normalizeLyricsSettings(readLocalLyricsSettings());

function saveLocalLyricsSettings() {
  try {
    localStorage.setItem(LYRICS_UI_SETTINGS_KEY, JSON.stringify({
      font_scale: lyricsUiSettings.font_scale,
      timing_mode: lyricsUiSettings.timing_mode,
      keep_screen_on: lyricsUiSettings.keep_screen_on,
      line_in_player: lyricsUiSettings.line_in_player,
      global_offset_ms: lyricsUiSettings.global_offset_ms,
      multi_person: lyricsUiSettings.multi_person,
      show_translation: lyricsUiSettings.show_translation,
      show_transliteration: lyricsUiSettings.show_transliteration
    }));
  } catch (e) {
    console.debug('Lyrics settings persistence warning:', e);
  }
}

function cleanTitleForLyrics(raw) {
  return (raw || '')
    .replace(/\s*[\(\[](?:official\s*(?:video|audio|music\s*video|lyric\s*video|visualizer)?|lyrics?|4k|hd|remastered|audio|hq)[\)\]]|\s*\|\s*.*$/gi, '')
    .replace(/\s*\b(ft\.?|feat\.?)\b.*$/gi, '')
    .trim();
}

function clampLyricsOffset(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.max(-LYRICS_OFFSET_LIMIT_MS, Math.min(LYRICS_OFFSET_LIMIT_MS, Math.round(num)));
}

function loadLyricsOffsetMap() {
  try {
    const parsed = JSON.parse(localStorage.getItem('songbuddy_lyrics_offsets') || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (e) {
    return {};
  }
}

function saveLyricsOffsetMap(map) {
  try {
    localStorage.setItem('songbuddy_lyrics_offsets', JSON.stringify(map || {}));
  } catch (e) {
    console.debug('Lyrics offset persistence warning:', e);
  }
}

function formatLyricsOffset(ms) {
  const secs = clampLyricsOffset(ms) / 1000;
  const sign = secs > 0 ? '+' : (secs < 0 ? '−' : '');
  return `${sign}${Math.abs(secs).toFixed(2)}s`;
}

function formatLyricsOffsetBadge(ms) {
  const clamped = clampLyricsOffset(ms);
  return clamped === 0 ? 'In sync' : formatLyricsOffset(clamped);
}

function getTrackOffsetOverride(trackKey) {
  if (!trackKey) return null;
  const map = loadLyricsOffsetMap();
  if (!Object.prototype.hasOwnProperty.call(map, trackKey)) return null;
  const val = Number(map[trackKey]);
  return Number.isFinite(val) ? clampLyricsOffset(val) : null;
}

function getGlobalLyricsOffset() {
  return clampLyricsOffset(lyricsUiSettings && lyricsUiSettings.global_offset_ms);
}

function getEffectiveLyricsOffset(trackKey) {
  const override = getTrackOffsetOverride(trackKey);
  return override !== null ? override : getGlobalLyricsOffset();
}

function paintSliderFill(el, value, bipolar = false) {
  if (!el) return;
  const min = Number(el.min);
  const max = Number(el.max);
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return;
  const pct = Math.max(0, Math.min(100, ((Number(value) - min) / (max - min)) * 100));
  const track = 'var(--ly-track, rgba(255, 255, 255, 0.14))';
  const accent = 'var(--ly-accent, #d9ff3f)';
  if (bipolar) {
    const zeroPct = Math.max(0, Math.min(100, ((0 - min) / (max - min)) * 100));
    const lo = Math.min(zeroPct, pct);
    const hi = Math.max(zeroPct, pct);
    el.style.background = `linear-gradient(90deg, ${track} 0%, ${track} ${lo}%, ${accent} ${lo}%, ${accent} ${hi}%, ${track} ${hi}%, ${track} 100%)`;
  } else {
    el.style.background = `linear-gradient(90deg, ${accent} 0%, ${accent} ${pct}%, ${track} ${pct}%, ${track} 100%)`;
  }
}

function updateLyricsOffsetUI() {
  const ms = clampLyricsOffset(state.lyrics && state.lyrics.offsetMs);
  const badge = formatLyricsOffsetBadge(ms);

  const valueEl = $('lyrics-offset-value');
  if (valueEl) valueEl.textContent = formatLyricsOffset(ms);

  const timingState = $('lyrics-timing-state');
  if (timingState) timingState.textContent = badge;

  const previewOffset = $('lyrics-preview-offset');
  if (previewOffset) {
    previewOffset.textContent = badge;
    previewOffset.classList.toggle('is-offset', ms !== 0);
  }

  const timingSlider = $('lyrics-timing-slider');
  if (timingSlider) {
    if (document.activeElement !== timingSlider) timingSlider.value = String(ms);
    paintSliderFill(timingSlider, ms, true);
  }

  const globalMs = getGlobalLyricsOffset();
  const globalValue = $('lyrics-global-offset-value');
  if (globalValue) globalValue.textContent = formatLyricsOffset(globalMs);
  const globalSlider = $('lyrics-global-offset-slider');
  if (globalSlider) {
    if (document.activeElement !== globalSlider) globalSlider.value = String(globalMs);
    paintSliderFill(globalSlider, globalMs, true);
  }

  const note = $('lyrics-timing-scope-note');
  if (note) {
    if (state.lyrics.hasTrackOffsetOverride) {
      note.textContent = 'Saved for this song. Other songs keep their own timing or the default below.';
    } else if (globalMs !== 0) {
      note.textContent = `Using the default for all songs (${formatLyricsOffset(globalMs)}). Move the slider to set timing just for this song.`;
    } else {
      note.textContent = 'Applies to the current song only. Use the default below for every song.';
    }
  }
  syncSettingsHubLyricsControls();
}

function updateLyricsSettingsUI() {
  const scale = Math.max(70, Math.min(200, Number(lyricsUiSettings && lyricsUiSettings.font_scale) || 100));
  const fontValue = $('lyrics-font-scale-value');
  if (fontValue) fontValue.textContent = `${scale}%`;
  const fontSlider = $('lyrics-font-scale-slider');
  if (fontSlider) {
    if (document.activeElement !== fontSlider) fontSlider.value = String(scale);
    paintSliderFill(fontSlider, scale, false);
  }

  const keepSwitch = $('toggle-lyrics-keep-screen');
  if (keepSwitch) keepSwitch.setAttribute('aria-checked', lyricsUiSettings.keep_screen_on ? 'true' : 'false');
  const lineSwitch = $('toggle-lyrics-line-in-player');
  if (lineSwitch) lineSwitch.setAttribute('aria-checked', lyricsUiSettings.line_in_player ? 'true' : 'false');

  const multiSwitch = $('toggle-lyrics-multi-person');
  if (multiSwitch) multiSwitch.setAttribute('aria-checked', lyricsUiSettings.multi_person ? 'true' : 'false');
  const translationSwitch = $('toggle-lyrics-show-translation');
  if (translationSwitch) translationSwitch.setAttribute('aria-checked', lyricsUiSettings.show_translation ? 'true' : 'false');
  const translitSwitch = $('toggle-lyrics-show-transliteration');
  if (translitSwitch) translitSwitch.setAttribute('aria-checked', lyricsUiSettings.show_transliteration ? 'true' : 'false');

  const bestOn = lyricsUiSettings.timing_mode !== 'provider_order';
  const bestSwitch = $('toggle-lyrics-best-timing');
  if (bestSwitch) bestSwitch.setAttribute('aria-checked', bestOn ? 'true' : 'false');
  const modeDesc = $('lyrics-timing-mode-desc');
  if (modeDesc) {
    modeDesc.textContent = bestOn
      ? 'Best timing from any provider; may ask more of them.'
      : 'Provider order only: the first source with lyrics wins.';
  }

  updateLyricsOffsetUI();
}

function getCurrentLyricDisplayText() {
  const synced = state.lyrics.synced || [];
  if (synced.length) {
    const idx = state.lyrics.activeIndex;
    if (idx >= 0 && synced[idx]) return synced[idx].text;
    return `\u266a ${synced[0].text}`;
  }
  if (state.lyrics.plain) return 'Lyrics available \u00b7 Tap to view';
  return '';
}

function updateLyricsInPlayerLine() {
  const enabled = Boolean(lyricsUiSettings && lyricsUiSettings.line_in_player);
  const text = enabled ? getCurrentLyricDisplayText() : '';
  const mobileEl = $('mobile-mini-lyric');
  const playerEl = $('player-current-lyric');
  [mobileEl, playerEl].forEach((el) => {
    if (!el) return;
    if (!text) {
      el.classList.add('hidden');
      el.textContent = '';
    } else {
      el.textContent = text;
      el.classList.remove('hidden');
    }
  });
  const mobilePlayer = $('mobile-mini-player');
  if (mobilePlayer) mobilePlayer.classList.toggle('has-lyric-line', Boolean(text));
}

function updateLyricsPreviewCard() {
  const current = $('lyrics-preview-current');
  if (!current) return;
  const next = $('lyrics-preview-next');
  const synced = state.lyrics.synced || [];
  const idx = state.lyrics.activeIndex;
  if (synced.length) {
    const active = idx >= 0 ? synced[idx] : null;
    const upcoming = active ? synced[idx + 1] : synced[0];
    current.textContent = active ? active.text : (upcoming ? upcoming.text : '');
    if (next) next.textContent = active && synced[idx + 1] ? synced[idx + 1].text : '';
  } else if (state.lyrics.plain) {
    const firstLine = state.lyrics.plain.split('\n').find(line => line.trim()) || 'Lyrics available';
    current.textContent = firstLine;
    if (next) next.textContent = 'Tap a line to read along';
  } else {
    current.textContent = 'Lyrics will appear here while the song plays';
    if (next) next.textContent = '';
  }
}

function applyLyricsSettings(changed) {
  const changedKeys = changed && typeof changed === 'object' ? Object.keys(changed) : null;
  const scaleRaw = Number(lyricsUiSettings && lyricsUiSettings.font_scale);
  const scale = (Number.isFinite(scaleRaw) && scaleRaw >= 70 && scaleRaw <= 200 ? scaleRaw : 100) / 100;
  const wrapper = $('lyrics-lines-wrapper');
  if (wrapper) wrapper.style.setProperty('--lyrics-font-scale', String(scale));

  updateLyricsSettingsUI();

  if (!changedKeys || changedKeys.includes('global_offset_ms')) {
    if (state.currentTrack && state.lyrics.trackKey && !state.lyrics.hasTrackOffsetOverride) {
      const nextOffset = getEffectiveLyricsOffset(state.lyrics.trackKey);
      if (nextOffset !== state.lyrics.offsetMs) {
        state.lyrics.offsetMs = nextOffset;
        state.lyrics.activeIndex = -1;
        state.lyrics.activeWordIndex = -1;
        updateLyricsOffsetUI();
        updateLyricsSync(getPlaybackPositionSeconds());
      }
    }
  }

  if (!changedKeys || changedKeys.includes('keep_screen_on')) {
    if (lyricsUiSettings.keep_screen_on && state.lyrics.isOpen) {
      requestScreenWakeLock();
    } else if (!lyricsUiSettings.keep_screen_on && !state.keepScreenAwake && !state.cinemaMode) {
      releaseScreenWakeLock();
    }
  }

  if (!changedKeys || changedKeys.includes('line_in_player')) {
    updateLyricsInPlayerLine();
  }

  const languageChanged = !changedKeys || changedKeys.some((key) => LYRICS_LANGUAGE_SETTING_KEYS.includes(key));
  if (languageChanged && !lyricsRenderGuard && state.lyrics.synced.length) {
    renderSyncedLyrics();
  }
}

async function postLyricsSettings(patch) {
  const res = await fetch(apiUrl('/api/lyrics/settings'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch)
  });
  let payload = null;
  try {
    payload = await res.json();
  } catch (e) {
    payload = null;
  }
  if (!res.ok) {
    throw new Error((payload && payload.error) || `HTTP ${res.status}`);
  }
  return payload || {};
}

// Optimistically applies a settings change locally, then persists it on the server.
// If the server is unreachable the local copy still drives the UI.
let lyricsSettingsSaveSeq = 0;

async function saveLyricsSettingsPatch(patch, opts = {}) {
  const seq = ++lyricsSettingsSaveSeq;
  lyricsUiSettings = normalizeLyricsSettings(Object.assign({}, lyricsUiSettings, patch));
  saveLocalLyricsSettings();
  applyLyricsSettings(patch);
  try {
    const payload = await postLyricsSettings(patch);
    // A newer change is already in flight; its response will carry the latest settings.
    if (seq !== lyricsSettingsSaveSeq) return payload;
    if (payload && payload.settings) {
      lyricsUiSettings = normalizeLyricsSettings(payload.settings);
      saveLocalLyricsSettings();
    }
    if (payload && Array.isArray(payload.providers)) {
      lyricsProviders = payload.providers;
      renderLyricsProviders();
    }
    applyLyricsSettings();
    return payload;
  } catch (e) {
    console.debug('Lyrics settings save warning:', e);
    if (!opts.silent) {
      showToastNotification(opts.errorMessage || 'Saved on this device — lyrics server sync unavailable');
    }
    return null;
  }
}

function renderLyricsSourcesStats() {
  let text = '';
  if (lyricsStats && typeof lyricsStats === 'object') {
    const cached = Number(lyricsStats.cachedTracks) || 0;
    const word = Number(lyricsStats.wordSyncedTracks) || 0;
    const offsets = Number(lyricsStats.customOffsets) || 0;
    text = [
      `${cached} song${cached === 1 ? '' : 's'} cached`,
      `${word} word-synced`,
      `${offsets} custom timing${offsets === 1 ? '' : 's'}`
    ].join(' \u00b7 ');
  }
  // Feed both the legacy lyrics sheet and the Settings Hub Lyrics > Sources panel.
  ['lyrics-sources-stats', 'sb-hub-lyrics-sources-stats'].forEach((id) => {
    const el = $(id);
    if (el) el.textContent = text;
  });
}

function renderLyricsProviders() {
  renderLyricsProvidersIntoList($('lyrics-providers-list'));
  renderLyricsProvidersIntoList($('sb-hub-lyrics-providers-list'));
  renderLyricsSourcesStats();
}

function renderLyricsProvidersIntoList(list) {
  if (!list) return;
  if (!Array.isArray(lyricsProviders) || !lyricsProviders.length) {
    list.innerHTML = '<p class="lyrics-providers-empty">Lyrics sources are not available right now.</p>';
    return;
  }

  const ordered = lyricsProviders.slice().sort((a, b) => (Number(a.priority) || 0) - (Number(b.priority) || 0));
  list.innerHTML = '';
  ordered.forEach((prov, idx) => {
    const row = document.createElement('div');
    row.className = `lyrics-provider-row${prov.enabled ? '' : ' is-disabled'}`;
    row.dataset.providerId = String(prov.id || '');

    const rank = document.createElement('span');
    rank.className = 'lyrics-provider-rank';
    rank.textContent = String(idx + 1);

    const copy = document.createElement('div');
    copy.className = 'lyrics-provider-copy';

    const label = document.createElement('div');
    label.className = 'lyrics-provider-label';
    const nameSpan = document.createElement('span');
    nameSpan.textContent = String(prov.label || prov.id || 'Source');
    label.appendChild(nameSpan);
    if (prov.kind) {
      const kind = document.createElement('span');
      kind.className = 'lyrics-provider-kind';
      kind.textContent = String(prov.kind).replace(/-/g, ' ');
      label.appendChild(kind);
    }
    copy.appendChild(label);

    if (prov.description) {
      const desc = document.createElement('p');
      desc.className = 'lyrics-provider-desc';
      desc.textContent = String(prov.description);
      copy.appendChild(desc);
    }

    const order = document.createElement('div');
    order.className = 'lyrics-provider-order';
    const up = document.createElement('button');
    up.type = 'button';
    up.className = 'lyrics-provider-move';
    up.dataset.providerMove = 'up';
    up.dataset.providerId = String(prov.id || '');
    up.disabled = idx === 0;
    up.title = 'Higher priority';
    up.setAttribute('aria-label', `Move ${nameSpan.textContent} up`);
    up.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 15 12 9 18 15"></polyline></svg>';

    const down = document.createElement('button');
    down.type = 'button';
    down.className = 'lyrics-provider-move';
    down.dataset.providerMove = 'down';
    down.dataset.providerId = String(prov.id || '');
    down.disabled = idx === ordered.length - 1;
    down.title = 'Lower priority';
    down.setAttribute('aria-label', `Move ${nameSpan.textContent} down`);
    down.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>';

    order.appendChild(up);
    order.appendChild(down);

    const sw = document.createElement('button');
    sw.type = 'button';
    sw.className = 'sb-switch sb-switch-sm';
    sw.dataset.providerToggle = String(prov.id || '');
    sw.setAttribute('role', 'switch');
    sw.setAttribute('aria-checked', prov.enabled ? 'true' : 'false');
    sw.setAttribute('aria-label', `Enable ${nameSpan.textContent}`);
    sw.title = prov.enabled ? 'Enabled' : 'Disabled';
    sw.innerHTML = '<span class="sb-switch-thumb"></span>';

    row.appendChild(rank);
    row.appendChild(copy);
    row.appendChild(order);
    row.appendChild(sw);
    list.appendChild(row);
  });
}

async function moveLyricsProvider(id, direction) {
  const ordered = (lyricsProviders || []).slice().sort((a, b) => (Number(a.priority) || 0) - (Number(b.priority) || 0));
  const idx = ordered.findIndex(p => p.id === id);
  if (idx < 0) return;
  const swap = direction === 'up' ? idx - 1 : idx + 1;
  if (swap < 0 || swap >= ordered.length) return;
  const tmp = ordered[idx];
  ordered[idx] = ordered[swap];
  ordered[swap] = tmp;
  const ids = ordered.map(p => p.id);
  const prev = lyricsProviders.map(p => Object.assign({}, p));
  const seq = lyricsSettingsSaveSeq;
  lyricsProviders = ordered.map((p, i) => Object.assign({}, p, { priority: i + 1 }));
  renderLyricsProviders();
  try {
    const payload = await postLyricsSettings({ provider_order: ids });
    if (payload && Array.isArray(payload.providers)) lyricsProviders = payload.providers;
    if (payload && payload.settings && seq === lyricsSettingsSaveSeq) {
      lyricsUiSettings = normalizeLyricsSettings(Object.assign({}, lyricsUiSettings, payload.settings));
      saveLocalLyricsSettings();
      updateLyricsSettingsUI();
    }
  } catch (e) {
    console.debug('Lyrics provider reorder warning:', e);
    lyricsProviders = prev;
    showToastNotification('Could not change lyrics source priority');
  }
  renderLyricsProviders();
}

async function toggleLyricsProvider(id) {
  const prov = (lyricsProviders || []).find(p => p.id === id);
  if (!prov) return;
  const nextEnabled = !prov.enabled;
  if (!nextEnabled) {
    const enabledCount = lyricsProviders.filter(p => p.enabled).length;
    if (enabledCount <= 1) {
      showToastNotification('Keep at least one lyrics source enabled');
      return;
    }
  }
  const prev = lyricsProviders.map(p => Object.assign({}, p));
  const seq = lyricsSettingsSaveSeq;
  lyricsProviders = lyricsProviders.map(p => (p.id === id ? Object.assign({}, p, { enabled: nextEnabled }) : p));
  renderLyricsProviders();
  try {
    const payload = await postLyricsSettings({ provider_enabled: { [id]: nextEnabled } });
    if (payload && Array.isArray(payload.providers)) lyricsProviders = payload.providers;
    if (payload && payload.settings && seq === lyricsSettingsSaveSeq) {
      lyricsUiSettings = normalizeLyricsSettings(Object.assign({}, lyricsUiSettings, payload.settings));
      saveLocalLyricsSettings();
      updateLyricsSettingsUI();
    }
  } catch (e) {
    console.debug('Lyrics provider toggle warning:', e);
    lyricsProviders = prev;
    showToastNotification('Could not update lyrics source');
  }
  renderLyricsProviders();
}

function setLyricsTab(tab) {
  const target = (tab === 'reading' || tab === 'sources' || tab === 'language') ? tab : 'read';
  state.lyrics.activeTab = target;
  document.querySelectorAll('#lyrics-overlay .lyrics-tab').forEach((btn) => {
    const active = btn.dataset.lyricsTab === target;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  document.querySelectorAll('#lyrics-overlay .lyrics-panel').forEach((panel) => {
    panel.classList.toggle('hidden', panel.dataset.lyricsPanel !== target);
  });
  if (target === 'read') {
    refreshLyricsHighlight();
  } else if (target === 'reading') {
    updateLyricsSettingsUI();
  } else if (target === 'language') {
    updateLyricsSettingsUI();
  } else if (target === 'sources') {
    updateLyricsSettingsUI();
    renderLyricsProviders();
    if (!lyricsProviders.length) loadLyricsSettings();
  }
  updateLyricsPreviewCard();
}

async function loadLyricsSettings() {
  const seq = lyricsSettingsSaveSeq;
  try {
    const res = await fetch(apiUrl('/api/lyrics/settings'));
    if (!res.ok) {
      renderLyricsProviders();
      return null;
    }
    const payload = await res.json();
    if (payload && payload.settings && typeof payload.settings === 'object' && seq === lyricsSettingsSaveSeq) {
      lyricsUiSettings = normalizeLyricsSettings(payload.settings);
      saveLocalLyricsSettings();
    }
    if (payload && Array.isArray(payload.providers)) lyricsProviders = payload.providers;
    if (payload && payload.stats) lyricsStats = payload.stats;
    applyLyricsSettings();
    renderLyricsProviders();
    return payload;
  } catch (e) {
    console.debug('Lyrics settings load warning:', e);
    renderLyricsProviders();
    return null;
  }
}

// Warm the server-side lyrics engine for the next queued track so its lyrics
// are already cached when the track starts (mirrors stream prewarming).
function prefetchNextTrackLyrics(track) {
  const next = typeof peekNextTrack === 'function' ? peekNextTrack(track) : null;
  if (!next || !next.title) return;
  const cleanTitle = cleanTitleForLyrics(next.title);
  const cleanArtist = cleanTitleForLyrics(next.artist);
  if (!cleanTitle) return;
  const cacheKey = `${cleanTitle.toLowerCase()}|||${cleanArtist.toLowerCase()}`;
  if (clientLyricsCache.has(cacheKey)) return;
  let url = apiUrl(`/api/lyrics/prefetch?title=${encodeURIComponent(cleanTitle)}&artist=${encodeURIComponent(cleanArtist)}`);
  const dur = Number(next.duration);
  if (Number.isFinite(dur) && dur > 0) url += `&duration=${encodeURIComponent(dur)}`;
  try {
    fetch(url, { method: 'GET' }).catch(() => {});
  } catch (e) {
    console.debug('Lyrics prefetch warning:', e);
  }
}

function applyLyricsPayload(data, cleanTitle, cleanArtist) {
  if (!data || typeof data !== 'object') return false;
  const trackKey = (typeof data.trackKey === 'string' && data.trackKey)
    || `${cleanTitle.toLowerCase()}|${cleanArtist.toLowerCase()}`;
  state.lyrics.trackKey = trackKey;
  const override = getTrackOffsetOverride(trackKey);
  if (override !== null) {
    state.lyrics.hasTrackOffsetOverride = true;
    state.lyrics.offsetMs = override;
  } else if (Number(data.offsetMs)) {
    // First time this device sees a server-stored timing for the song, keep it as the song's own override.
    const serverOffset = clampLyricsOffset(data.offsetMs);
    const map = loadLyricsOffsetMap();
    map[trackKey] = serverOffset;
    saveLyricsOffsetMap(map);
    state.lyrics.hasTrackOffsetOverride = true;
    state.lyrics.offsetMs = serverOffset;
  } else {
    state.lyrics.hasTrackOffsetOverride = false;
    state.lyrics.offsetMs = getEffectiveLyricsOffset(trackKey);
  }
  state.lyrics.activeIndex = -1;
  state.lyrics.activeWordIndex = -1;
  updateLyricsOffsetUI();

  if (data.syncedLyrics || (Array.isArray(data.lines) && data.lines.length)) {
    const lines = buildLyricsLines(data);
    if (lines.length) {
      state.lyrics.synced = lines;
      state.lyrics.plain = '';
      renderSyncedLyrics();
      updateLyricsSync(getPlaybackPositionSeconds());
      updateLyricsInPlayerLine();
      updateLyricsPreviewCard();
      return true;
    }
  }
  if (data.plainLyrics) {
    state.lyrics.synced = [];
    state.lyrics.plain = data.plainLyrics;
    renderPlainLyrics();
    updateLyricsInPlayerLine();
    updateLyricsPreviewCard();
    return true;
  }
  updateLyricsInPlayerLine();
  updateLyricsPreviewCard();
  return false;
}

async function fetchLyrics(track) {
  state.lyrics.synced = [];
  state.lyrics.plain = '';
  state.lyrics.activeIndex = -1;
  state.lyrics.activeWordIndex = -1;
  state.lyrics.offsetMs = 0;
  state.lyrics.trackKey = '';
  state.lyrics.hasTrackOffsetOverride = false;

  if ($('lyrics-track-title')) $('lyrics-track-title').textContent = track.title;
  if ($('lyrics-track-artist')) $('lyrics-track-artist').textContent = track.artist;
  updateLyricsOffsetUI();
  updateLyricsInPlayerLine();
  const wrapper = $('lyrics-lines-wrapper');

  const cleanTitle = cleanTitleForLyrics(track.title);
  const cleanArtist = cleanTitleForLyrics(track.artist);
  const cacheKey = `${cleanTitle.toLowerCase()}|||${cleanArtist.toLowerCase()}`;

  // 1. Instant Cache Hit (0ms)
  if (clientLyricsCache.has(cacheKey)) {
    const cachedData = clientLyricsCache.get(cacheKey);
    if (applyLyricsPayload(cachedData, cleanTitle, cleanArtist)) {
      if (state.lyrics.synced.length) {
        const miniCurrent = $('mini-lyrics-current');
        const miniNext = $('mini-lyrics-next');
        if (miniCurrent && state.lyrics.synced[0]) miniCurrent.textContent = `"${state.lyrics.synced[0].text}"`;
        if (miniNext && state.lyrics.synced[1]) miniNext.textContent = `"${state.lyrics.synced[1].text}"`;
      } else if (state.lyrics.plain) {
        if ($('mini-lyrics-current')) $('mini-lyrics-current').textContent = 'Tap to view song lyrics';
        if ($('mini-lyrics-next')) $('mini-lyrics-next').textContent = 'Direct Audio Stream';
      }
      prefetchNextTrackLyrics(track);
      return;
    }
  }

  // 2. Shimmer Skeleton Loading State
  if (wrapper) {
    wrapper.innerHTML = `
      <div class="lyrics-skeleton-loader">
        <div class="skeleton-line w-80"></div>
        <div class="skeleton-line w-60"></div>
        <div class="skeleton-line w-90"></div>
        <div class="skeleton-line w-70"></div>
        <div class="skeleton-line w-50"></div>
      </div>
    `;
  }

  if ($('mini-lyrics-current')) $('mini-lyrics-current').textContent = 'Fetching synchronized lyrics...';
  if ($('mini-lyrics-next')) $('mini-lyrics-next').textContent = 'Direct Audio Stream';

  // 3. Fast Server Call with duration + video id so the engine can validate
  // timing matches and resolve placeholder artists.
  try {
    const dur = Number(track.duration) || getPlaybackDurationSeconds(track);
    let lyricsUrl = apiUrl(`/api/lyrics?title=${encodeURIComponent(cleanTitle)}&artist=${encodeURIComponent(cleanArtist)}`);
    if (Number.isFinite(dur) && dur > 0) lyricsUrl += `&duration=${encodeURIComponent(dur)}`;
    if (track.id && isValidYouTubeId(track.id)) lyricsUrl += `&id=${encodeURIComponent(track.id)}`;
    const res = await fetch(lyricsUrl);
    if (!res.ok) throw new Error('Lyrics not found');
    const data = await res.json();
    clientLyricsCache.set(cacheKey, data);

    // Only render if this track is still the active one
    if (state.currentTrack && state.currentTrack.id === track.id) {
      const rendered = applyLyricsPayload(data, cleanTitle, cleanArtist);
      if (rendered && state.lyrics.synced.length) {
        const miniCurrent = $('mini-lyrics-current');
        const miniNext = $('mini-lyrics-next');
        if (miniCurrent && state.lyrics.synced[0]) miniCurrent.textContent = `"${state.lyrics.synced[0].text}"`;
        if (miniNext && state.lyrics.synced[1]) miniNext.textContent = `"${state.lyrics.synced[1].text}"`;
      } else if (rendered && state.lyrics.plain) {
        if ($('mini-lyrics-current')) $('mini-lyrics-current').textContent = 'Tap to view song lyrics';
        if ($('mini-lyrics-next')) $('mini-lyrics-next').textContent = 'Direct Audio Stream';
      } else {
        if (wrapper) wrapper.innerHTML = `<p class="lyric-line">No synchronized lyrics found for this track.</p>`;
        if ($('lyrics-preview-current')) $('lyrics-preview-current').textContent = 'No synchronized lyrics found for this track';
        if ($('lyrics-preview-next')) $('lyrics-preview-next').textContent = '';
        updateLyricsInPlayerLine();
      }
      prefetchNextTrackLyrics(track);
    }
  } catch (err) {
    if (wrapper && state.currentTrack && state.currentTrack.id === track.id) {
      wrapper.innerHTML = `<p class="lyric-line">No lyrics available for this track.</p>`;
      if ($('lyrics-preview-current')) $('lyrics-preview-current').textContent = 'No lyrics available for this track';
      if ($('lyrics-preview-next')) $('lyrics-preview-next').textContent = '';
      updateLyricsInPlayerLine();
    }
    if ($('mini-lyrics-current')) $('mini-lyrics-current').textContent = 'Tap for lyrics studio';
  }
}

function parseLrcTimeTag(mins, secs, frac) {
  let ms = 0;
  if (frac) {
    if (frac.length === 1) ms = parseInt(frac, 10) * 100;
    else if (frac.length === 2) ms = parseInt(frac, 10) * 10;
    else ms = parseInt(frac.slice(0, 3), 10);
  }
  return parseInt(mins, 10) * 60 + parseInt(secs, 10) + ms / 1000;
}

// Parses plain LRC and enhanced LRC ([mm:ss.xx] lines with <mm:ss.xxx> word
// timestamps) into sorted { time, text, words: [{ time, text }] } entries.
function parseLrc(lrcText) {
  if (!lrcText || typeof lrcText !== 'string') return [];
  const rawLines = lrcText.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n').split('\n');
  const lineTagRe = /^\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/;
  const wordTagRe = /<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>/g;
  const result = [];
  let fileOffset = 0;
  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line) continue;
    const offsetMatch = /^\[offset:\s*([+-]?\d+)\s*\]$/i.exec(line);
    if (offsetMatch) {
      // LRC [offset:+ms] means lyrics should appear ms earlier.
      fileOffset = -parseInt(offsetMatch[1], 10) / 1000;
      continue;
    }
    const times = [];
    let rest = line;
    let m;
    while ((m = lineTagRe.exec(rest))) {
      times.push(parseLrcTimeTag(m[1], m[2], m[3]) + fileOffset);
      rest = rest.slice(m[0].length);
    }
    if (!times.length) continue;
    const body = rest;
    const plainText = body.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (!plainText) continue;
    const words = [];
    if (body.indexOf('<') !== -1) {
      const matches = [];
      wordTagRe.lastIndex = 0;
      let wm;
      while ((wm = wordTagRe.exec(body))) matches.push(wm);
      if (matches.length >= 2) {
        for (let i = 0; i < matches.length; i++) {
          const segStart = matches[i].index + matches[i][0].length;
          const segEnd = i + 1 < matches.length ? matches[i + 1].index : body.length;
          const seg = body.slice(segStart, segEnd);
          if (!seg.trim()) continue;
          words.push({
            time: parseLrcTimeTag(matches[i][1], matches[i][2], matches[i][3]) + fileOffset,
            text: seg
          });
        }
      }
    }
    const hasWords = words.length >= 2;
    times.forEach((t, idx) => {
      result.push({ time: t, text: plainText, words: hasWords && idx === 0 ? words : [] });
    });
  }
  result.sort((a, b) => a.time - b.time);
  return result;
}

// Prefers the structured lines the lyrics engine returns (they already carry
// word timings); falls back to parsing the enhanced LRC string.
function buildLyricsLines(data) {
  if (!data || typeof data !== 'object') return [];
  if (Array.isArray(data.lines) && data.lines.length) {
    const mapped = [];
    for (const item of data.lines) {
      if (!item || typeof item !== 'object') continue;
      const time = Number(item.time);
      const text = String(item.text || '').replace(/\s+/g, ' ').trim();
      if (!Number.isFinite(time) || !text) continue;
      const words = Array.isArray(item.words)
        ? item.words
          .filter(w => w && Number.isFinite(Number(w.time)) && String(w.text || '').trim())
          .map(w => ({ time: Number(w.time), text: String(w.text) }))
        : [];
      const line = { time, text, words: words.length >= 2 ? words : [] };
      ['agent', 'agentLabel', 'agentType', 'structure', 'key', 'translation', 'transliteration', 'translationLang', 'transliterationLang', 'language'].forEach((field) => {
        const val = item[field];
        if (typeof val === 'string' && val.trim()) line[field] = val.trim();
      });
      if (item.background) line.background = true;
      mapped.push(line);
    }
    if (mapped.length) {
      mapped.sort((a, b) => a.time - b.time);
      return mapped;
    }
  }
  return parseLrc(data.syncedLyrics || '');
}

function hasMultipleLyricAgents(lines) {
  if (!Array.isArray(lines)) return false;
  const agents = new Set();
  lines.forEach((line) => {
    const agent = line && typeof line.agent === 'string' ? line.agent.trim() : '';
    if (agent) agents.add(agent);
  });
  return agents.size >= 2;
}

function renderSyncedLyrics() {
  const wrapper = $('lyrics-lines-wrapper');
  if (!wrapper) return;
  wrapper.innerHTML = '';
  state.lyrics.activeIndex = -1;
  state.lyrics.activeWordIndex = -1;
  lyricsRenderGuard = true;
  try {
    applyLyricsSettings();
  } finally {
    lyricsRenderGuard = false;
  }

  const showSpeakers = Boolean(lyricsUiSettings.multi_person) && hasMultipleLyricAgents(state.lyrics.synced);
  const showTranslation = Boolean(lyricsUiSettings.show_translation);
  const showTransliteration = Boolean(lyricsUiSettings.show_transliteration);

  state.lyrics.synced.forEach((item, index) => {
    const p = document.createElement('p');
    p.className = 'lyric-line';
    p.dataset.index = index;
    p.dataset.time = item.time;

    if (showSpeakers && item.agent) {
      const agentEl = document.createElement('span');
      agentEl.className = 'lyric-agent';
      agentEl.textContent = item.agentLabel || item.agent;
      p.appendChild(agentEl);
    }

    const textEl = document.createElement('span');
    textEl.className = 'lyric-text';
    if (Array.isArray(item.words) && item.words.length >= 2) {
      p.classList.add('has-word-sync');
      item.words.forEach((word) => {
        const span = document.createElement('span');
        span.className = 'lyric-word';
        span.dataset.time = word.time;
        span.textContent = word.text;
        textEl.appendChild(span);
      });
    } else {
      textEl.textContent = item.text;
    }
    p.appendChild(textEl);

    if (showTranslation && item.translation) {
      const translationEl = document.createElement('span');
      translationEl.className = 'lyric-translation';
      if (item.translationLang) translationEl.lang = item.translationLang;
      translationEl.textContent = item.translation;
      p.appendChild(translationEl);
    }
    if (showTransliteration && item.transliteration) {
      const translitEl = document.createElement('span');
      translitEl.className = 'lyric-transliteration';
      if (item.transliterationLang) translitEl.lang = item.transliterationLang;
      translitEl.textContent = item.transliteration;
      p.appendChild(translitEl);
    }

    p.addEventListener('click', () => {
      const offsetSec = (Number(state.lyrics.offsetMs) || 0) / 1000;
      seekPlayerTo(item.time + offsetSec);
    });
    wrapper.appendChild(p);
  });
  updateLyricsOffsetUI();
  updateLyricsPreviewCard();
}

function renderPlainLyrics() {
  const wrapper = $('lyrics-lines-wrapper');
  if (!wrapper) return;
  wrapper.innerHTML = '';
  applyLyricsSettings();
  const lines = state.lyrics.plain.split('\n');
  lines.forEach(line => {
    if (line.trim()) {
      const p = document.createElement('p');
      p.className = 'lyric-line';
      p.textContent = line;
      wrapper.appendChild(p);
    }
  });
  updateLyricsPreviewCard();
}

function updateLyricsSync(currentTime) {
  if (!state.lyrics.synced.length) return;

  // Positive offsetMs delays lyrics (shown later); negative shows them earlier.
  const offsetSec = (Number(state.lyrics.offsetMs) || 0) / 1000;
  const t = currentTime - offsetSec;

  let activeIdx = -1;
  for (let i = 0; i < state.lyrics.synced.length; i++) {
    if (t >= state.lyrics.synced[i].time) {
      activeIdx = i;
    } else {
      break;
    }
  }

  const lineChanged = activeIdx !== state.lyrics.activeIndex;
  const activeLine = activeIdx >= 0 ? state.lyrics.synced[activeIdx] : null;
  let activeWord = -1;
  if (activeLine && Array.isArray(activeLine.words) && activeLine.words.length) {
    for (let w = 0; w < activeLine.words.length; w++) {
      if (t >= activeLine.words[w].time) {
        activeWord = w;
      } else {
        break;
      }
    }
  }
  const wordChanged = activeWord !== state.lyrics.activeWordIndex;

  if (lineChanged) {
    state.lyrics.activeIndex = activeIdx;
    state.lyrics.activeWordIndex = activeWord;
    updateLyricsInPlayerLine();
    updateLyricsPreviewCard();

    // Update real-time mini lyrics in the right player column
    const miniCurrent = $('mini-lyrics-current');
    const miniNext = $('mini-lyrics-next');
    if (activeLine) {
      if (miniCurrent) miniCurrent.textContent = `"${activeLine.text}"`;
      if (miniNext) {
        const nextLine = state.lyrics.synced[activeIdx + 1];
        miniNext.textContent = nextLine ? `"${nextLine.text}"` : 'Direct Audio Stream';
      }
    }

    const overlay = $('lyrics-overlay');
    if (overlay && !overlay.classList.contains('hidden')) {
      const lineEls = document.querySelectorAll('#lyrics-lines-wrapper .lyric-line');
      lineEls.forEach((line, idx) => {
        const isActive = idx === activeIdx;
        line.classList.toggle('active', isActive);
        if (isActive) {
          line.scrollIntoView({ behavior: getScrollBehavior(), block: 'center' });
        }
      });
    }
  } else if (wordChanged) {
    state.lyrics.activeWordIndex = activeWord;
  } else {
    return;
  }

  // Word-level (karaoke) highlighting for the active line only. Clear stale classes from
  // earlier lines first (seeks/offsets can jump backwards, and the previous line's last
  // word would otherwise keep the `.active` glow forever).
  if (lineChanged) {
    document.querySelectorAll('#lyrics-lines-wrapper .lyric-word').forEach((wordEl) => {
      wordEl.classList.remove('active', 'sung');
    });
  } else if (wordChanged) {
    document.querySelectorAll('#lyrics-lines-wrapper .lyric-word.active').forEach((wordEl) => {
      wordEl.classList.remove('active');
    });
  }
  if (activeLine && Array.isArray(activeLine.words) && activeLine.words.length) {
    const lineEl = document.querySelector(`#lyrics-lines-wrapper .lyric-line[data-index="${activeIdx}"]`);
    if (lineEl) {
      const wordEls = lineEl.querySelectorAll('.lyric-word');
      wordEls.forEach((wordEl, idx) => {
        wordEl.classList.toggle('active', idx === activeWord);
        wordEl.classList.toggle('sung', activeWord >= 0 && idx < activeWord);
      });
    }
  }
}

// Re-applies the current line/word highlight (e.g. right after the lyrics overlay opens,
// since lines keep advancing while it is hidden).
function refreshLyricsHighlight() {
  if (!state.lyrics || !state.lyrics.synced.length) {
    updateLyricsPreviewCard();
    updateLyricsInPlayerLine();
    return;
  }
  state.lyrics.activeIndex = -2;
  state.lyrics.activeWordIndex = -2;
  updateLyricsSync(getPlaybackPositionSeconds());
}

// Sets the effective timing offset for the song that is currently loaded.
function setLyricsOffsetMs(value, opts = {}) {
  const next = clampLyricsOffset(value);
  state.lyrics.offsetMs = next;
  if (opts.markOverride) state.lyrics.hasTrackOffsetOverride = true;
  state.lyrics.activeIndex = -1;
  state.lyrics.activeWordIndex = -1;
  updateLyricsOffsetUI();
  updateLyricsSync(getPlaybackPositionSeconds());
  updateLyricsPreviewCard();
}

// Persists a per-song timing offset locally (instant re-use) and on the lyrics server.
async function persistTrackLyricsOffset(nextValue) {
  const track = state.currentTrack;
  if (!track) return;
  const next = clampLyricsOffset(nextValue);
  const cleanTitle = cleanTitleForLyrics(track.title);
  const cleanArtist = cleanTitleForLyrics(track.artist);
  const key = state.lyrics.trackKey || `${cleanTitle.toLowerCase()}|${cleanArtist.toLowerCase()}`;
  state.lyrics.trackKey = key;
  state.lyrics.hasTrackOffsetOverride = true;
  const map = loadLyricsOffsetMap();
  map[key] = next;
  saveLyricsOffsetMap(map);
  updateLyricsOffsetUI();

  try {
    const res = await fetch(apiUrl('/api/lyrics/offset'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trackKey: key, title: cleanTitle, artist: cleanArtist, offsetMs: next })
    });
    if (!res.ok) return;
    const saved = await res.json();
    if (saved && Number.isFinite(Number(saved.offsetMs))) {
      const serverOffset = clampLyricsOffset(saved.offsetMs);
      const latestMap = loadLyricsOffsetMap();
      latestMap[key] = serverOffset;
      saveLyricsOffsetMap(latestMap);
      if (serverOffset !== state.lyrics.offsetMs && state.lyrics.trackKey === key) {
        state.lyrics.offsetMs = serverOffset;
        state.lyrics.activeIndex = -1;
        state.lyrics.activeWordIndex = -1;
        updateLyricsOffsetUI();
        updateLyricsSync(getPlaybackPositionSeconds());
      }
    }
  } catch (e) {
    console.debug('Lyrics offset sync warning:', e);
  }
}

// Adjusts this track's timing offset by deltaMs (positive = lyrics later),
// persists it locally for instant re-use and syncs it to the lyrics engine.
async function adjustLyricsOffset(deltaMs) {
  const current = clampLyricsOffset(state.lyrics.offsetMs);
  const next = clampLyricsOffset(current + (Number(deltaMs) || 0));
  setLyricsOffsetMs(next, { markOverride: true });
  await persistTrackLyricsOffset(next);
}

// ============================================================================
let desktopSearchAbort = null;

function renderDesktopLinkError(linkUrl, err, rawQuery) {
  const resultsList = $('search-results-list');
  if (!resultsList) return;
  const isHttp = !!(err && err.isHttpStatus && err.status >= 400 && err.status < 500);
  const message = isHttp
    ? ((err && (err.userMessage || err.message)) || "We couldn't read that link.")
    : "We couldn't reach the link service right now. Check your connection and try again.";
  const seed = linkTextFallbackQuery(rawQuery || linkUrl);
  resultsList.innerHTML = '';
  const card = document.createElement('div');
  card.className = 'sb-link-error-card';
  card.innerHTML = `
    <div class="sb-link-error-head">
      <span class="sb-link-error-icon" aria-hidden="true">!</span>
      <div>
        <div class="sb-link-error-title">Couldn't open that link</div>
        <div class="sb-link-error-url">${escapeHTML(linkUrl)}</div>
      </div>
    </div>
    <p class="sb-link-error-text">${escapeHTML(message)}</p>
    <div class="sb-link-error-actions">
      <button type="button" class="sb-ghost-btn" data-link-error-action="retry">Try again</button>
      <button type="button" class="sb-ghost-btn" data-link-error-action="text">Search as text</button>
    </div>
  `;
  resultsList.appendChild(card);
  card.querySelector('[data-link-error-action="retry"]')?.addEventListener('click', () => {
    handleSearch(rawQuery || linkUrl, true);
  });
  card.querySelector('[data-link-error-action="text"]')?.addEventListener('click', () => {
    const searchInput = $('search-input');
    if (!seed) {
      if (searchInput) {
        searchInput.value = rawQuery || linkUrl;
        searchInput.focus();
        try { searchInput.select(); } catch (e) { /* ignore */ }
      }
      showToastNotification('Edit the search text and press Enter');
      return;
    }
    if (searchInput) searchInput.value = seed;
    handleSearch(seed, true, { forceText: true });
  });
}

function handleSearch(query, immediate = false, options = {}) {
  if (!query || !query.trim()) {
    clearTimeout(state.searchDebounceTimer);
    if (desktopSearchAbort) {
      desktopSearchAbort.abort();
      desktopSearchAbort = null;
    }
    state.lastSearchLink = null;
    $('search-loading')?.classList.add('hidden');
    $('search-results-list')?.classList.remove('is-searching');
    switchView('home');
    return;
  }

  const cleanQuery = query.trim();
  const forceText = !!options.forceText;
  const linkUrl = forceText ? null : extractMusicUrl(cleanQuery);
  switchView('search');
  $('btn-mq-podcasts')?.classList.toggle('active', cleanQuery === 'Popular Podcasts 2024');

  // Always reset search filter to 'all' so results are never collapsed to 1 track
  state.activeSearchFilter = 'all';
  document.querySelectorAll('.filter-pill').forEach(pill => {
    pill.classList.toggle('active', pill.dataset.filter === 'all');
  });

  const loading = $('search-loading');
  const resultsList = $('search-results-list');
  const titleEl = $('search-view-title');
  state.lastSearchLink = null;
  if (titleEl) titleEl.textContent = linkUrl ? 'Shared Track' : `Search Results: "${cleanQuery}"`;

  clearTimeout(state.searchDebounceTimer);

  if (linkUrl) {
    if (resultsList) {
      resultsList.classList.remove('is-searching');
      resultsList.innerHTML = '';
    }
    const loadingLabel = loading?.querySelector('span');
    if (loadingLabel) loadingLabel.textContent = 'Resolving shared link...';
    if (loading) loading.classList.remove('hidden');
  } else {
    const loadingLabel = loading?.querySelector('span');
    if (loadingLabel) loadingLabel.textContent = 'Streaming high-fidelity tracks from CDN...';
    // Built-in catalog matches paint instantly on the search view; fresh rows from
    // the current query replace them once the server answers.
    const previewLocal = searchFallbackCatalog(cleanQuery, 20);
    const previewCached = previewLocal.length ? [] : getCachedSearchResults(cleanQuery);
    const previewTracks = previewLocal.length ? previewLocal : previewCached;
    if (resultsList && previewTracks.length > 0) {
      state.lastSearchResults = previewTracks;
      renderSearchResults(previewTracks, { rememberQuery: cleanQuery });
      resultsList.classList.add('is-searching');
      if (loading) loading.classList.add('hidden');
    } else {
      if (loading) loading.classList.remove('hidden');
      // Keep previous rows visible (dimmed) rather than flashing an empty view.
      if (resultsList && resultsList.children.length > 0) resultsList.classList.add('is-searching');
      else if (resultsList) resultsList.innerHTML = '';
    }
  }

  const performSearch = async () => {
    if (desktopSearchAbort) {
      desktopSearchAbort.abort();
    }
    desktopSearchAbort = new AbortController();

    const activeController = desktopSearchAbort;
    const isCurrent = () => !activeController.signal.aborted;
    const requestSearch = async (timeoutMs) => {
      const res = await fetchWithTimeout(
        apiUrl(`/api/search?q=${encodeURIComponent(cleanQuery)}&limit=20`),
        { signal: activeController.signal },
        timeoutMs
      );
      if (!res.ok) {
        const httpErr = new Error('Search failed with status ' + res.status);
        httpErr.isHttpStatus = true;
        httpErr.status = res.status;
        throw httpErr;
      }
      const data = await res.json();
      return Array.isArray(data)
        ? data.filter((t) => t && typeof t === 'object' && !Array.isArray(t) && t.id)
        : [];
    };

    if (linkUrl) {
      const requestResolve = (timeoutMs) => requestLinkResolve(linkUrl, activeController.signal, timeoutMs);
      let resolved = null;
      try {
        try {
          resolved = await requestResolve(12000);
        } catch (firstErr) {
          if (!isCurrent() || (firstErr && firstErr.name === 'AbortError')) return;
          if (firstErr && firstErr.isHttpStatus && firstErr.status < 500) throw firstErr;
          await new Promise((resolve) => setTimeout(resolve, 500));
          if (!isCurrent()) return;
          try {
            resolved = await requestResolve(9000);
          } catch (secondErr) {
            if (!isCurrent() || (secondErr && secondErr.name === 'AbortError')) return;
            if (switchToHostedBackendIfNeeded()) {
              resolved = await requestResolve(10000);
            } else {
              throw secondErr;
            }
          }
        }
      } catch (err) {
        if ((err && err.name === 'AbortError') || !isCurrent()) return;
        if (loading) loading.classList.add('hidden');
        resultsList?.classList.remove('is-searching');
        state.lastSearchLink = null;
        state.lastSearchResults = [];
        renderDesktopLinkError(linkUrl, err, cleanQuery);
        return;
      }
      if (!isCurrent()) return;

      const directTrack = (resolved.platform === 'youtube' && resolved.track && resolved.track.id) ? resolved.track : null;
      const relatedQuery = String(resolved.query || '').trim();
      let related = [];
      if (relatedQuery) {
        try {
          const res = await fetchWithTimeout(
            apiUrl(`/api/search?q=${encodeURIComponent(relatedQuery)}&limit=16`),
            { signal: activeController.signal },
            10000
          );
          if (res.ok) {
            const data = await res.json();
            related = Array.isArray(data)
              ? data.filter((t) => t && typeof t === 'object' && !Array.isArray(t) && t.id)
              : [];
            if (related.length) saveCachedSearchResults(relatedQuery, related);
          }
        } catch (relErr) {
          if (relErr && relErr.name === 'AbortError') return;
        }
      }
      if (!isCurrent()) return;
      if (loading) loading.classList.add('hidden');
      resultsList?.classList.remove('is-searching');
      const linkResult = { resolved, related, directTrack, query: relatedQuery };
      state.lastSearchLink = linkResult;
      const seen = new Set();
      if (directTrack && directTrack.id) seen.add(String(directTrack.id));
      const list = [];
      related.forEach((t) => {
        const id = String(t.id);
        if (seen.has(id)) return;
        seen.add(id);
        list.push(t);
      });
      state.lastSearchResults = list;
      if (titleEl) titleEl.textContent = relatedQuery ? `Shared Track: "${resolved.title || relatedQuery}"` : 'Shared Track';
      renderSearchResults(list, { linkResult, rememberQuery: relatedQuery });
      return;
    }

    try {
      let tracks;
      try {
        tracks = await requestSearch(12000);
      } catch (firstErr) {
        if (!isCurrent() || (firstErr && firstErr.name === 'AbortError')) return;
        if (firstErr && firstErr.isHttpStatus && firstErr.status < 500) throw firstErr;
        await new Promise((resolve) => setTimeout(resolve, 500));
        if (!isCurrent()) return;
        try {
          tracks = await requestSearch(8000);
        } catch (secondErr) {
          if (!isCurrent() || (secondErr && secondErr.name === 'AbortError')) return;
          if (switchToHostedBackendIfNeeded()) {
            tracks = await requestSearch(10000);
          } else {
            throw secondErr;
          }
        }
      }
      if (!isCurrent()) return;
      if (loading) loading.classList.add('hidden');
      resultsList?.classList.remove('is-searching');
      state.lastSearchLink = null;
      if (tracks.length > 0) {
        state.lastSearchResults = tracks;
        saveCachedSearchResults(cleanQuery, tracks);
        renderSearchResults(tracks, { rememberQuery: cleanQuery });
        return;
      }
      // Server returned nothing: fall back to built-in matches before saying "no results".
      const localNow = searchFallbackCatalog(cleanQuery, 20);
      const cachedNow = localNow.length ? [] : getCachedSearchResults(cleanQuery);
      const fallback = localNow.length ? localNow : cachedNow;
      state.lastSearchResults = fallback;
      renderSearchResults(fallback, { rememberQuery: cleanQuery });
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (!isCurrent()) return;
      if (loading) loading.classList.add('hidden');
      resultsList?.classList.remove('is-searching');
      state.lastSearchLink = null;
      const localNow = searchFallbackCatalog(cleanQuery, 20);
      const cachedNow = localNow.length ? [] : getCachedSearchResults(cleanQuery);
      const offlineTracks = localNow.length ? localNow : cachedNow;
      state.lastSearchResults = offlineTracks;
      if (resultsList) {
        const serverLabel = (window.songBuddyApi && (window.songBuddyApi.baseUrl || window.songBuddyApi.hostedBase)) || 'the SongBuddy server';
        resultsList.innerHTML = `
          <div class="search-error-state">
            <p class="search-error-title">Couldn't search right now</p>
            <p class="search-error-text">We couldn't reach <code>${escapeHTML(serverLabel)}</code> to search for "${escapeHTML(cleanQuery)}". Check your connection, or point the app at a reachable server.</p>
            <div class="search-error-actions">
              <button type="button" class="btn btn-accent" id="search-error-retry-btn">Retry search</button>
              <button type="button" class="btn btn-secondary" id="search-error-server-btn">Server settings</button>
            </div>
          </div>`;
        resultsList.querySelector('#search-error-retry-btn')?.addEventListener('click', () => handleSearch(cleanQuery, true));
        resultsList.querySelector('#search-error-server-btn')?.addEventListener('click', () => {
          if (typeof window.openServerSettings === 'function') {
            window.openServerSettings();
          } else {
            showToastNotification('Server settings are unavailable right now.');
          }
        });
        if (offlineTracks.length > 0) {
          const label = document.createElement('div');
          label.className = 'search-offline-label';
          label.textContent = localNow.length
            ? `Built-in matches for "${cleanQuery}"`
            : `Saved results for "${cleanQuery}"`;
          resultsList.appendChild(label);
          offlineTracks.forEach((track, index) => resultsList.appendChild(createTrackRow(track, index + 1)));
        }
      }
    }
  };

  if (immediate) {
    performSearch();
  } else {
    state.searchDebounceTimer = setTimeout(performSearch, 300);
  }
}

function renderSearchResults(tracks, options = {}) {
  const container = $('search-results-list');
  if (!container) return;
  container.innerHTML = '';

  const linkResult = options.linkResult !== undefined ? options.linkResult : state.lastSearchLink;
  let list = Array.isArray(tracks)
    ? tracks.filter((t) => t && typeof t === 'object' && !Array.isArray(t))
    : [];
  const filter = state.activeSearchFilter || 'all';
  const currentQuery = $('search-input')?.value?.toLowerCase()?.trim() || '';

  if (filter === 'artists' && currentQuery) {
    const artistMatches = list.filter(t => (t.artist || '').toLowerCase().includes(currentQuery));
    if (artistMatches.length > 0) {
      list = artistMatches;
    }
  } else if (filter === 'albums' && currentQuery) {
    const albumMatches = list.filter(t => (t.album || '').toLowerCase().includes(currentQuery) || (t.title || '').toLowerCase().includes(currentQuery));
    if (albumMatches.length > 0) {
      list = albumMatches;
    }
  }

  const typedRemember = () => {
    const typed = $('search-input')?.value?.trim() || '';
    return extractMusicUrl(typed) ? '' : typed;
  };

  if (linkResult && linkResult.resolved) {
    const resolved = linkResult.resolved;
    const directTrack = linkResult.directTrack || ((resolved.platform === 'youtube' && resolved.track && resolved.track.id) ? resolved.track : null);
    const directId = directTrack && directTrack.id ? String(directTrack.id) : '';
    const relatedRemember = linkResult.query || '';

    container.appendChild(createLinkResultCard(resolved, {
      fromMobile: false,
      rememberQuery: relatedRemember,
      cardClickPlays: !!directTrack
    }));

    const seen = new Set();
    if (directId) seen.add(directId);
    const relatedList = [];
    (linkResult.related || []).forEach((t) => {
      if (!t || typeof t !== 'object' || !t.id) return;
      const id = String(t.id);
      if (seen.has(id)) return;
      seen.add(id);
      relatedList.push(t);
    });

    if (directId) {
      if (relatedList.length > 0) {
        const labelEl = document.createElement('div');
        labelEl.className = 'sb-section-label';
        labelEl.textContent = 'More like this';
        container.appendChild(labelEl);
        relatedList.forEach((track, index) => container.appendChild(createTrackRow(track, index + 1)));
      }
      return;
    }

    if (filter !== 'all' && list.length > 0) {
      list.forEach((track, index) => container.appendChild(createTrackRow(track, index + 1)));
      return;
    }

    if (relatedList.length === 0) {
      const nomatch = document.createElement('div');
      nomatch.className = 'sb-link-nomatch';
      nomatch.innerHTML = `
        <p class="sb-link-nomatch-title">No match for "${escapeHTML(resolved.title || 'this link')}" in SongBuddy yet.</p>
        <p class="sb-search-empty-text">Try searching by song title or artist instead.</p>
      `;
      container.appendChild(nomatch);
      return;
    }

    const labelEl = document.createElement('div');
    labelEl.className = 'sb-section-label';
    labelEl.textContent = 'Best match on SongBuddy';
    container.appendChild(labelEl);
    container.appendChild(createTopResultCard(relatedList[0], {
      fromMobile: false,
      eyebrow: 'Best match',
      rememberQuery: relatedRemember
    }));
    if (relatedList.length > 1) {
      const moreLabel = document.createElement('div');
      moreLabel.className = 'sb-section-label';
      moreLabel.textContent = 'More songs';
      container.appendChild(moreLabel);
      relatedList.slice(1).forEach((track, index) => container.appendChild(createTrackRow(track, index + 1)));
    }
    return;
  }

  if (!list.length) {
    container.innerHTML = `<p style="color:var(--text-muted); padding:20px;">No matching tracks found.</p>`;
    return;
  }

  const rememberQuery = options.rememberQuery !== undefined ? options.rememberQuery : typedRemember();
  const showTop = filter === 'all';
  let rest = list;
  if (showTop) {
    container.appendChild(createTopResultCard(list[0], {
      fromMobile: false,
      eyebrow: 'Top result',
      rememberQuery: rememberQuery || undefined
    }));
    rest = list.slice(1);
    if (rest.length > 0) {
      const labelEl = document.createElement('div');
      labelEl.className = 'sb-section-label';
      labelEl.textContent = 'More songs';
      container.appendChild(labelEl);
    }
  }
  rest.forEach((track, index) => {
    const row = createTrackRow(track, index + 1);
    container.appendChild(row);
  });
}

// ============================================================================
// Neumorphic Dock & Navigation Helpers
// ============================================================================
function updateDockActive(activeId) {
  document.querySelectorAll('.neu-dock-item').forEach(item => {
    if (item.id === activeId) {
      item.classList.add('active');
    } else {
      item.classList.remove('active');
    }
  });
}

const GUEST_POPOVER_AVATAR = GUEST_AVATAR_SRC;

function updateDockPopoverUser() {
  const user = state.user;
  const identity = getProfileIdentity();
  const nameEl = $('dock-popover-name');
  const avatarEl = $('dock-popover-avatar');
  const badgeEl = $('dock-popover-badge');
  const accountLabel = $('dock-action-account-label');
  if (user) {
    if (nameEl) nameEl.textContent = identity.displayName || user.name || 'Listener';
    setAvatarImage(avatarEl, identity.photo || user.avatar || GUEST_POPOVER_AVATAR);
    if (badgeEl) badgeEl.textContent = user.plan || 'Cloud Synced';
    if (accountLabel) accountLabel.textContent = 'Account / Switch';
  } else {
    if (nameEl) nameEl.textContent = identity.displayName || 'Guest Listener';
    setAvatarImage(avatarEl, identity.photo || GUEST_POPOVER_AVATAR);
    if (badgeEl) badgeEl.textContent = 'Local Only';
    if (accountLabel) accountLabel.textContent = 'Sign In / Cloud Sync';
  }
  syncSettingsHubDynamic();
}

function toggleDockUserPopover(forceClose = false) {
  const popover = $('dock-user-popover');
  if (!popover) return;
  if (forceClose || !popover.classList.contains('hidden')) {
    popover.classList.add('hidden');
    // On phones the mini-player is hidden while the popover is open so the full
    // action list stays reachable; closing restores it.
    document.body.classList.remove('dock-popover-open');
    if (isMobileTabLayout()) {
      updateDockActive(document.body.classList.contains('mobile-tab-explore') ? 'dock-btn-home' : 'dock-btn-music');
    } else if (state.activeView === 'home') {
      updateDockActive('dock-btn-home');
    } else {
      updateDockActive('dock-btn-music');
    }
  } else {
    updateDockPopoverUser();
    popover.classList.remove('hidden');
    document.body.classList.add('dock-popover-open');
    updateDockActive('dock-btn-user');
  }
}

// ============================================================================
// View Navigation
// ============================================================================
function switchView(viewName, subMode = 'favourites') {
  const views = {
    home: $('view-home'),
    search: $('view-search'),
    library: $('view-library'),
    radio: $('view-radio')
  };

  if (!views[viewName]) return;
  state.activeView = viewName;

  Object.values(views).forEach(v => v?.classList.remove('active'));
  views[viewName].classList.add('active');

  if (viewName === 'library') {
    if (subMode === 'recent') {
      renderLibraryHistory();
    } else if (subMode === 'playlist') {
      renderPlaylist(state.currentViewingPlaylist);
    } else {
      renderLikedTracks();
    }
  }

  // Update active navigation item
  document.querySelectorAll('.nav-item').forEach(item => {
    if (item.dataset.view === viewName || (viewName === 'library' && item.dataset.view === subMode)) {
      item.classList.add('active');
    } else if (item.dataset.view) {
      item.classList.remove('active');
    }
  });

  // Sync mobile quick nav ribbon
  document.querySelectorAll('.mq-pill[data-mq-view]').forEach(pill => {
    const matchesView = pill.dataset.mqView === viewName || (viewName === 'library' && pill.dataset.mqView === subMode);
    pill.classList.toggle('active', matchesView);
  });
  if (viewName !== 'search') $('btn-mq-podcasts')?.classList.remove('active');

  // Sync floating dock active status
  if (window.innerWidth <= 768) {
    updateDockActive(document.body.classList.contains('mobile-tab-explore') ? 'dock-btn-home' : 'dock-btn-music');
  } else if (viewName === 'home') {
    updateDockActive('dock-btn-home');
  } else {
    updateDockActive('dock-btn-music');
  }
}
window.switchView = switchView;

function handleNavigationClick(view) {
  // Update active state across all nav items
  document.querySelectorAll('.nav-item').forEach(el => {
    el.classList.toggle('active', el.dataset.view === view);
  });

  switch (view) {
    case 'home':
      switchView('home');
      $('main-feed')?.scrollTo({ top: 0, behavior: getScrollBehavior() });
      showToastNotification('Home Feed');
      break;

    case 'genres':
      switchView('home');
      // switchView highlights the Home nav item; keep Genres marked as the origin.
      document.querySelectorAll('.nav-item').forEach(el => {
        el.classList.toggle('active', el.dataset.view === 'genres');
      });
      setTimeout(() => {
        const grid = $('genres-grid') || document.querySelector('.split-col-genres');
        if (grid) {
          grid.scrollIntoView({ behavior: getScrollBehavior(), block: 'center' });
        } else {
          handleSearch('Popular Music Genres 2026');
        }
      }, 80);
      showToastNotification('Genres & Moods');
      break;

    case 'albums':
    case 'lib-albums':
      switchView('search');
      document.querySelectorAll('.filter-pill').forEach(p => {
        p.classList.toggle('active', p.dataset.filter === 'albums');
      });
      state.activeSearchFilter = 'albums';
      const albumQuery = 'Top Trending Albums';
      if ($('search-input')) $('search-input').value = albumQuery;
      handleSearch(albumQuery);
      showToastNotification('Trending Albums');
      break;

    case 'artists':
      switchView('home');
      setTimeout(() => {
        const row = $('artists-row') || document.querySelector('.top-artists-section');
        if (row) {
          row.scrollIntoView({ behavior: getScrollBehavior(), block: 'center' });
        }
      }, 80);
      showToastNotification('Top Artists');
      break;

    case 'radio':
      switchView('radio');
      if (!state.radioQueue || state.radioQueue.length === 0) {
        if (state.currentTrack) {
          loadRadioQueue(state.currentTrack.id);
        } else if (state.featuredTracks.length > 0) {
          loadRadioQueue(state.featuredTracks[0].id);
        } else {
          loadRadioQueue(HERO_SLIDES[1].id);
        }
      }
      showToastNotification('Continuous Radio');
      break;

    case 'recent':
      switchView('library', 'recent');
      showToastNotification('Recently Played');
      break;

    case 'favourites':
      switchView('library', 'favourites');
      showToastNotification('Liked Songs');
      break;

    case 'queue':
      openQueueDrawer();
      break;

    case 'local':
      $('local-audio-file-input')?.click();
      break;

    default:
      switchView('home');
  }
}

// ============================================================================
// Liked Songs & History Management
// ============================================================================
function toggleLike(track) {
  if (!track || !track.id) return;
  const existsIdx = state.likedTracks.findIndex(t => t && typeof t === 'object' && t.id === track.id);
  const willLike = existsIdx === -1;
  if (!willLike) {
    state.likedTracks.splice(existsIdx, 1);
  } else {
    state.likedTracks.unshift(track);
  }

  localStorage.setItem('songbuddy_liked_tracks', JSON.stringify(state.likedTracks));
  scheduleCloudSync();
  renderLikedTracks();
  renderPersonalizedHomeFeed();
  trackRecsEvent(willLike ? 'like' : 'unlike', track, 'player');

  const isLiked = state.likedTracks.some(t => t && typeof t === 'object' && t.id === track.id);
  if (state.currentTrack && state.currentTrack.id === track.id) {
    $('hero-heart-btn')?.classList.toggle('liked', isLiked);
    $('btn-neu-heart')?.classList.toggle('liked', isLiked);
  }
  showToastNotification(willLike ? `Saved "${track.title}" to Favorites` : `Removed "${track.title}" from Favorites`);
}

function renderLikedTracks() {
  $('playlist-action-bar')?.classList.add('hidden');
  const display = $('liked-count-display');
  const heading = document.querySelector('.library-heading');
  const tag = document.querySelector('.library-hero-text .hero-tag');
  const heartBox = document.querySelector('.library-heart-box');

  if (heading) heading.textContent = 'Liked Songs';
  if (tag) tag.textContent = 'COLLECTION';
  const validLiked = sanitizeTrackArray(state.likedTracks);
  if (display) display.textContent = `${validLiked.length} songs saved`;
  if (heartBox) {
    heartBox.innerHTML = `
      <svg viewBox="0 0 24 24" fill="currentColor" width="48" height="48">
        <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/>
      </svg>
    `;
  }

  const list = $('liked-tracks-list');
  if (!list) return;
  list.innerHTML = '';

  if (validLiked.length === 0) {
    list.innerHTML = `
      <div style="text-align:center; padding: 48px 16px; color: var(--text-secondary);">
        <p style="font-size: 1.1rem; font-weight: 600; margin-bottom: 8px;">No favourite songs saved yet</p>
        <p style="font-size: 0.88rem; opacity: 0.8;">Tap the heart icon on any playing track to save it here.</p>
      </div>
    `;
    return;
  }

  validLiked.forEach((track, index) => {
    const row = createTrackRow(track, index + 1);
    list.appendChild(row);
  });
  syncSettingsHubDynamic();
}

function renderLibraryHistory() {
  $('playlist-action-bar')?.classList.add('hidden');
  const display = $('liked-count-display');
  const heading = document.querySelector('.library-heading');
  const tag = document.querySelector('.library-hero-text .hero-tag');
  const heartBox = document.querySelector('.library-heart-box');
  const validHistory = sanitizeTrackArray(state.history);

  if (heading) heading.textContent = 'Recently Played';
  if (tag) tag.textContent = 'LISTENING HISTORY';
  if (display) display.textContent = `${validHistory.length} songs in history`;
  if (heartBox) {
    heartBox.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="48" height="48">
        <circle cx="12" cy="12" r="10"></circle>
        <polyline points="12 6 12 12 16 14"></polyline>
      </svg>
    `;
  }

  const list = $('liked-tracks-list');
  if (!list) return;
  list.innerHTML = '';

  if (validHistory.length === 0) {
    list.innerHTML = `
      <div style="text-align:center; padding: 48px 16px; color: var(--text-secondary);">
        <p style="font-size: 1.1rem; font-weight: 600; margin-bottom: 8px;">No listening history yet</p>
        <p style="font-size: 0.88rem; opacity: 0.8;">Play any track from Explore or Search to see your listening history here.</p>
      </div>
    `;
    return;
  }

  validHistory.forEach((track, index) => {
    const row = createTrackRow(track, index + 1);
    list.appendChild(row);
  });
}

// ============================================================================
// Custom & Dropped Playlists Engine
// ============================================================================
function getCustomPlaylists() {
  try {
    const raw = JSON.parse(localStorage.getItem('songbuddy_custom_playlists') || '[]');
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(item => item !== null && item !== undefined && (typeof item === 'string' || (typeof item === 'object' && !Array.isArray(item))))
      .map((item, idx) => {
        if (typeof item === 'string') {
          return {
            id: `legacy_${idx}_${encodeURIComponent(item)}`,
            name: item || 'Untitled Playlist',
            tracks: [],
            createdAt: new Date().toISOString(),
            isLegacy: true
          };
        }
        const safeName = (item.name !== undefined && item.name !== null && String(item.name).trim() !== '')
          ? String(item.name)
          : ((item.title !== undefined && item.title !== null && String(item.title).trim() !== '') ? String(item.title) : 'Untitled Playlist');
        const safeId = (item.id !== undefined && item.id !== null && String(item.id) !== '')
          ? String(item.id)
          : `pl_${idx}_${encodeURIComponent(safeName)}`;
        return {
          ...item,
          id: safeId,
          name: safeName,
          tracks: sanitizeTrackArray(item.tracks)
        };
      });
  } catch (e) {
    return [];
  }
}

function saveCustomPlaylists(playlists) {
  const safe = Array.isArray(playlists) ? playlists : [];
  try {
    localStorage.setItem('songbuddy_custom_playlists', JSON.stringify(safe));
  } catch (err) {
    console.warn('[Playlist storage error]:', err);
  }
  scheduleCloudSync();
}

function createCustomPlaylist(name) {
  const playlists = getCustomPlaylists();
  const newPl = {
    id: `pl_${Date.now()}`,
    name: name,
    tracks: [],
    trackCount: 0,
    createdAt: new Date().toISOString(),
    type: 'custom'
  };
  playlists.unshift(newPl);
  saveCustomPlaylists(playlists);
  renderSidebarPlaylists();
  openPlaylist(newPl);
  showToastNotification(`Playlist "${name}" created`);
}

function deleteCustomPlaylist(idOrName, clearQueueTracks = false) {
  let playlists = getCustomPlaylists();
  const targetPl = playlists.find(p => p.id === idOrName || p.name === idOrName);
  playlists = playlists.filter(p => p.id !== idOrName && p.name !== idOrName);
  saveCustomPlaylists(playlists);
  renderSidebarPlaylists();

  if (targetPl && clearQueueTracks && targetPl.tracks && targetPl.tracks.length > 0) {
    const plTrackIds = new Set(targetPl.tracks.map(t => t.id || t.query).filter(Boolean));
    if (state.queue && state.queue.length > 0) {
      state.queue = state.queue.filter(t => !plTrackIds.has(t.id || t.query));
      saveQueueToStorage();
      updateQueueBadge();
      renderQueueDrawer();
    }
    if (state.currentTrack && plTrackIds.has(state.currentTrack.id || state.currentTrack.query)) {
      if (state.queue && state.queue.length > 0) {
        playNextTrack();
      } else {
        stopCurrentPlayback({ clearTrack: true });
        renderQueueDrawer();
      }
    }
  }

  if (state.currentViewingPlaylist && (state.currentViewingPlaylist.id === idOrName || state.currentViewingPlaylist.name === idOrName)) {
    state.currentViewingPlaylist = null;
    switchView('library', 'favourites');
  }
}

function removeTrackFromPlaylist(idOrName, trackIndex) {
  const playlists = getCustomPlaylists();
  const pl = playlists.find(p => p.id === idOrName || p.name === idOrName);
  if (pl && pl.tracks && pl.tracks[trackIndex]) {
    const removed = pl.tracks.splice(trackIndex, 1)[0];
    pl.trackCount = pl.tracks.length;
    saveCustomPlaylists(playlists);
    renderSidebarPlaylists();
    renderPlaylist(pl);
    showToastNotification(`Removed "${removed.title}" from playlist`);
  }
}

function calculatePlaylistDuration(tracks) {
  if (!Array.isArray(tracks) || tracks.length === 0) return '0 min';
  let totalSecs = 0;
  tracks.forEach(t => {
    if (!t || typeof t !== 'object') return;
    if (t.duration && !isNaN(t.duration)) {
      totalSecs += Number(t.duration);
    } else if (typeof t.duration_formatted === 'string' && t.duration_formatted.includes(':')) {
      const parts = t.duration_formatted.split(':').map(Number);
      if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
        totalSecs += parts[0] * 60 + parts[1];
      } else {
        totalSecs += 210;
      }
    } else {
      totalSecs += 210;
    }
  });
  const mins = Math.round(totalSecs / 60);
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `${hrs} hr ${remMins} min`;
  }
  return `${mins} min`;
}

function openPlaylist(playlist) {
  if (!playlist) return;
  state.currentViewingPlaylist = playlist;
  switchView('library', 'playlist');
}

function renderPlaylist(playlist) {
  if (!playlist) return;
  state.currentViewingPlaylist = playlist;

  const display = $('liked-count-display');
  const heading = document.querySelector('.library-heading');
  const tag = document.querySelector('.library-hero-text .hero-tag');
  const iconBox = document.querySelector('.library-heart-box');
  const actionBar = $('playlist-action-bar');

  if (heading) heading.textContent = playlist.name || 'Untitled Playlist';
  if (tag) tag.textContent = 'CUSTOM PLAYLIST';
  if (display) {
    const dur = calculatePlaylistDuration(playlist.tracks || []);
    display.textContent = `${(playlist.tracks || []).length} songs • ${dur}`;
  }
  if (iconBox) {
    iconBox.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="44" height="44">
        <path d="M9 18V5l12-2v13"></path>
        <circle cx="6" cy="18" r="3"></circle>
        <circle cx="18" cy="16" r="3"></circle>
      </svg>
    `;
  }

  if (actionBar) {
    actionBar.classList.remove('hidden');

    const playAllBtn = $('btn-playlist-play-all');
    if (playAllBtn) {
      playAllBtn.onclick = () => {
        if (playlist.tracks && playlist.tracks.length > 0) {
          playTrack(playlist.tracks[0]);
          state.queue = [...playlist.tracks.slice(1)];
          saveQueueToStorage();
          updateQueueBadge();
          renderQueueDrawer();
          showToastNotification(`Playing "${playlist.name}" (${playlist.tracks.length} tracks)`);
        }
      };
    }

    const shuffleBtn = $('btn-playlist-shuffle');
    if (shuffleBtn) {
      shuffleBtn.onclick = () => {
        if (playlist.tracks && playlist.tracks.length > 0) {
          const shuffled = [...playlist.tracks].sort(() => Math.random() - 0.5);
          playTrack(shuffled[0]);
          state.queue = [...shuffled.slice(1)];
          saveQueueToStorage();
          updateQueueBadge();
          renderQueueDrawer();
          showToastNotification(`Shuffling "${playlist.name}"`);
        }
      };
    }

    const addBtn = $('btn-playlist-add-tracks');
    if (addBtn) {
      addBtn.onclick = () => {
        openDropMusicModal(playlist.name);
      };
    }

    const deleteBtn = $('btn-playlist-delete');
    if (deleteBtn) {
      deleteBtn.onclick = () => {
        if (confirm(`Are you sure you want to delete playlist "${playlist.name}"?\n(This will also stop and clear any queued songs from this list)`)) {
          activeScraperSessionId++;
          deleteCustomPlaylist(playlist.id || playlist.name, true);
          showToastNotification(`Deleted playlist "${playlist.name}"`);
        }
      };
    }
  }

  const list = $('liked-tracks-list');
  if (!list) return;
  list.innerHTML = '';

  const tracks = playlist.tracks || [];
  if (tracks.length === 0) {
    list.innerHTML = `
      <div style="text-align:center; padding: 48px 16px; color: var(--text-secondary);">
        <p style="font-size: 1.1rem; font-weight: 600; margin-bottom: 8px;">No songs in this playlist yet</p>
        <p style="font-size: 0.88rem; opacity: 0.8;">Drag and drop audio files, a music folder, or song lists anywhere to add them!</p>
        <button type="button" class="sb-btn sb-btn-primary" id="btn-empty-playlist-drop" style="margin-top:16px;">
          <span>Drop / Import Songs</span>
        </button>
      </div>
    `;
    $('btn-empty-playlist-drop')?.addEventListener('click', () => {
      openDropMusicModal(playlist.name);
    });
    return;
  }

  tracks.forEach((track, index) => {
    const row = createTrackRow(track, index + 1);
    row.classList.add('has-remove-btn');

    // Clicking row plays this song and queues the remaining tracks in the playlist
    row.addEventListener('click', (e) => {
      if (e.target.closest('.chart-queue-btn') || e.target.closest('.btn-remove-track')) return;
      playTrack(track);
      state.queue = [...tracks.slice(index + 1)];
      saveQueueToStorage();
      updateQueueBadge();
      renderQueueDrawer();
    });

    // Remove button
    const removeBtn = document.createElement('button');
    removeBtn.className = 'btn-remove-track';
    removeBtn.title = 'Remove from playlist';
    removeBtn.setAttribute('aria-label', 'Remove from playlist');
    removeBtn.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" width="14" height="14">
        <polyline points="3 6 5 6 21 6"></polyline>
        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
      </svg>
    `;
    removeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      removeTrackFromPlaylist(playlist.id || playlist.name, index);
    });
    row.appendChild(removeBtn);

    list.appendChild(row);
  });
}

function renderSidebarPlaylists() {
  const list = $('sidebar-playlists');
  if (!list) return;

  const createBtn = $('btn-create-playlist');
  const dropBtn = $('btn-sidebar-drop-music');
  list.innerHTML = '';
  if (createBtn) list.appendChild(createBtn);
  if (dropBtn) list.appendChild(dropBtn);

  const defaults = [
    { title: 'Design Flow', query: 'Chill Electronic Beats Focus Study' },
    { title: 'Best of 2020', query: 'Best Pop and Hip Hop Hits 2020' }
  ];

  defaults.forEach(item => {
    const li = document.createElement('li');
    li.className = 'nav-item playlist-item';
    li.dataset.query = item.query;
    li.innerHTML = `<span class="bullet-dot"></span><span class="nav-label">${escapeHTML(item.title)}</span>`;
    li.addEventListener('click', () => {
      if ($('search-input')) $('search-input').value = item.query;
      handleSearch(item.query);
      showToastNotification(`Opening ${item.title}`);
    });
    list.appendChild(li);
  });

  const saved = getCustomPlaylists();
  saved.forEach(pl => {
    const li = document.createElement('li');
    li.className = 'nav-item playlist-item custom-playlist-item';
    const isCustomWithTracks = pl.tracks && Array.isArray(pl.tracks) && pl.tracks.length > 0;
    const badgeColor = isCustomWithTracks ? 'var(--accent-primary, #fa2d48)' : 'var(--wrap-cyan, #10b981)';
    const countBadge = isCustomWithTracks ? `<span class="sidebar-pl-count">${pl.tracks.length}</span>` : '';
    li.innerHTML = `
      <span class="bullet-dot" style="background:${badgeColor};"></span>
      <span class="nav-label" title="${escapeHTML(pl.name || pl.title)}">${escapeHTML(pl.name || pl.title)}</span>
      ${countBadge}
      <button class="sidebar-pl-del-btn" title="Delete playlist" aria-label="Delete playlist">
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="3 6 5 6 21 6"></polyline>
          <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
        </svg>
      </button>
    `;
    li.addEventListener('click', (e) => {
      if (e.target.closest('.sidebar-pl-del-btn')) return;
      if (isCustomWithTracks) {
        openPlaylist(pl);
      } else {
        const query = pl.query || pl.name || pl.title;
        if ($('search-input')) $('search-input').value = query;
        handleSearch(query);
      }
      showToastNotification(`Opening ${pl.name || pl.title}`);
    });

    const delBtn = li.querySelector('.sidebar-pl-del-btn');
    delBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (confirm(`Delete playlist "${pl.name || pl.title}"?\n(This will also stop and clear any queued songs from this list)`)) {
        activeScraperSessionId++;
        deleteCustomPlaylist(pl.id || pl.name, true);
        showToastNotification(`Deleted playlist "${pl.name || pl.title}"`);
      }
    });

    list.appendChild(li);
  });
}

// ============================================================================
// Drag & Drop Music Parser & Automatic Playlist Creator
// ============================================================================
function parseTrackFromFileName(fileName) {
  const base = fileName.replace(/\.[^/.]+$/, '').trim();
  // Strip leading track numbering: "01.", "01 -", "1 ", "[01]"
  let clean = base.replace(/^\s*\[?\d+\]?[\s._\-–—]+\s*/, '');
  // Split on " - ", " – ", " — "
  const parts = clean.split(/\s*[\-–—]\s*/);
  let artist = 'Local Artist';
  let title = clean;
  if (parts.length >= 2) {
    artist = parts[0].trim();
    title = parts.slice(1).join(' - ').trim();
  }
  // Strip junk tags: (Official Video), [320kbps], [HQ], etc.
  title = title.replace(/\s*[\(\[](?:official\s*(?:video|audio|music\s*video|lyric\s*video|visualizer)?|320\s*kbps|hq|hd|remastered|lyrics?|audio)[\)\]]/gi, '').trim();
  return {
    title: title || base,
    artist: artist || 'Local Artist'
  };
}

function parseM3uContent(text) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const tracks = [];
  let currentTitle = '';
  let currentArtist = 'Playlist Track';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXTINF:')) {
      const commaIdx = line.indexOf(',');
      if (commaIdx !== -1) {
        const info = line.substring(commaIdx + 1).trim();
        const parts = info.split(/\s*[\-–—]\s*/);
        if (parts.length >= 2) {
          currentArtist = parts[0].trim();
          currentTitle = parts.slice(1).join(' - ').trim();
        } else {
          currentTitle = info;
        }
      }
    } else if (!line.startsWith('#')) {
      const isUrl = /^https?:\/\//i.test(line);
      const title = currentTitle || parseTrackFromFileName(line.split(/[/\\]/).pop()).title;
      const artist = currentArtist || 'Playlist Track';
      tracks.push({
        id: isUrl ? `url-${Date.now()}-${tracks.length}` : `online-query-${Date.now()}-${tracks.length}`,
        title: title,
        artist: artist,
        streamUrl: isUrl ? line : '',
        query: `${title} ${artist}`.trim(),
        isLocal: false,
        isSearchable: !isUrl,
        duration_formatted: 'Streaming',
        thumbnail: generateFallbackCover(title, artist)
      });
      currentTitle = '';
      currentArtist = 'Playlist Track';
    }
  }
  return tracks;
}

function updateTrackRowInDOM(track, oldId) {
  if (!track) return;
  const selectors = [];
  if (track.id) selectors.push(`.chart-row[data-track-id="${CSS.escape(track.id)}"]`);
  if (oldId) selectors.push(`.chart-row[data-track-id="${CSS.escape(oldId)}"]`);
  if (track.query) selectors.push(`.chart-row[data-query="${CSS.escape(track.query)}"]`);

  const rows = document.querySelectorAll(selectors.join(', '));
  rows.forEach(row => {
    row.dataset.trackId = track.id;
    const thumbImg = row.querySelector('.chart-thumb');
    const titleSpan = row.querySelector('.chart-title');
    const artistSpan = row.querySelector('.chart-artist');
    const timeSpan = row.querySelector('.chart-time');

    if (thumbImg && track.thumbnail && !track.thumbnail.startsWith('data:image/svg')) {
      thumbImg.src = track.thumbnail;
    }
    if (titleSpan && track.title) {
      titleSpan.textContent = track.title;
    }
    if (artistSpan && track.artist) {
      artistSpan.textContent = track.artist;
    }
    if (timeSpan && track.duration_formatted) {
      timeSpan.textContent = track.duration_formatted;
    }
  });
}

function parseTextSongList(text, sourceFileName = '') {
  const cleanText = (text || '').replace(/^\uFEFF/, '');
  const lines = cleanText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const tracks = [];
  let detectedTitle = '';

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    if (!rawLine || rawLine.length < 2) continue;

    // Detect playlist header from line 1 (e.g. "# Roadtrip 2026", "Playlist: My Hits")
    if (idx === 0 && (/^#+\s*/.test(rawLine) || /^(?:playlist|mix|album|title)\s*:\s*/i.test(rawLine))) {
      detectedTitle = rawLine.replace(/^#+\s*/, '').replace(/^(?:playlist|mix|album|title)\s*:\s*/i, '').trim();
      continue;
    }
    // Skip comment lines
    if (/^(?:#|\/\/|\/\*)/.test(rawLine)) continue;

    // 1. Strip numbering and bullets: "1.", "1)", "[1]", "(1)", "01 -", "01.", "*", "-", "•", ">", "~"
    let clean = rawLine.replace(/^\s*(?:\[\d+\]|\(\d+\)|\d+[\s.)\-–—]+)/, '').trim();
    clean = clean.replace(/^[\*\-•>~–—]+\s*/, '').trim();
    clean = clean.replace(/^["'“](.+)["'”]$/, '$1').trim();
    if (!clean || clean.length < 2) continue;

    // 2. Direct YouTube link check
    const ytMatch = clean.match(/(?:youtube\.com\/(?:watch\?v=|embed\/|v\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
    if (ytMatch) {
      const vidId = ytMatch[1];
      tracks.push({
        id: vidId,
        title: `YouTube Track (${vidId})`,
        artist: 'Online Stream',
        duration_formatted: 'Online',
        thumbnail: `https://i.ytimg.com/vi/${vidId}/hqdefault.jpg`,
        isLocal: false,
        isSearchable: false,
        query: clean
      });
      continue;
    }

    // 3. Direct Spotify track link check
    const spMatch = clean.match(/open\.spotify\.com\/track\/([a-zA-Z0-9]+)/);
    if (spMatch) {
      clean = clean.replace(/https?:\/\/open\.spotify\.com\/track\/[^\s]+/, '').trim();
      if (!clean) clean = `Spotify Track ${spMatch[1]}`;
    }

    // 4. Split title and artist using smart patterns:
    // Pattern A: "Song Title by Artist Name"
    const byMatch = clean.match(/^(.+?)\s+by\s+(.+)$/i);
    // Pattern B: "[Artist] Title" or "(Artist) Title"
    const bracketMatch = clean.match(/^[\[\(]([^\]\)]+)[\]\)]\s*[\-–—:]?\s*(.+)$/);
    // Pattern C: "Artist - Title" or "Artist : Title" or "Artist | Title"
    const sepParts = clean.split(/\s*[\-–—:|]\s*/);

    let artist = 'Various Artists';
    let title = clean;

    if (byMatch && byMatch[1] && byMatch[2]) {
      title = byMatch[1].trim();
      artist = byMatch[2].trim();
    } else if (bracketMatch && bracketMatch[1] && bracketMatch[2]) {
      artist = bracketMatch[1].trim();
      title = bracketMatch[2].trim();
    } else if (sepParts.length >= 2) {
      artist = sepParts[0].trim();
      title = sepParts.slice(1).join(' - ').trim();
    } else if (clean.includes(',')) {
      const commaParts = clean.split(/\s*,\s*/);
      if (commaParts.length === 2) {
        title = commaParts[0].trim();
        artist = commaParts[1].trim();
      }
    }

    title = title.replace(/\s*[\(\[](?:official\s*(?:video|audio|music\s*video|lyric\s*video|visualizer)?|320\s*kbps|hq|hd|remastered|lyrics?|audio)[\)\]]/gi, '').trim();

    tracks.push({
      id: `online-query-${Date.now()}-${tracks.length}-${Math.random().toString(36).substr(2, 4)}`,
      title: title || clean,
      artist: artist || 'Various Artists',
      query: clean,
      duration_formatted: 'Scraping...',
      thumbnail: generateFallbackCover(title || clean, artist || 'Song'),
      isSearchable: true,
      isLocal: false
    });
  }

  tracks.detectedPlaylistName = detectedTitle;
  return tracks;
}

let activeScraperSessionId = 0;

async function startBackgroundScraper(playlist, tracks) {
  const searchableTracks = (tracks || []).filter(t => t && t.isSearchable);
  if (searchableTracks.length === 0) return;

  const sessionId = ++activeScraperSessionId;
  const total = searchableTracks.length;
  let resolvedCount = 0;

  // Let track 0 start playing first with 400ms headstart
  await new Promise(r => setTimeout(r, 400));

  for (let i = 0; i < searchableTracks.length; i++) {
    if (activeScraperSessionId !== sessionId) {
      console.log('[Scraper] Newer scrape session started, canceling previous session.');
      break;
    }

    const track = searchableTracks[i];
    // If track was already resolved by on-demand playTrack, skip it
    if (!track.isSearchable && track.id && !track.id.startsWith('online-query-')) {
      resolvedCount++;
      continue;
    }

    try {
      const q = track.query || `${track.title} ${track.artist}`.trim();
      const res = await fetch(apiUrl(`/api/search?q=${encodeURIComponent(q)}&limit=1`));
      if (res.ok) {
        let results = await res.json();
        // Fallback retry with just title if composite failed
        if ((!results || results.length === 0) && track.title && track.title !== q) {
          const fallbackRes = await fetch(apiUrl(`/api/search?q=${encodeURIComponent(track.title)}&limit=1`));
          if (fallbackRes.ok) {
            results = await fallbackRes.json();
          }
        }
        if (Array.isArray(results) && results.length > 0) {
          const resolved = results[0];
          const oldId = track.id;
          track.id = resolved.id;
          track.title = resolved.title || track.title;
          track.artist = resolved.artist || track.artist;
          track.thumbnail = resolved.thumbnail || track.thumbnail;
          track.duration = resolved.duration;
          track.duration_formatted = resolved.duration_formatted || track.duration_formatted;
          track.streamUrl = resolved.streamUrl || apiUrl(`/api/stream?id=${encodeURIComponent(resolved.id)}`);
          track.isSearchable = false;

          // If playlist cover was default SVG, update with first real track artwork
          if (playlist && (!playlist.cover || playlist.cover.startsWith('data:image/svg'))) {
            playlist.cover = track.thumbnail;
          }

          // Live update the DOM row in the playlist view if currently open
          updateTrackRowInDOM(track, oldId);

          // Update matching track in state.queue
          if (state.queue && state.queue.length > 0) {
            const queueTrack = state.queue.find(q => q && typeof q === 'object' && (q.id === oldId || (q.query && q.query === track.query)));
            if (queueTrack) {
              Object.assign(queueTrack, track);
            }
          }

          // Update currently playing track if it happens to be this one
          if (state.currentTrack && (state.currentTrack.id === oldId || state.currentTrack.query === track.query)) {
            Object.assign(state.currentTrack, track);
            updatePlayerUI(state.currentTrack);
          }
        }
      }
    } catch (err) {
      console.warn(`[Scraper] Could not resolve "${track.query}":`, err);
    }

    resolvedCount++;

    // Save updated playlist to custom playlists
    if (playlist) {
      const allPlaylists = getCustomPlaylists();
      const plIndex = allPlaylists.findIndex(p => p.id === playlist.id);
      if (plIndex !== -1) {
        allPlaylists[plIndex] = playlist;
        saveCustomPlaylists(allPlaylists);
      }
    }
    saveQueueToStorage();
    renderQueueDrawer();

    // Small delay between scrapes (250ms) to ensure smooth browser performance
    await new Promise(r => setTimeout(r, 250));
  }

  if (activeScraperSessionId === sessionId && total > 1) {
    showToastNotification(`Imported ${total} songs from Notepad and ready to play.`, 3500);
  }
}

async function scanDirectoryEntry(itemEntry) {
  if (itemEntry.isFile) {
    return new Promise(resolve => itemEntry.file(resolve, () => resolve(null)));
  } else if (itemEntry.isDirectory) {
    const dirReader = itemEntry.createReader();
    const entries = await new Promise(resolve => {
      const allEntries = [];
      function readNextBatch() {
        dirReader.readEntries(results => {
          if (!results || results.length === 0) {
            resolve(allEntries);
          } else {
            allEntries.push(...results);
            readNextBatch();
          }
        }, () => resolve(allEntries));
      }
      readNextBatch();
    });

    const filePromises = entries.map(e => scanDirectoryEntry(e));
    const nestedFiles = await Promise.all(filePromises);
    return nestedFiles.flat().filter(Boolean);
  }
  return null;
}

function createPlaylistFromTracks(tracks, playlistName, targetMode = 'playlist', autoPlay = true) {
  if (!tracks || tracks.length === 0) return;

  if (targetMode === 'queue') {
    tracks.forEach(t => addToQueue(t, true));
    saveQueueToStorage();
    updateQueueBadge();
    renderQueueDrawer();
    showToastNotification(`Added ${tracks.length} track(s) to queue`);
    if (!state.currentTrack && autoPlay) {
      playTrack(tracks[0]);
    }
    startBackgroundScraper(null, tracks);
    return;
  }

  const playlistId = 'pl_' + Date.now();
  const playlist = {
    id: playlistId,
    name: playlistName || `Playlist (${tracks.length} Songs)`,
    tracks: tracks,
    trackCount: tracks.length,
    createdAt: new Date().toISOString(),
    type: tracks[0]?.isLocal ? 'local' : 'online',
    cover: tracks[0]?.thumbnail || generateFallbackCover(playlistName, 'Playlist')
  };

  const playlists = getCustomPlaylists();
  playlists.unshift(playlist);
  saveCustomPlaylists(playlists);

  renderSidebarPlaylists();
  openPlaylist(playlist);

  // START PLAYING AUTOMATICALLY
  if (autoPlay) {
    playTrack(tracks[0]);
    state.queue = [...tracks.slice(1)];
    saveQueueToStorage();
    updateQueueBadge();
    renderQueueDrawer();
  }

  showToastNotification(`Loading "${tracks[0]?.title || playlist.name}"...`, 4000);

  // PROGRESSIVELY SCRAPE REMAINING TRACKS IN THE BACKGROUND!
  startBackgroundScraper(playlist, tracks);
}

async function handleDroppedMusic(e, forceTarget = null) {
  let targetMode = forceTarget;
  if (!targetMode) {
    const targetEl = document.elementFromPoint(e.clientX, e.clientY);
    if (targetEl && targetEl.closest('#drop-target-queue')) {
      targetMode = 'queue';
    } else {
      targetMode = 'playlist';
    }
  }

  const dt = e.dataTransfer;
  if (!dt) return;

  let collectedFiles = [];
  let detectedFolderName = '';

  // 1. Try webkitGetAsEntry for folders & files
  if (dt.items && dt.items.length > 0) {
    const entryPromises = [];
    for (let i = 0; i < dt.items.length; i++) {
      const item = dt.items[i];
      if (item.webkitGetAsEntry) {
        const entry = item.webkitGetAsEntry();
        if (entry) {
          if (entry.isDirectory && !detectedFolderName) {
            detectedFolderName = entry.name;
          }
          entryPromises.push(scanDirectoryEntry(entry));
        }
      }
    }
    if (entryPromises.length > 0) {
      const results = await Promise.all(entryPromises);
      collectedFiles = results.flat().filter(Boolean);
    }
  }

  // 2. Fallback to dt.files if collectedFiles is empty
  if (collectedFiles.length === 0 && dt.files && dt.files.length > 0) {
    collectedFiles = Array.from(dt.files);
  }

  const audioExtensions = /\.(mp3|wav|ogg|flac|m4a|aac|opus|webm|wma)$/i;
  const playlistExtensions = /\.(m3u|m3u8|pls|xspf)$/i;
  const textExtensions = /\.(txt|csv|json)$/i;

  let finalTracks = [];
  let suggestedPlaylistName = detectedFolderName || '';

  // Process files
  for (const file of collectedFiles) {
    if (audioExtensions.test(file.name)) {
      const parsed = parseTrackFromFileName(file.name);
      const objUrl = URL.createObjectURL(file);
      finalTracks.push({
        id: `local-${Date.now()}-${finalTracks.length}-${Math.random().toString(36).substr(2, 5)}`,
        title: parsed.title,
        artist: parsed.artist,
        duration_formatted: 'Local',
        streamUrl: objUrl,
        thumbnail: generateFallbackCover(parsed.title, parsed.artist),
        isLocal: true,
        fileName: file.name
      });
      if (!suggestedPlaylistName && collectedFiles.length === 1) {
        suggestedPlaylistName = parsed.title;
      }
    } else if (playlistExtensions.test(file.name)) {
      const text = await file.text();
      const m3uTracks = parseM3uContent(text);
      finalTracks.push(...m3uTracks);
      if (!suggestedPlaylistName) {
        suggestedPlaylistName = file.name.replace(/\.[^/.]+$/, '');
      }
    } else if (textExtensions.test(file.name)) {
      const text = await file.text();
      const txtTracks = parseTextSongList(text, file.name);
      finalTracks.push(...txtTracks);
      if (!suggestedPlaylistName) {
        suggestedPlaylistName = txtTracks.detectedPlaylistName || file.name.replace(/\.[^/.]+$/, '');
      }
    }
  }

  // 3. If no files, check dropped text content (dragged from webpage, notepad, etc.)
  if (finalTracks.length === 0) {
    const rawText = dt.getData('text/plain') || dt.getData('text/uri-list');
    if (rawText && rawText.trim()) {
      const parsed = parseTextSongList(rawText);
      finalTracks = parsed;
      suggestedPlaylistName = parsed.detectedPlaylistName || 'Dropped Song List';
    }
  }

  if (finalTracks.length === 0) {
    showToastNotification('No music files detected. Drop audio files, a folder, or a text list.', 4000);
    return;
  }

  // Name playlist
  const now = new Date();
  const dateStr = now.toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const playlistName = suggestedPlaylistName || `Dropped Playlist (${finalTracks.length} Songs) • ${dateStr}`;

  createPlaylistFromTracks(finalTracks, playlistName, targetMode, true);
}

function openDropMusicModal(suggestedName = '') {
  const modal = $('music-drop-modal');
  if (!modal) return;
  if (suggestedName && $('drop-modal-playlist-name')) {
    $('drop-modal-playlist-name').value = suggestedName;
  }
  openAccessibleModal(modal, $('drop-modal-text-list') || $('btn-close-drop-modal'));
}

function closeDropMusicModal() {
  const modal = $('music-drop-modal');
  if (modal) closeAccessibleModal(modal);
}

function initDropMusicFeature() {
  let dragDepth = 0;

  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth++;
    if (e.dataTransfer) {
      $('music-drop-overlay')?.classList.remove('hidden');
    }
  });

  window.addEventListener('dragleave', (e) => {
    e.preventDefault();
    dragDepth--;
    if (dragDepth <= 0) {
      dragDepth = 0;
      $('music-drop-overlay')?.classList.add('hidden');
    }
  });

  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';

    const pt = document.elementFromPoint(e.clientX, e.clientY);
    const isQueue = pt && pt.closest('#drop-target-queue');
    $('drop-target-queue')?.classList.toggle('active-zone', !!isQueue);
    $('drop-target-playlist')?.classList.toggle('active-zone', !isQueue);
  });

  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    $('music-drop-overlay')?.classList.add('hidden');
    await handleDroppedMusic(e);
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      $('music-drop-overlay')?.classList.add('hidden');
      closeDropMusicModal();
      dragDepth = 0;
    }
  });

  const sidebarDropBtn = $('btn-sidebar-drop-music');
  sidebarDropBtn?.addEventListener('click', () => openDropMusicModal());
  sidebarDropBtn?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openDropMusicModal();
    }
  });
  $('btn-library-open-drop')?.addEventListener('click', () => openDropMusicModal());
  $('btn-close-drop-modal')?.addEventListener('click', closeDropMusicModal);
  $('btn-cancel-drop-modal')?.addEventListener('click', closeDropMusicModal);
  $('drop-modal-backdrop')?.addEventListener('click', closeDropMusicModal);

  $('btn-library-upload-notepad')?.addEventListener('click', () => {
    $('drop-notepad-input')?.click();
  });

  $('btn-modal-browse-notepad')?.addEventListener('click', () => {
    $('drop-notepad-input')?.click();
  });

  $('drop-notepad-input')?.addEventListener('change', async (e) => {
    const file = (e.target.files || [])[0];
    if (!file) return;
    if (!ytPlayer && window.YT && window.YT.Player) {
      initYouTubeAudioDriver();
    }
    if (ytPlayer && typeof ytPlayer.unMute === 'function') {
      try {
        ytPlayer.unMute();
        ytPlayer.setVolume(state.volume * 100);
      } catch (err) {
        console.debug('Player unmute on drop warning:', err);
      }
    }
    closeDropMusicModal();
    const text = await file.text();
    const baseName = file.name.replace(/\.[^/.]+$/, '').trim();
    const tracks = parseTextSongList(text, baseName);
    if (tracks.length === 0) {
      showToastNotification('No songs found in file. Please write one song per line.', 4000);
      e.target.value = '';
      return;
    }
    const playlistName = tracks.detectedPlaylistName || baseName || 'Notepad Song Mix';
    showToastNotification(`Loaded "${file.name}" (${tracks.length} tracks). Playing...`, 4000);
    createPlaylistFromTracks(tracks, playlistName, 'playlist', true);
    e.target.value = '';
  });

  $('btn-modal-browse-files')?.addEventListener('click', () => {
    $('drop-file-input')?.click();
  });

  $('btn-modal-browse-folder')?.addEventListener('click', () => {
    $('drop-folder-input')?.click();
  });

  $('drop-file-input')?.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    closeDropMusicModal();
    const fakeDT = { files, items: [] };
    await handleDroppedMusic({ dataTransfer: fakeDT, clientX: 0, clientY: 0 }, 'playlist');
    e.target.value = '';
  });

  $('drop-folder-input')?.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    closeDropMusicModal();
    let folderName = '';
    if (files[0] && files[0].webkitRelativePath) {
      folderName = files[0].webkitRelativePath.split('/')[0];
    }
    const fakeDT = { files, items: [] };
    await handleDroppedMusic({ dataTransfer: fakeDT, clientX: 0, clientY: 0 }, 'playlist');
    e.target.value = '';
  });

  const modalDropZone = $('modal-drop-zone');
  if (modalDropZone) {
    modalDropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      modalDropZone.classList.add('dragover');
    });
    modalDropZone.addEventListener('dragleave', () => {
      modalDropZone.classList.remove('dragover');
    });
    modalDropZone.addEventListener('drop', async (e) => {
      e.preventDefault();
      modalDropZone.classList.remove('dragover');
      closeDropMusicModal();
      await handleDroppedMusic(e, 'playlist');
    });
  }

  $('btn-clear-drop-modal')?.addEventListener('click', () => {
    if ($('drop-modal-text-list')) $('drop-modal-text-list').value = '';
    if ($('drop-modal-playlist-name')) $('drop-modal-playlist-name').value = '';
    if ($('drop-notepad-input')) $('drop-notepad-input').value = '';
    showToastNotification('Cleared list');
  });

  $('btn-submit-drop-modal')?.addEventListener('click', () => {
    const text = $('drop-modal-text-list')?.value.trim();
    const name = $('drop-modal-playlist-name')?.value.trim();
    if (!text) {
      showToastNotification('Please paste a song list or choose audio files.');
      return;
    }
    const tracks = parseTextSongList(text);
    if (tracks.length === 0) {
      showToastNotification('No valid songs found in the pasted text.');
      return;
    }
    closeDropMusicModal();
    const now = new Date();
    const dateStr = now.toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const playlistName = name || tracks.detectedPlaylistName || `Notepad Mix (${tracks.length} Songs) • ${dateStr}`;
    createPlaylistFromTracks(tracks, playlistName, 'playlist', true);
    if ($('drop-modal-text-list')) $('drop-modal-text-list').value = '';
    if ($('drop-modal-playlist-name')) $('drop-modal-playlist-name').value = '';
  });
}

// ============================================================================
// Helpers: SVG Cover Fallback & Formatters
// ============================================================================
function generateFallbackCover(title, artist) {
  const safeTitle = (title !== undefined && title !== null && String(title).trim() !== '')
    ? String(title).trim()
    : 'SB';
  const initials = safeTitle.substring(0, 2).toUpperCase();
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300" viewBox="0 0 300 300">
    <defs>
      <linearGradient id="grad" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="#fa2d48"/>
        <stop offset="100%" stop-color="#14151c"/>
      </linearGradient>
    </defs>
    <rect width="300" height="300" fill="url(#grad)"/>
    <text x="50%" y="54%" font-family="system-ui, sans-serif" font-size="72" font-weight="bold" fill="#ffffff" text-anchor="middle" dominant-baseline="middle">${initials}</text>
  </svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function formatTime(seconds) {
  if (isNaN(seconds) || seconds < 0) return '0:00';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

function escapeHTML(str) {
  if (str === null || str === undefined) return '';
  return String(str).replace(/[&<>"']/g, m => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'
  })[m]);
}

// ============================================================================
// Dynamic Thumbnail Ambilight & Perimeter Roaming Light System
// ============================================================================
const VIBRANT_FALLBACK_PALETTES = [
  { r: 240, g: 30, b: 60, name: 'Crimson Starboy' },
  { r: 255, g: 45, b: 120, name: 'Neon Magenta' },
  { r: 139, g: 92, b: 246, name: 'Cyber Violet' },
  { r: 14, g: 165, b: 233, name: 'Electric Cyan' },
  { r: 245, g: 158, b: 11, name: 'Golden Amber' },
  { r: 16, g: 185, b: 129, name: 'Emerald Wave' },
  { r: 249, g: 115, b: 22, name: 'Sunset Flame' },
  { r: 99, g: 102, b: 241, name: 'Studio Indigo' }
];

function fallbackColorFromTrack(track) {
  const seed = `${track?.title || ''}-${track?.artist || ''}-${track?.id || 'sb'}`;
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash << 5) - hash + seed.charCodeAt(i);
    hash |= 0;
  }
  const idx = Math.abs(hash) % VIBRANT_FALLBACK_PALETTES.length;
  return VIBRANT_FALLBACK_PALETTES[idx];
}

function updateAmbientThumbnailColors(track) {
  if (!track) return;
  const fallback = fallbackColorFromTrack(track);

  // If no thumbnail or fallback cover, use curated vibrant palette immediately
  if (!track.thumbnail) {
    applyAmbientColors(fallback);
    return;
  }

  let src = track.thumbnail;
  if (src.includes('hq720.jpg')) {
    src = src.replace('hq720.jpg', 'hqdefault.jpg');
  }

  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.src = src;

  img.onload = () => {
    try {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      const size = 28;
      canvas.width = size;
      canvas.height = size;
      ctx.drawImage(img, 0, 0, size, size);
      const data = ctx.getImageData(0, 0, size, size).data;

      let bestColor = null;
      let maxScore = -1;
      let rSum = 0, gSum = 0, bSum = 0, count = 0;

      for (let i = 0; i < data.length; i += 4) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const a = data[i + 3];

        if (a < 128) continue;
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const delta = max - min;
        const sum = r + g + b;

        // Skip pitch black and washed out whites
        if (sum > 60 && sum < 700 && delta > 25) {
          // Score by saturation and brightness
          const score = delta * (1 + max / 255);
          if (score > maxScore) {
            maxScore = score;
            bestColor = { r, g, b };
          }
        }
        rSum += r;
        gSum += g;
        bSum += b;
        count++;
      }

      if (bestColor) {
        applyAmbientColors(bestColor);
      } else if (count > 0 && (rSum + gSum + bSum) / count > 80) {
        applyAmbientColors({
          r: Math.min(255, Math.round((rSum / count) * 1.2)),
          g: Math.min(255, Math.round((gSum / count) * 1.2)),
          b: Math.min(255, Math.round((bSum / count) * 1.2))
        });
      } else {
        applyAmbientColors(fallback);
      }
    } catch (err) {
      applyAmbientColors(fallback);
    }
  };

  img.onerror = () => {
    applyAmbientColors(fallback);
  };
}

function applyAmbientColors(rgb) {
  if (!rgb || isNaN(rgb.r)) return;
  const root = document.documentElement;
  const rgbStr = `${rgb.r}, ${rgb.g}, ${rgb.b}`;

  root.style.setProperty('--ambient-rgb', rgbStr);
  root.style.setProperty('--ambient-beam', `rgb(${rgbStr})`);
  const rText = Math.round(rgb.r * 0.4 + 255 * 0.6);
  const gText = Math.round(rgb.g * 0.4 + 255 * 0.6);
  const bText = Math.round(rgb.b * 0.4 + 255 * 0.6);
  root.style.setProperty('--ambient-beam-readable', `rgb(${rText}, ${gText}, ${bText})`);
  root.style.setProperty('--ambient-glow', `rgba(${rgbStr}, 0.8)`);
  root.style.setProperty('--ambient-soft', `rgba(${rgbStr}, 0.28)`);
  root.style.setProperty('--ambient-bloom', `rgba(${rgbStr}, 0.12)`);

  // Update dynamic atmospheric aura
  const glow = $('ambient-glow');
  if (glow) {
    glow.style.background = `radial-gradient(circle, rgba(${rgbStr}, 0.22) 0%, rgba(${rgbStr}, 0.08) 45%, transparent 70%)`;
  }

  // Update cinema mode artwork backdrop glow
  const cinGlow = $('cinema-art-glow');
  if (cinGlow) {
    cinGlow.style.background = `radial-gradient(circle, rgba(${rgbStr}, 0.75) 0%, rgba(${rgbStr}, 0.3) 50%, transparent 75%)`;
  }
}

function shiftAmbientAura(seed) {
  // Legacy shim redirects to dynamic track color engine
  if (state.currentTrack) {
    updateAmbientThumbnailColors(state.currentTrack);
  }
}

// TV Mode / Cinema Ambilight Controller (Activated by 'F' button or key)
function openCinemaAmbilight(options = {}) {
  const modal = $('cinema-ambilight-modal');
  if (!modal) return;
  openAccessibleModal(modal, $('btn-close-cinema'));

  if (state.currentTrack) {
    syncCinemaTrack(state.currentTrack);
  } else if (state.featuredTracks && state.featuredTracks.length > 0) {
    playTrack(state.featuredTracks[0]);
    syncCinemaTrack(state.featuredTracks[0]);
  } else {
    syncCinemaTrack(HERO_SLIDES[0]);
  }

  // Request browser Fullscreen for immersive TV experience
  if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
    document.documentElement.requestFullscreen().catch(() => {});
  }

  if (options.showToast !== false) {
    showToastNotification('TV Mode Activated (Press F or Esc to exit)');
  }
}

function closeCinemaAmbilight() {
  const modal = $('cinema-ambilight-modal');
  if (modal) {
    closeAccessibleModal(modal);
  }

  // Exit browser Fullscreen if currently active
  if (document.fullscreenElement && document.exitFullscreen) {
    document.exitFullscreen().catch(() => {});
  }
}

function toggleCinemaAmbilight() {
  const modal = $('cinema-ambilight-modal');
  if (modal && !modal.classList.contains('hidden')) {
    closeCinemaAmbilight();
  } else {
    openCinemaAmbilight();
  }
}

function syncCinemaTrack(track) {
  if (!track) return;
  const title = $('cinema-track-title');
  const artist = $('cinema-track-artist');
  const cover = $('cinema-cover-art');
  if (title) title.textContent = track.title || 'Unknown Title';
  if (artist) artist.textContent = track.artist || 'Unknown Artist';
  if (cover) setSafeCoverArt(cover, track);
}

// ============================================================================
// Apple Music Full-Screen YouTube Video Stream Mode ('F' Key)
// ============================================================================
let hudTimer = null;

function toggleYTVideoFullscreen(force) {
  const wrapper = $('yt-player-wrapper');
  if (!wrapper) return;

  const isFullscreen = wrapper.classList.contains('fullscreen-video');
  const shouldBeFullscreen = force !== undefined ? force : !isFullscreen;

  if (shouldBeFullscreen) {
    state.ytWasMinimized = wrapper.classList.contains('minimized');
    wrapper.classList.remove('minimized');
    wrapper.classList.add('fullscreen-video');
    document.body.classList.add('yt-fullscreen-active');

    syncYTHud(state.currentTrack);

    if (wrapper.requestFullscreen && !document.fullscreenElement) {
      wrapper.requestFullscreen().catch(() => {});
    }

    showToastNotification('Full Screen Video Stream (Press F or Esc to exit)');
    startHudInactivityTimer();
  } else {
    wrapper.classList.remove('fullscreen-video');
    document.body.classList.remove('yt-fullscreen-active');

    if (state.ytWasMinimized) {
      wrapper.classList.add('minimized');
    }

    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }

    stopHudInactivityTimer();
    showToastNotification('Exited Full Screen Video');
  }
}

function syncYTHud(track) {
  if (!track) return;
  const title = $('yt-hud-title');
  const artist = $('yt-hud-artist');
  if (title) title.textContent = track.title || 'Now Playing';
  if (artist) artist.textContent = track.artist || 'YouTube Official Audio';
  updateYTHudPlayState(state.isPlaying);
}

function updateYTHudPlayState(isPlaying) {
  const playSvg = $('yt-hud-play-svg');
  const pauseSvg = $('yt-hud-pause-svg');
  if (playSvg && pauseSvg) {
    if (isPlaying) {
      playSvg.style.display = 'none';
      pauseSvg.style.display = 'block';
    } else {
      playSvg.style.display = 'block';
      pauseSvg.style.display = 'none';
    }
  }
}

function startHudInactivityTimer() {
  const hud = $('yt-fullscreen-hud');
  if (!hud) return;
  hud.classList.remove('hud-hidden');
  clearTimeout(hudTimer);
  hudTimer = setTimeout(() => {
    if ($('yt-player-wrapper')?.classList.contains('fullscreen-video')) {
      hud.classList.add('hud-hidden');
    }
  }, 3500);
}

function stopHudInactivityTimer() {
  clearTimeout(hudTimer);
  const hud = $('yt-fullscreen-hud');
  if (hud) hud.classList.remove('hud-hidden');
}

// ============================================================================
// MediaSession Integration & Background Audio Engine (Runs when Display is Off)
// ============================================================================
const SILENT_AUDIO_DATA = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';

function enableBackgroundAudioSession() {
  if (!state.screenOffPlayback) return;
  // Native Android builds keep the process alive with a mediaPlayback foreground
  // service and a partial wake lock, so the silent WebAudio loop is not needed
  // there (and could fight the real player for audio focus).
  if (getNativePlaybackPlugin()) return;
  let bgKeeper = $('bg-audio-keeper');
  if (!bgKeeper) {
    bgKeeper = document.createElement('audio');
    bgKeeper.id = 'bg-audio-keeper';
    bgKeeper.preload = 'auto';
    bgKeeper.loop = true;
    bgKeeper.setAttribute('playsinline', '');
    bgKeeper.setAttribute('webkit-playsinline', '');
    bgKeeper.setAttribute('x-webkit-airplay', 'allow');
    document.body.appendChild(bgKeeper);
  }
  if (!bgKeeper.src || !bgKeeper.src.startsWith('data:audio/wav')) {
    bgKeeper.src = SILENT_AUDIO_DATA;
  }
  bgKeeper.volume = 0.01;
  bgKeeper.play().catch(() => {});
}

function stopBackgroundAudioSession() {
  const bgKeeper = $('bg-audio-keeper');
  if (bgKeeper) {
    try { bgKeeper.pause(); } catch (e) { console.debug('Keeper pause error:', e); }
  }
}

// Screen Wake Lock Controller
let wakeLockSentinel = null;
function shouldHoldWakeLock() {
  return Boolean(
    state.keepScreenAwake
    || state.cinemaMode
    || (lyricsUiSettings && lyricsUiSettings.keep_screen_on && state.lyrics.isOpen)
  );
}
async function requestScreenWakeLock() {
  if (!('wakeLock' in navigator) || !shouldHoldWakeLock() || wakeLockSentinel) return;
  try {
    const sentinel = await navigator.wakeLock.request('screen');
    wakeLockSentinel = sentinel;
    console.log('[SongBuddy] Screen Wake Lock active');
    sentinel.addEventListener('release', () => {
      if (wakeLockSentinel === sentinel) wakeLockSentinel = null;
    });
  } catch (err) {
    console.warn('[SongBuddy] Wake lock error:', err);
  }
}

function releaseScreenWakeLock() {
  if (wakeLockSentinel && !shouldHoldWakeLock()) {
    try { wakeLockSentinel.release(); } catch (e) { console.debug('WakeLock release error:', e); }
    wakeLockSentinel = null;
  }
}

function toggleScreenOffMode() {
  state.screenOffPlayback = !state.screenOffPlayback;
  localStorage.setItem('songbuddy_screenoff', state.screenOffPlayback ? 'true' : 'false');
  updateScreenOffUI();
  if (state.screenOffPlayback) {
    if (state.isPlaying) enableBackgroundAudioSession();
    showToastNotification('Screen-Off Playback: ON (Audio continues when display is locked)');
  } else {
    stopBackgroundAudioSession();
    if (document.visibilityState === 'hidden' && state.isPlaying) {
      pausePlayback('screen_off_off');
    }
    showToastNotification('Screen-Off Playback: OFF (Music pauses on lock)');
  }
}

function updateScreenOffUI() {
  const btn = $('btn-screenoff-mode');
  const label = $('label-screenoff-status');
  if (btn) {
    btn.classList.toggle('active-mode', state.screenOffPlayback);
    btn.title = `Screen-Off Playback: ${state.screenOffPlayback ? 'ON (Plays while display is off)' : 'OFF'}`;
  }
  if (label) {
    label.textContent = `Screen-Off Audio: ${state.screenOffPlayback ? 'ON' : 'OFF'}`;
  }
  syncSettingsHubDynamic();
}

function setupMediaSession() {
  if ('mediaSession' in navigator) {
    navigator.mediaSession.setActionHandler('play', () => {
      resumePlayback('media_session').catch((err) => console.debug('MediaSession play warning:', err));
    });
    navigator.mediaSession.setActionHandler('pause', () => pausePlayback('media_session'));
    navigator.mediaSession.setActionHandler('previoustrack', () => playPrevTrack());
    navigator.mediaSession.setActionHandler('nexttrack', () => playNextTrack(true));
    try {
      navigator.mediaSession.setActionHandler('seekto', (details) => {
        if (details.seekTime !== undefined) {
          seekPlayerTo(details.seekTime);
        }
      });
      navigator.mediaSession.setActionHandler('seekbackward', (details) => {
        const skip = details.seekOffset || 10;
        const cur = isYTActive && ytPlayer && typeof ytPlayer.getCurrentTime === 'function' ? ytPlayer.getCurrentTime() : (audio?.currentTime || 0);
        seekPlayerTo(Math.max(0, cur - skip));
      });
      navigator.mediaSession.setActionHandler('seekforward', (details) => {
        const skip = details.seekOffset || 10;
        const cur = isYTActive && ytPlayer && typeof ytPlayer.getCurrentTime === 'function' ? ytPlayer.getCurrentTime() : (audio?.currentTime || 0);
        seekPlayerTo(cur + skip);
      });
      navigator.mediaSession.setActionHandler('stop', () => {
        stopCurrentPlayback({ clearTrack: false });
      });
    } catch (e) {
      console.debug('MediaSession action handler setup warning:', e);
    }
  }
}

function updateMediaSession(track) {
  if (!('mediaSession' in navigator) || !track) return;
  const thumb = track.thumbnail || '/assets/artists/travis_scott.jpg';
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title || 'Unknown Title',
      artist: track.artist || 'Unknown Artist',
      album: track.album || 'SongBuddy Studio',
      artwork: [
        { src: thumb, sizes: '96x96', type: 'image/jpeg' },
        { src: thumb, sizes: '128x128', type: 'image/jpeg' },
        { src: thumb, sizes: '192x192', type: 'image/jpeg' },
        { src: thumb, sizes: '256x256', type: 'image/jpeg' },
        { src: thumb, sizes: '512x512', type: 'image/jpeg' }
      ]
    });
    navigator.mediaSession.playbackState = state.isPlaying ? 'playing' : 'paused';
  } catch (e) {
    console.debug('MediaSession metadata update warning:', e);
  }
}

function syncMediaSessionPosition(currentTime, duration) {
  if ('mediaSession' in navigator && 'setPositionState' in navigator.mediaSession) {
    if (duration && !isNaN(duration) && duration > 0) {
      try {
        navigator.mediaSession.setPositionState({
          duration: Math.max(duration, 0.1),
          playbackRate: 1,
          position: Math.min(Math.max(currentTime || 0, 0), duration)
        });
      } catch (e) {
        console.debug('MediaSession position update warning:', e);
      }
    }
  }
}

// ============================================================================
// Event Listeners Setup
// ============================================================================
function setupAudioListeners() {
  if (!audio) return;

  audio.addEventListener('timeupdate', () => {
    if (!isYTActive && audioMatchesTrack(state.currentTrack)) {
      updateProgressUI(audio.currentTime, audio.duration);
    }
  });

  audio.addEventListener('progress', () => {
    if (audio.buffered.length > 0 && audio.duration) {
      const bufferedEnd = audio.buffered.end(audio.buffered.length - 1);
      const pct = (bufferedEnd / audio.duration) * 100;
      if ($('scrubber-buffer-bar')) $('scrubber-buffer-bar').style.width = `${pct}%`;
    }
  });

  audio.addEventListener('ended', () => {
    if (isYTActive) return;
    if (!audioMatchesTrack(state.currentTrack)) return;
    flushListeningStats();
    if (consumeEndOfTrackSleepTimer()) return;
    if (state.isRepeat) {
      resetListeningPlaySession();
      audio.currentTime = 0;
      audio.play();
    } else {
      playNextTrack(false);
    }
  });

  audio.addEventListener('play', () => {
    if (isYTActive || transportSwitching) return;
    // Ignore stale events from a superseded source (track changed / stopped).
    if (!audio.dataset.trackId || !state.currentTrack || audio.dataset.trackId !== String(state.currentTrack.id || '')) return;
    state.isPlaying = true;
    markListeningPlaybackStart();
    updatePlayPauseIcons(true);
    startYTProgressTracker();
  });
  audio.addEventListener('playing', () => {
    if (isYTActive || transportSwitching) return;
    if (!audio.dataset.trackId || !state.currentTrack || audio.dataset.trackId !== String(state.currentTrack.id || '')) return;
    state.isPlaying = true;
    markListeningPlaybackStart();
    resetPlaybackFailures();
    updatePlayPauseIcons(true);
    startYTProgressTracker();
  });
  audio.addEventListener('pause', () => {
    if (isYTActive) return;
    flushListeningStats();
    if (!transportSwitching && audio.paused) {
      state.isPlaying = false;
      updatePlayPauseIcons(false);
      stopYTProgressTracker();
    }
    saveNowPlayingToStorage();
  });
  window.addEventListener('pagehide', () => {
    flushListeningStats();
    if (state.isPlaying) {
      saveNowPlayingToStorage();
      saveRadioQueueToStorage();
    }
  });
  audio.addEventListener('seeked', () => {
    // A completed seek (scrubber, lyric tap, offset change) restarts the stall clock
    // so seeking back to a position at/below the old base time never counts as a stall.
    if (isYTActive || !streamFallbackActive || !state.isPlaying || transportSwitching) return;
    if (!streamStartWatchdog || !state.currentTrack || !audioMatchesTrack(state.currentTrack)) return;
    armStreamWatchdog(state.currentTrack, playTrackSeq);
  });
  audio.addEventListener('error', () => {
    // Loads we started ourselves are handled by playViaAudioStream's catch block;
    // a cleared src or an inactive engine must never trigger fallback logic.
    if (isYTActive || transportSwitching) return;
    // Paused or stopped by the user: a late load error must not auto-skip or
    // restart playback behind their back.
    if (!state.isPlaying || !streamFallbackActive) return;
    const track = state.currentTrack;
    if (!track || !track.id || !audio.dataset.trackId || audio.dataset.trackId !== String(track.id)) return;
    const mediaErr = audio.error || null;
    const mediaMessage = mediaErr && mediaErr.message ? String(mediaErr.message) : '';
    console.warn('[Stream] Audio stream failed mid-playback.', mediaErr && mediaErr.code, activeStreamTransport || 'backend');
    const resumePos = Number.isFinite(audio.currentTime) && audio.currentTime > 0.5 ? audio.currentTime : 0;
    handleStreamFailure(track, resumePos, {
      requestId: playTrackSeq,
      attempt: activeStreamAttempt,
      transport: activeStreamTransport,
      directRetried: activeStreamDirectRetried,
      secondaryStage: activeStreamSecondaryStage,
      mediaErrorCode: mediaErr ? mediaErr.code : null,
      error: mediaMessage || null,
      reason: mediaMessage ? `MEDIA_ELEMENT_ERROR: ${mediaMessage}` : 'MEDIA_ELEMENT_ERROR'
    });
  });
}

function setupEventListeners() {
  // Unified Navigation links & items (All Sidebar Items)
  document.querySelectorAll('.nav-item[data-view]').forEach(item => {
    item.addEventListener('click', () => {
      const view = item.dataset.view;
      handleNavigationClick(view);
    });
  });
  $('brand-logo')?.addEventListener('click', () => switchView('home'));

  // Local Audio File Picker
  $('local-audio-file-input')?.addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;

    const tracks = files.map((file, idx) => {
      const objUrl = URL.createObjectURL(file);
      const name = file.name.replace(/\.[^/.]+$/, "");
      return {
        id: `local-${Date.now()}-${idx}`,
        title: name,
        artist: 'Local Device Audio',
        duration_formatted: 'Local',
        streamUrl: objUrl,
        thumbnail: '',
        isLocal: true
      };
    });

    playTrack(tracks[0]);
    for (let i = 1; i < tracks.length; i++) {
      state.queue.push(tracks[i]);
    }
    saveQueueToStorage();
    updateQueueBadge();
    renderQueueDrawer();
    showToastNotification(`Loaded ${tracks.length} audio track(s)`);
    e.target.value = '';
  });

  // Playlist Management & Drag-and-Drop Auto-Playlist Engine
  renderSidebarPlaylists();
  initDropMusicFeature();
  $('btn-create-playlist')?.addEventListener('click', () => {
    const name = prompt('Enter a name for your new playlist:');
    if (name && name.trim()) {
      createCustomPlaylist(name.trim());
    }
  });

  // See All Artists & Genres buttons
  $('btn-see-artists')?.addEventListener('click', () => {
    switchView('search');
    document.querySelectorAll('.filter-pill').forEach(p => p.classList.toggle('active', p.dataset.filter === 'artists'));
    state.activeSearchFilter = 'artists';
    if ($('search-input')) $('search-input').value = 'Top Trending Global Artists';
    handleSearch('Top Trending Global Artists');
  });

  $('btn-see-genres')?.addEventListener('click', () => {
    switchView('search');
    document.querySelectorAll('.filter-pill').forEach(p => p.classList.toggle('active', p.dataset.filter === 'all'));
    state.activeSearchFilter = 'all';
    if ($('search-input')) $('search-input').value = 'Popular Music Genres 2024';
    handleSearch('Popular Music Genres 2024');
  });

  // Center Tabs
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const tab = btn.dataset.tab;
      if (tab === 'music') switchView('home');
      else if (tab === 'podcast') {
        const input = $('search-input');
        if (input) input.value = 'Popular Music Podcasts & Interviews';
        handleSearch('Popular Music Podcasts & Interviews');
      } else if (tab === 'live') {
        const input = $('search-input');
        if (input) input.value = 'Live Concert Acoustic Sessions';
        handleSearch('Live Concert Acoustic Sessions');
      }
    });
  });

  // Hero Spotlight Buttons
  $('hero-listen-btn')?.addEventListener('click', () => {
    const slide = HERO_SLIDES[state.currentHeroIndex];
    if (slide) {
      playTrack({
        id: slide.id,
        title: slide.title,
        artist: slide.artist,
        thumbnail: slide.thumbnail,
        duration_formatted: slide.duration_formatted
      });
    }
  });

  $('hero-heart-btn')?.addEventListener('click', () => {
    const slide = HERO_SLIDES[state.currentHeroIndex];
    if (slide) {
      toggleLike({
        id: slide.id,
        title: slide.title,
        artist: slide.artist,
        thumbnail: slide.thumbnail,
        duration_formatted: slide.duration_formatted
      });
    }
  });

  $('hero-queue-btn')?.addEventListener('click', () => {
    const slide = HERO_SLIDES[state.currentHeroIndex];
    if (slide) {
      addToQueue({
        id: slide.id,
        title: slide.title,
        artist: slide.artist,
        thumbnail: slide.thumbnail,
        duration_formatted: slide.duration_formatted
      });
    }
  });

  document.querySelectorAll('.h-dot').forEach(dot => {
    dot.addEventListener('click', () => {
      const idx = parseInt(dot.dataset.index, 10);
      updateHeroSlide(idx);
    });
  });

  // Spotify Circular Home Button
  $('btn-top-home')?.addEventListener('click', () => {
    switchView('home');
  });

  // Spotify Browse Button
  $('btn-search-browse')?.addEventListener('click', () => {
    switchView('search');
    const input = $('search-input');
    if (input) {
      input.focus();
      input.select();
    }
  });

  // Spotify Explore Premium Pill Button
  $('btn-explore-premium')?.addEventListener('click', () => {
    showToastNotification('SongBuddy Hi-Fi VIP: Unlimited skips, 320kbps Lossless, Zero Ads');
  });

  // Spotify Feed Filter Pills (All, Music, Podcasts)
  document.querySelectorAll('.spotify-feed-pill').forEach(pill => {
    pill.addEventListener('click', () => {
      document.querySelectorAll('.spotify-feed-pill').forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      const filter = pill.dataset.feedFilter;
      if (filter === 'podcasts') {
        showToastNotification('Filtering Podcasts');
        const input = $('search-input');
        if (input) input.value = 'Popular Podcasts 2024';
        handleSearch('Popular Podcasts 2024', true);
      } else if (filter === 'music') {
        showToastNotification('Music feed selected');
        switchView('home');
      } else {
        switchView('home');
      }
    });
  });

  // Helper for 1-Click Instant Playback on Quick Cards & Album Cards
  async function quickPlaySpotifyCard(query, title) {
    showToastNotification(`Playing ${title}...`);
    try {
      const res = await fetch(apiUrl(`/api/search?q=${encodeURIComponent(query)}&limit=5`));
      if (!res.ok) throw new Error('Search failed');
      const tracks = await res.json();
      if (Array.isArray(tracks) && tracks.length > 0) {
        playTrack(tracks[0], { startRadio: true });
      } else {
        const input = $('search-input');
        if (input) input.value = query;
        handleSearch(query, true);
      }
    } catch (e) {
      console.warn('[QuickPlay Error]:', e);
      const input = $('search-input');
      if (input) input.value = query;
      handleSearch(query, true);
    }
  }

  // Delegated click handler for Home Feed Quick Cards & Album Cards (static + personalized)
  $('view-home')?.addEventListener('click', (e) => {
    const card = e.target.closest('.spotify-quick-card, .spotify-album-card');
    if (!card) return;
    const recId = card.dataset.recId;
    if (recId && recommendedTracksById.has(recId)) {
      const recTrack = recommendedTracksById.get(recId);
      trackRecsEvent('click', recTrack, card.dataset.recFacet || 'home');
      playTrack(recTrack, { startRadio: true });
      return;
    }
    const query = card.dataset.query
      || card.querySelector('.quick-card-title')?.textContent
      || card.querySelector('.spotify-album-desc')?.textContent;
    const title = card.dataset.title
      || card.querySelector('.quick-card-title')?.textContent
      || card.querySelector('.spotify-album-desc')?.textContent
      || 'Mix';
    if (query) quickPlaySpotifyCard(query, title);
  });

  // Getting Started Card Tip Carousel & Video Actions
  const GETTING_STARTED_TIPS = [
    {
      title: '1. Lossless Studio Audio',
      desc: 'Experience pure 320kbps audio clarity with dynamic range compression and auto-gain.',
      cta: 'Explore Audio'
    },
    {
      title: '2. Screen-Off Playback',
      desc: 'Lock your phone or turn display off while your favorite music continues playing smoothly.',
      cta: 'Learn Screen-Off'
    },
    {
      title: '3. Watch a video',
      desc: 'Play videos from your favorite artists and creators.',
      cta: 'Browse videos'
    },
    {
      title: '4. TV Mode Ambilight',
      desc: 'Press "F" key or tap TV Mode button for synced fullscreen ambient atmospheric visuals.',
      cta: 'Enter TV Mode'
    }
  ];
  let currentTipIndex = 2; // Default to tip 3 ("3. Watch a video")

  function updateGettingStartedTip(idx) {
    currentTipIndex = (idx + GETTING_STARTED_TIPS.length) % GETTING_STARTED_TIPS.length;
    const tip = GETTING_STARTED_TIPS[currentTipIndex];
    if ($('getting-started-title')) $('getting-started-title').textContent = tip.title;
    if ($('getting-started-desc')) $('getting-started-desc').textContent = tip.desc;
    if ($('btn-browse-videos')) $('btn-browse-videos').textContent = tip.cta;
  }

  $('btn-getting-started-prev')?.addEventListener('click', (e) => {
    e.stopPropagation();
    updateGettingStartedTip(currentTipIndex - 1);
  });
  $('btn-getting-started-next')?.addEventListener('click', (e) => {
    e.stopPropagation();
    updateGettingStartedTip(currentTipIndex + 1);
  });

  $('btn-browse-videos')?.addEventListener('click', () => {
    if (currentTipIndex === 2 || currentTipIndex === 3) {
      toggleCinemaAmbilight();
    } else {
      showToastNotification(GETTING_STARTED_TIPS[currentTipIndex].desc);
    }
  });

  $('getting-started-disc')?.addEventListener('click', () => {
    toggleCinemaAmbilight();
  });

  $('btn-show-tips')?.addEventListener('click', () => {
    updateGettingStartedTip(currentTipIndex + 1);
  });

  $('btn-show-all-made-for')?.addEventListener('click', () => {
    const input = $('search-input');
    if (input) input.value = 'Daily Mix India trending hits';
    handleSearch('Daily Mix India trending hits', true);
  });

  $('btn-show-all-recents')?.addEventListener('click', () => {
    switchView('library', 'recent');
  });

  // Genre Cards: delegated on the grid so cards rendered after boot still work.
  $('genres-grid')?.addEventListener('click', (event) => {
    const card = event.target.closest('.genre-card');
    if (!card) return;
    const query = card.dataset.query;
    if (!query) return;
    const input = $('search-input');
    if (input) input.value = query;
    if (isMobileTabLayout()) {
      // Phones use the dedicated search drawer; skip auto-focus so the soft
      // keyboard stays closed and the freshly loaded genre results are visible.
      openMobileSearch(query, { focusInput: false });
      return;
    }
    handleSearch(query);
  });

  // Search Input & Mobile Keyboard Actions
  const searchInput = $('search-input');
  const searchClearBtn = $('search-clear-btn');
  const searchSubmitBtn = $('search-submit-btn');

  // On phones the top-nav search box is a read-only entry point into the
  // dedicated search drawer. Opening it carries over any existing query.
  const openSearchDrawerFromTop = () => {
    if (!searchInput) return;
    const existing = searchInput.value.trim();
    if (document.activeElement === searchInput) searchInput.blur();
    openMobileSearch(existing);
  };

  searchInput?.addEventListener('input', (e) => {
    if (isMobileTabLayout()) return;
    const val = e.target.value;
    searchClearBtn?.classList.toggle('hidden', !val.trim());
    handleSearch(val, false);
  });

  // Mobile virtual keyboard 'Enter' / 'Search' action. Some Android IMEs send
  // keyCode 229 / `search` instead of a clean Enter keydown.
  const runTopSearchNow = () => {
    const val = searchInput.value.trim();
    if (!val) return;
    if (isMobileTabLayout()) {
      openSearchDrawerFromTop();
      return;
    }
    clearTimeout(state.searchDebounceTimer);
    handleSearch(val, true);
    searchInput.blur(); // Dismiss mobile on-screen keyboard so results are visible immediately!
  };
  searchInput?.addEventListener('search', runTopSearchNow);
  searchInput?.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' || e.keyCode === 13) {
      e.preventDefault();
      runTopSearchNow();
    }
  });
  searchInput?.addEventListener('focus', () => {
    if (isMobileTabLayout()) {
      searchInput.blur();
      if (mobileSearchFocusGuard) return;
      openSearchDrawerFromTop();
      return;
    }
    document.body.classList.add('search-input-focused');
  });
  searchInput?.addEventListener('click', (e) => {
    if (!isMobileTabLayout()) return;
    e.preventDefault();
    searchInput.blur();
    if (mobileSearchFocusGuard) return;
    openSearchDrawerFromTop();
  });
  $('search-box-wrapper')?.addEventListener('click', (e) => {
    if (!isMobileTabLayout()) return;
    // Clicks on the input or submit button are handled by their own listeners.
    if (e.target.closest('#search-input, #search-submit-btn, #search-clear-btn')) return;
    e.preventDefault();
    if (mobileSearchFocusGuard) return;
    openSearchDrawerFromTop();
  });
  searchInput?.addEventListener('blur', () => {
    document.body.classList.remove('search-input-focused');
  });

  // Search Icon / Button Click
  searchSubmitBtn?.addEventListener('click', () => {
    if (isMobileTabLayout()) {
      openSearchDrawerFromTop();
      return;
    }
    const val = searchInput?.value.trim();
    if (val) {
      clearTimeout(state.searchDebounceTimer);
      handleSearch(val, true);
      searchInput?.blur();
    } else {
      searchInput?.focus();
    }
  });

  searchClearBtn?.addEventListener('click', () => {
    if (isMobileTabLayout()) return;
    if (searchInput) {
      searchInput.value = '';
      searchInput.focus();
    }
    searchClearBtn.classList.add('hidden');
    switchView('home');
  });

  // Search Category Filter Pills (All Tracks, Artists, Albums)
  document.querySelectorAll('.filter-pill').forEach(pill => {
    pill.addEventListener('click', () => {
      document.querySelectorAll('.filter-pill').forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      state.activeSearchFilter = pill.dataset.filter || 'all';
      if (state.lastSearchResults && state.lastSearchResults.length > 0) {
        renderSearchResults(state.lastSearchResults);
      }
    });
  });

  // Global Keyboard Shortcuts
  window.addEventListener('keydown', (e) => {
    const isEditing = e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable;

    // 1. Ctrl + K -> Focus Search
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      searchInput?.focus();
      searchInput?.select();
      return;
    }

    // 2. Ctrl + N -> Next Track
    if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'n' || e.code === 'KeyN')) {
      e.preventDefault();
      showToastNotification('Next Track ⏭ (Ctrl + N)');
      playNextTrack(true);
      return;
    }

    // 3. Ctrl + B -> Back / Previous Track
    if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'b' || e.code === 'KeyB')) {
      e.preventDefault();
      showToastNotification('Previous Track ⏮ (Ctrl + B)');
      playPrevTrack();
      return;
    }

    // 4. Single-key shortcuts (when not focused on a text input)
    if (!isEditing) {
      // 'P' or 'Space' -> Play / Pause
      if (e.key.toLowerCase() === 'p' || e.code === 'Space') {
        e.preventDefault();
        togglePlayPause();
        return;
      }

      // 'F' -> Full Screen YouTube Video Stream
      if (e.key.toLowerCase() === 'f' || e.code === 'KeyF') {
        e.preventDefault();
        toggleYTVideoFullscreen();
        return;
      }

      // 'C' -> TV Mode / Cinema Ambilight Mode
      if (e.key.toLowerCase() === 'c' || e.code === 'KeyC') {
        e.preventDefault();
        toggleCinemaAmbilight();
        return;
      }
    }

    // 5. Escape -> Close any open modals & exit fullscreen
    if (e.key === 'Escape') {
      if ($('yt-player-wrapper')?.classList.contains('fullscreen-video')) {
        toggleYTVideoFullscreen(false);
      }
      closeServerSettingsModal();
      closeQueueDrawer();
      closeLyrics();
      closeCinemaAmbilight();
      closeAuthModal();
      closeMobileSearch();
      closeDropMusicModal();
      const userMenu = $('user-dropdown-menu');
      if (userMenu && !userMenu.classList.contains('hidden')) {
        const wasInsideMenu = userMenu.contains(document.activeElement);
        closeUserDropdown();
        if (wasInsideMenu) {
          $('user-profile-pill')?.focus({ preventScroll: true });
        }
      }
    }
  });

  // Player Controls
  $('btn-ctrl-play')?.addEventListener('click', togglePlayPause);
  $('btn-ctrl-next')?.addEventListener('click', () => playNextTrack(true));
  $('btn-ctrl-prev')?.addEventListener('click', playPrevTrack);

  $('btn-ctrl-shuffle')?.addEventListener('click', () => {
    state.isShuffle = !state.isShuffle;
    $('btn-ctrl-shuffle')?.classList.toggle('active', state.isShuffle);
    $('cinema-btn-shuffle')?.classList.toggle('active', state.isShuffle);
  });

  $('btn-ctrl-repeat')?.addEventListener('click', () => {
    state.isRepeat = !state.isRepeat;
    $('btn-ctrl-repeat')?.classList.toggle('active', state.isRepeat);
  });

  // TV Mode / Cinema Ambilight Mode Listeners (TV screen ambient roaming light experience)
  $('btn-cinema-mode')?.addEventListener('click', toggleCinemaAmbilight);
  $('btn-cinema-top')?.addEventListener('click', toggleCinemaAmbilight);
  $('cinema-tv-pill')?.addEventListener('click', closeCinemaAmbilight);
  $('dock-action-cinema')?.addEventListener('click', () => {
    toggleDockUserPopover(true);
    toggleCinemaAmbilight();
  });
  $('btn-close-cinema')?.addEventListener('click', closeCinemaAmbilight);
  $('cinema-btn-play')?.addEventListener('click', togglePlayPause);
  $('cinema-cover-art')?.addEventListener('click', togglePlayPause);
  $('cinema-btn-next')?.addEventListener('click', () => playNextTrack(true));
  $('cinema-btn-prev')?.addEventListener('click', playPrevTrack);
  $('cinema-btn-shuffle')?.addEventListener('click', () => {
    state.isShuffle = !state.isShuffle;
    $('btn-ctrl-shuffle')?.classList.toggle('active', state.isShuffle);
    $('cinema-btn-shuffle')?.classList.toggle('active', state.isShuffle);
  });
  $('cinema-btn-lyrics')?.addEventListener('click', () => {
    closeCinemaAmbilight();
    openLyrics();
  });

  // Cinema Scrubber Seeking
  $('cinema-scrubber-bar')?.addEventListener('click', (e) => {
    const bar = $('cinema-scrubber-bar');
    if (!bar) return;
    const rect = bar.getBoundingClientRect();
    const pos = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    if (isYTActive && ytPlayer && typeof ytPlayer.getDuration === 'function') {
      const dur = ytPlayer.getDuration();
      if (dur > 0) {
        ytPlayer.seekTo(pos * dur, true);
        return;
      }
    }
    if (audio && audio.duration) {
      audio.currentTime = pos * audio.duration;
    }
  });

  // Scrubber seeking & tooltip
  const scrubber = $('scrubber-track-container');
  const tooltip = $('scrubber-tooltip');

  scrubber?.addEventListener('click', (e) => {
    const rect = scrubber.getBoundingClientRect();
    const pos = (e.clientX - rect.left) / rect.width;
    if (isYTActive && ytPlayer && typeof ytPlayer.getDuration === 'function') {
      const dur = ytPlayer.getDuration();
      if (dur > 0) {
        ytPlayer.seekTo(pos * dur, true);
        return;
      }
    }
    if (audio && audio.duration) {
      audio.currentTime = pos * audio.duration;
    }
  });

  scrubber?.addEventListener('mousemove', (e) => {
    const dur = (isYTActive && ytPlayer && typeof ytPlayer.getDuration === 'function')
      ? ytPlayer.getDuration()
      : (audio ? audio.duration : 0);
    if (!dur) return;
    const rect = scrubber.getBoundingClientRect();
    const pos = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const hoverTime = pos * dur;

    if (tooltip) {
      tooltip.textContent = formatTime(hoverTime);
      tooltip.style.left = `${pos * 100}%`;
      tooltip.classList.remove('hidden');
    }
  });

  scrubber?.addEventListener('mouseleave', () => {
    tooltip?.classList.add('hidden');
  });

  // YouTube Stream Widget Minimizer / Toggle, PiP Preview & Fullscreen Mode
  function syncVideoPipButtonState() {
    const wrapper = $('yt-player-wrapper');
    const pipBtn = $('btn-toggle-video-pip');
    if (wrapper && pipBtn) {
      pipBtn.classList.toggle('active-mode', !wrapper.classList.contains('minimized'));
    }
  }
  $('btn-toggle-video-pip')?.addEventListener('click', () => {
    const wrapper = $('yt-player-wrapper');
    if (!wrapper) return;
    wrapper.classList.toggle('minimized');
    syncVideoPipButtonState();
  });
  $('yt-stream-toggle-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    $('yt-player-wrapper')?.classList.toggle('minimized');
    syncVideoPipButtonState();
  });
  $('yt-stream-fullscreen-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleYTVideoFullscreen();
  });
  $('btn-yt-fullscreen')?.addEventListener('click', () => toggleYTVideoFullscreen());
  $('yt-stream-header')?.addEventListener('click', (e) => {
    // If clicking on header buttons, ignore
    if (e.target.closest('button')) return;
    if ($('yt-player-wrapper')?.classList.contains('fullscreen-video')) return;
    $('yt-player-wrapper')?.classList.toggle('minimized');
    syncVideoPipButtonState();
  });
  $('yt-stream-header')?.addEventListener('dblclick', () => {
    toggleYTVideoFullscreen();
  });

  // Apple Music Full-Screen Video HUD Listeners
  $('yt-hud-exit-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleYTVideoFullscreen(false);
  });
  $('yt-hud-play-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    togglePlayPause();
  });
  $('yt-hud-next-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    playNextTrack(true);
  });
  $('yt-hud-prev-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    playPrevTrack();
  });

  window.addEventListener('mousemove', () => {
    if ($('yt-player-wrapper')?.classList.contains('fullscreen-video')) {
      startHudInactivityTimer();
    }
  });

  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && $('yt-player-wrapper')?.classList.contains('fullscreen-video')) {
      toggleYTVideoFullscreen(false);
    }
  });

  // Volume
  const volSlider = $('volume-slider');
  volSlider?.addEventListener('input', (e) => {
    const val = parseFloat(e.target.value);
    if (audio) audio.volume = val;
    if (ytPlayer && typeof ytPlayer.setVolume === 'function') {
      ytPlayer.setVolume(val * 100);
    }
    state.volume = val;
    localStorage.setItem('songbuddy_volume', val);
    const onIcon = $('vol-icon-on');
    const offIcon = $('vol-icon-off');
    if (val === 0) {
      onIcon?.classList.add('hidden');
      offIcon?.classList.remove('hidden');
    } else {
      onIcon?.classList.remove('hidden');
      offIcon?.classList.add('hidden');
    }
  });

  $('btn-mute-toggle')?.addEventListener('click', () => {
    state.isMuted = !state.isMuted;
    const onIcon = $('vol-icon-on');
    const offIcon = $('vol-icon-off');
    if (state.isMuted) {
      if (audio) audio.volume = 0;
      if (ytPlayer && typeof ytPlayer.mute === 'function') ytPlayer.mute();
      if (volSlider) volSlider.value = 0;
      onIcon?.classList.add('hidden');
      offIcon?.classList.remove('hidden');
    } else {
      if (audio) audio.volume = state.volume;
      if (ytPlayer && typeof ytPlayer.unMute === 'function') {
        ytPlayer.unMute();
        ytPlayer.setVolume(state.volume * 100);
      }
      if (volSlider) volSlider.value = state.volume;
      onIcon?.classList.remove('hidden');
      offIcon?.classList.add('hidden');
    }
  });

  // 3D Cover Flow perspective toggle
  $('btn-toggle-flow')?.addEventListener('click', () => {
    $('artwork-card-wrapper')?.classList.toggle('flow-active');
  });

  // Synchronized Lyrics Overlay
  const overlay = $('lyrics-overlay');
  function openLyrics() {
    if (!overlay) return;
    // Phones: lyrics live as the third page of the swipeable player surface.
    if (isMobileTabLayout() && typeof setMobilePlayerPage === 'function') {
      showMobileNowPlayingTab();
      setLyricsTab('read');
      setMobilePlayerPage('lyrics');
      return;
    }
    openAccessibleModal(overlay, $('btn-close-lyrics-overlay'));
    state.lyrics.isOpen = true;
    const track = state.currentTrack;
    if (track) {
      const art = $('lyrics-preview-art');
      if (art) {
        art.alt = `${track.title || 'Track'} cover`;
        setSafeCoverArt(art, track);
      }
      // Restored or otherwise un-hydrated tracks load their lyrics on demand
      // the first time the lyrics view is opened.
      if (!state.lyrics.trackKey && !state.lyrics.synced.length && !state.lyrics.plain) {
        fetchLyrics(track);
      }
    }
    setLyricsTab('read');
    refreshLyricsHighlight();
    updateLyricsInPlayerLine();
    if (lyricsUiSettings && lyricsUiSettings.keep_screen_on) requestScreenWakeLock();
    updateDockActive('dock-btn-music');
  }
  function closeLyrics() {
    if (!overlay) return;
    // Embedded in the mobile pager: "close" returns to Now playing.
    if (overlay.classList.contains('sb-mp-embedded')) {
      setMobilePlayerPage('now');
      return;
    }
    closeAccessibleModal(overlay);
    state.lyrics.isOpen = false;
    releaseScreenWakeLock();
    if (state.activeView === 'home') {
      updateDockActive('dock-btn-home');
    } else {
      updateDockActive('dock-btn-music');
    }
  }

  // Radio Regenerate Queue Button
  $('btn-refill-radio')?.addEventListener('click', () => {
    // A forced regenerate intentionally supersedes any in-flight queue fetch;
    // loadRadioQueue's sequence guard discards the older response.
    const seedId = state.currentTrack?.id
      || (Array.isArray(state.featuredTracks) && state.featuredTracks[0]?.id)
      || HERO_SLIDES[1].id;
    showToastNotification('Regenerating Automix Queue...');
    loadRadioQueue(seedId, { append: false, force: true });
  });

  // Neumorphic Chips & Actions
  $('chip-lyrics')?.addEventListener('click', openLyrics);
  $('chip-equalizer')?.addEventListener('click', () => togglePlayPause());

  // Queue Overlay Drawer & Nav Listeners
  $('btn-neu-queue')?.addEventListener('click', () => openQueueDrawer());
  $('btn-neu-queue-row')?.addEventListener('click', () => openQueueDrawer());
  $('btn-neu-comments')?.addEventListener('click', () => {
    showToastNotification('Social Jukebox is offline in Local/Guest mode');
  });
  $('btn-neu-more')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openPlayerOptionsSheet(e.currentTarget);
  });
  $('nav-queue')?.addEventListener('click', () => openQueueDrawer());
  $('btn-close-queue')?.addEventListener('click', () => closeQueueDrawer());
  $('queue-drawer-backdrop')?.addEventListener('click', () => closeQueueDrawer());
  $('btn-clear-queue')?.addEventListener('click', () => clearQueue());
  $('btn-clear-auto-queue')?.addEventListener('click', () => clearRadioQueue());
  $('btn-queue-stop-now-playing')?.addEventListener('click', () => {
    stopCurrentPlayback({ clearTrack: true });
    renderQueueDrawer();
    showToastNotification('Stopped playback and cleared current song');
  });

  // Autoplay Switch in Queue Drawer
  const autoplaySwitch = $('queue-autoplay-switch');
  if (autoplaySwitch) {
    autoplaySwitch.checked = (state.autoplay !== false);
    autoplaySwitch.addEventListener('change', (e) => {
      state.autoplay = e.target.checked;
      localStorage.setItem('songbuddy_autoplay', state.autoplay ? 'true' : 'false');
      showToastNotification(`Autoplay ${state.autoplay ? 'Enabled' : 'Disabled'}`);
      renderQueueDrawer();
    });
  }

  // Neumorphic Share Button
  $('btn-neu-share')?.addEventListener('click', async () => {
    if (!state.currentTrack) {
      showToastNotification('Select a track to share');
      return;
    }
    const shareData = {
      title: `SongBuddy — ${state.currentTrack.title}`,
      text: `Listening to ${state.currentTrack.title} by ${state.currentTrack.artist} on SongBuddy Studio`,
      url: window.location.href
    };
    if (navigator.share) {
      try {
        await navigator.share(shareData);
      } catch (err) {
        // User cancelled share
      }
    } else if (navigator.clipboard) {
      try {
        await navigator.clipboard.writeText(`${shareData.text} • ${shareData.url}`);
        showToastNotification('Track link copied to clipboard');
      } catch (e) {
        showToastNotification(`Shared: ${state.currentTrack.title}`);
      }
    } else {
      showToastNotification(`Shared: ${state.currentTrack.title}`);
    }
  });

  // Neumorphic Heart Button
  $('btn-neu-heart')?.addEventListener('click', () => {
    if (state.currentTrack) {
      toggleLike(state.currentTrack);
    }
  });

  // Floating Bottom Dock
  // 1. Music / Now Playing Studio Button
  $('dock-btn-music')?.addEventListener('click', () => {
    toggleDockUserPopover(true);
    closeMobileSearch();
    closeQueueDrawer();
    if (isMobileTabLayout()) {
      showMobileNowPlayingTab();
      return;
    }
    updateDockActive('dock-btn-music');
    if (state.lyrics.isOpen) {
      closeLyrics();
    } else {
      if (!state.currentTrack) {
        playTrack(HERO_SLIDES[0]);
      }
      openLyrics();
    }
  });

  // 2. Home / Explore Feed Button
  $('dock-btn-home')?.addEventListener('click', () => {
    toggleDockUserPopover(true);
    if (state.lyrics.isOpen) {
      closeLyrics();
    }
    closeMobileSearch();
    closeQueueDrawer();
    if (isMobileTabLayout()) {
      showMobileExploreTab('dock-btn-home');
      switchView('home');
      $('main-feed')?.scrollTo({ top: 0, behavior: getScrollBehavior() });
      return;
    }
    switchView('home');
    updateDockActive('dock-btn-home');
    const feed = $('main-feed');
    if (feed) feed.scrollTo({ top: 0, behavior: getScrollBehavior() });
    window.scrollTo({ top: 0, behavior: getScrollBehavior() });
  });

  // Tablet & Mobile Quick Nav Ribbon inside Feed
  document.querySelectorAll('.mq-pill[data-mq-view]').forEach(pill => {
    pill.addEventListener('click', () => {
      const targetView = pill.dataset.mqView;
      if (targetView) {
        handleNavigationClick(targetView);
      }
    });
  });
  $('btn-mq-drop')?.addEventListener('click', () => {
    $('btn-sidebar-drop-music')?.click();
  });
  $('btn-mq-podcasts')?.addEventListener('click', () => {
    document.querySelectorAll('.mq-pill[data-mq-view]').forEach(p => p.classList.remove('active'));
    document.querySelectorAll('.spotify-feed-pill').forEach(p => p.classList.remove('active'));
    document.querySelector('.spotify-feed-pill[data-feed-filter="podcasts"]')?.classList.add('active');
    const input = $('search-input');
    if (input) input.value = 'Popular Podcasts 2024';
    handleSearch('Popular Podcasts 2024', true);
  });

  // Mobile Header Search Button
  $('btn-neu-search-mobile')?.addEventListener('click', () => {
    toggleDockUserPopover(true);
    openMobileSearch();
  });

  // Mobile Search Drawer Event Listeners
  $('btn-close-mobile-search')?.addEventListener('click', closeMobileSearch);
  $('mobile-search-backdrop')?.addEventListener('click', closeMobileSearch);
  $('mobile-search-recents-clear')?.addEventListener('click', () => {
    saveRecentSearches([]);
    renderRecentSearches();
    syncRecentsVisibility();
  });
  $('mobile-search-clear')?.addEventListener('click', () => {
    clearTimeout(mobileSearchDebounce);
    const input = $('mobile-search-input');
    if (input) {
      input.value = '';
      input.focus();
    }
    updateMobileSearchClearButton(false);
    syncRecentsVisibility();
    document.querySelectorAll('.mobile-tag').forEach(t => t.classList.toggle('active', t.dataset.query === 'Trending'));
    searchMobileMusic('');
  });

  const mobileSearchInput = $('mobile-search-input');
  let lastMobileSearchFire = { q: '', at: 0 };
  const runMobileSearchNow = (value) => {
    const clean = String(value || '').trim();
    const now = Date.now();
    // Enter on <input type="search"> can fire both keydown and `search`; run once.
    if (clean && clean === lastMobileSearchFire.q && now - lastMobileSearchFire.at < 1200) return;
    lastMobileSearchFire = { q: clean, at: now };
    clearTimeout(mobileSearchDebounce);
    if (clean && !extractMusicUrl(clean)) rememberRecentSearch(clean);
    searchMobileMusic(value);
  };

  // Paste button: reads the clipboard, fills the pill input and runs the search
  // (an extracted link goes through the link resolver, anything else is text).
  // The Android shell exposes window.songBuddyClipboard because WebView denies
  // navigator.clipboard.readText(); browsers use the async Clipboard API.
  const readClipboardText = async () => {
    const nativeBridge = window.songBuddyClipboard;
    if (nativeBridge && typeof nativeBridge.readText === 'function') {
      return String(nativeBridge.readText() || '');
    }
    const clipboard = navigator.clipboard;
    if (!clipboard || typeof clipboard.readText !== 'function') {
      const err = new Error('clipboard unavailable');
      err.unavailable = true;
      throw err;
    }
    return clipboard.readText();
  };
  $('mobile-search-paste-btn')?.addEventListener('click', async () => {
    const btn = $('mobile-search-paste-btn');
    if (!mobileSearchInput) return;
    btn?.classList.add('is-busy');
    let clip = '';
    let readState = 'ok';
    try {
      clip = await readClipboardText();
    } catch (e) {
      readState = (e && e.unavailable) ? 'unavailable' : 'denied';
    } finally {
      btn?.classList.remove('is-busy');
    }
    if (readState === 'unavailable') {
      showToastNotification('Paste is unavailable here — long-press the search box to paste.');
      mobileSearchInput.focus();
      return;
    }
    if (readState === 'denied') {
      showToastNotification('Clipboard is blocked here — long-press the search box to paste.');
      mobileSearchInput.focus();
      return;
    }
    const text = String(clip || '').trim();
    if (!text) {
      showToastNotification('Nothing to paste — copy a link or song name first.');
      mobileSearchInput.focus();
      return;
    }
    const pasted = text.length > 600 ? text.slice(0, 600) : text;
    mobileSearchInput.value = pasted;
    updateMobileSearchClearButton(true);
    syncRecentsVisibility();
    document.querySelectorAll('.mobile-tag').forEach(t => t.classList.remove('active'));
    clearTimeout(mobileSearchDebounce);
    lastMobileSearchFire = { q: '', at: 0 };
    searchMobileMusic(pasted);
    mobileSearchInput.blur();
  });

  mobileSearchInput?.addEventListener('input', (e) => {
    const q = e.target.value;
    updateMobileSearchClearButton(!!q.trim());
    syncRecentsVisibility();
    document.querySelectorAll('.mobile-tag').forEach(t => t.classList.remove('active'));
    previewMobileSearch(q);
    clearTimeout(mobileSearchDebounce);
    mobileSearchDebounce = setTimeout(() => {
      searchMobileMusic(q);
    }, 260);
  });

  // Android keyboards often report Enter as keyCode 229 / isComposing and signal
  // the final submit through the `search` event instead of a clean keydown.
  mobileSearchInput?.addEventListener('search', (e) => {
    runMobileSearchNow(e.target.value);
  });
  mobileSearchInput?.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' || e.keyCode === 13) {
      e.preventDefault();
      runMobileSearchNow(e.target.value);
      e.target.blur();
    }
  });
  mobileSearchInput?.addEventListener('compositionend', (e) => {
    updateMobileSearchClearButton(!!String(e.target.value || '').trim());
    syncRecentsVisibility();
  });
  mobileSearchInput?.addEventListener('focus', () => {
    document.body.classList.add('search-input-focused');
  });
  mobileSearchInput?.addEventListener('blur', () => {
    document.body.classList.remove('search-input-focused');
  });

  document.querySelectorAll('.mobile-tag').forEach(tag => {
    tag.addEventListener('click', () => {
      clearTimeout(mobileSearchDebounce);
      document.querySelectorAll('.mobile-tag').forEach(t => t.classList.remove('active'));
      tag.classList.add('active');
      const q = tag.dataset.query || tag.textContent.replace(/[^\w\s-]/g, '').trim();
      const input = $('mobile-search-input');
      const value = (q === 'Trending') ? '' : q;
      if (input) input.value = value;
      if (value) rememberRecentSearch(value);
      syncRecentsVisibility();
      searchMobileMusic(value);
      input?.blur();
    });
  });

  // 3. User / Account Settings Button
  $('dock-btn-user')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleDockUserPopover();
  });

  // Actions inside Dock User Popover
  $('dock-action-favs')?.addEventListener('click', () => {
    toggleDockUserPopover(true);
    if (isMobileTabLayout()) {
      showMobileExploreTab('dock-btn-home');
      switchView('library', 'favourites');
      return;
    }
    switchView('library');
    updateDockActive('dock-btn-music');
  });

  $('dock-action-account')?.addEventListener('click', () => {
    toggleDockUserPopover(true);
    openAuthModal($('dock-btn-user'));
  });

  // Screen-Off Audio Playback Mode Toggles
  $('btn-screenoff-mode')?.addEventListener('click', () => {
    toggleScreenOffMode();
  });

  $('dock-action-screenoff')?.addEventListener('click', () => {
    toggleDockUserPopover(true);
    toggleScreenOffMode();
  });

  // Display-Off & Tab Visibility Monitor: Keeps audio running when display turns off
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (state.isPlaying && state.screenOffPlayback) {
        enableBackgroundAudioSession();
        if (isYTActive && ytPlayer && typeof ytPlayer.playVideo === 'function') {
          setTimeout(() => {
            const explicitPause = lastPauseReason && (Date.now() - lastExplicitPauseAt < 2500);
            if (state.isPlaying && state.screenOffPlayback && !explicitPause) {
              try { ytPlayer.playVideo(); } catch (e) { console.debug('Playback trigger error:', e); }
            }
          }, 80);
        }
        if ('mediaSession' in navigator) {
          navigator.mediaSession.playbackState = 'playing';
        }
      } else if (state.isPlaying && !state.screenOffPlayback) {
        pausePlayback('screen_off_off');
      }
    } else {
      if (state.isPlaying) {
        updatePlayPauseIcons(true);
        if (isYTActive) startYTProgressTracker();
        if (state.keepScreenAwake || state.cinemaMode) {
          requestScreenWakeLock();
        }
      }
      // "Keep screen on while viewing lyrics" also applies while paused in the lyrics view.
      if (lyricsUiSettings && lyricsUiSettings.keep_screen_on && state.lyrics.isOpen) {
        requestScreenWakeLock();
      }
      // User may have granted notification permission in system settings while away.
      if (nativePlaybackStarted) refreshNativeNotificationIfGranted();
    }
  });

  // 3. Queue / Automix Drawer Button
  $('dock-btn-queue')?.addEventListener('click', () => {
    toggleDockUserPopover(true);
    openQueueDrawer();
  });

  // Mobile Mini-Player Controls
  $('mobile-mini-play')?.addEventListener('click', (e) => {
    e.stopPropagation();
    togglePlayPause();
  });

  $('mobile-mini-next')?.addEventListener('click', (e) => {
    e.stopPropagation();
    playNextTrack(true);
  });

  $('mobile-mini-info-tap')?.addEventListener('click', () => {
    if (isMobileTabLayout()) {
      showMobileNowPlayingTab();
      return;
    }
    if (state.currentTrack) {
      openQueueDrawer();
    }
  });

  $('mobile-mini-thumb')?.addEventListener('click', () => {
    if (isMobileTabLayout()) {
      showMobileNowPlayingTab();
      return;
    }
    if (state.currentTrack) {
      openLyrics();
    }
  });

  // Close dock popover when clicking anywhere outside
  document.addEventListener('click', (e) => {
    const popover = $('dock-user-popover');
    if (popover && !popover.classList.contains('hidden')) {
      if (!popover.contains(e.target) && !$('dock-btn-user')?.contains(e.target)) {
        toggleDockUserPopover(true);
      }
    }
  });

  $('btn-lyrics-pullup')?.addEventListener('click', openLyrics);
  $('btn-open-lyrics')?.addEventListener('click', openLyrics);
  $('player-mini-lyrics')?.addEventListener('click', openLyrics);
  $('btn-close-lyrics-overlay')?.addEventListener('click', closeLyrics);
  $('lyrics-overlay-backdrop')?.addEventListener('click', closeLyrics);
  $('btn-lyrics-offset-minus')?.addEventListener('click', () => adjustLyricsOffset(-250));
  $('btn-lyrics-offset-plus')?.addEventListener('click', () => adjustLyricsOffset(250));
  $('btn-lyrics-offset-reset')?.addEventListener('click', () => {
    const current = clampLyricsOffset(state.lyrics.offsetMs);
    if (current !== 0) adjustLyricsOffset(-current);
  });

  // Lyrics settings surface (Reading / Sources tabs)
  document.querySelectorAll('#lyrics-overlay .lyrics-tab').forEach((btn) => {
    btn.addEventListener('click', () => setLyricsTab(btn.dataset.lyricsTab));
  });
  $('btn-lyrics-settings-shortcut')?.addEventListener('click', () => setLyricsTab('reading'));
  $('mobile-mini-lyric')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openLyrics();
  });
  $('player-current-lyric')?.addEventListener('click', openLyrics);

  const fontScaleSlider = $('lyrics-font-scale-slider');
  fontScaleSlider?.addEventListener('input', () => {
    const val = Math.max(70, Math.min(200, Math.round(Number(fontScaleSlider.value) || 100)));
    lyricsUiSettings = normalizeLyricsSettings(Object.assign({}, lyricsUiSettings, { font_scale: val }));
    applyLyricsSettings({ font_scale: val });
  });
  fontScaleSlider?.addEventListener('change', () => {
    const val = Math.max(70, Math.min(200, Math.round(Number(fontScaleSlider.value) || 100)));
    saveLyricsSettingsPatch({ font_scale: val }, { silent: true });
  });
  $('btn-lyrics-font-reset')?.addEventListener('click', () => {
    saveLyricsSettingsPatch({ font_scale: 100 }, { silent: true });
  });

  $('toggle-lyrics-keep-screen')?.addEventListener('click', () => {
    saveLyricsSettingsPatch({ keep_screen_on: !lyricsUiSettings.keep_screen_on });
  });
  $('toggle-lyrics-line-in-player')?.addEventListener('click', () => {
    saveLyricsSettingsPatch({ line_in_player: !lyricsUiSettings.line_in_player });
  });
  $('toggle-lyrics-multi-person')?.addEventListener('click', () => {
    saveLyricsSettingsPatch({ multi_person: !lyricsUiSettings.multi_person });
  });
  $('toggle-lyrics-show-translation')?.addEventListener('click', () => {
    saveLyricsSettingsPatch({ show_translation: !lyricsUiSettings.show_translation });
  });
  $('toggle-lyrics-show-transliteration')?.addEventListener('click', () => {
    saveLyricsSettingsPatch({ show_transliteration: !lyricsUiSettings.show_transliteration });
  });
  $('toggle-lyrics-best-timing')?.addEventListener('click', () => {
    const nextMode = lyricsUiSettings.timing_mode === 'provider_order' ? 'best_timing' : 'provider_order';
    saveLyricsSettingsPatch({ timing_mode: nextMode });
  });

  const lyricsTimingSlider = $('lyrics-timing-slider');
  lyricsTimingSlider?.addEventListener('input', () => {
    setLyricsOffsetMs(Number(lyricsTimingSlider.value) || 0, { markOverride: true });
  });
  lyricsTimingSlider?.addEventListener('change', () => {
    const next = Number(lyricsTimingSlider.value) || 0;
    setLyricsOffsetMs(next, { markOverride: true });
    if (state.currentTrack) persistTrackLyricsOffset(next);
  });
  $('btn-lyrics-timing-reset')?.addEventListener('click', () => {
    setLyricsOffsetMs(0, { markOverride: Boolean(state.lyrics.trackKey) });
    if (state.currentTrack) persistTrackLyricsOffset(0);
  });

  const lyricsGlobalSlider = $('lyrics-global-offset-slider');
  lyricsGlobalSlider?.addEventListener('input', () => {
    const val = clampLyricsOffset(lyricsGlobalSlider.value);
    lyricsUiSettings = normalizeLyricsSettings(Object.assign({}, lyricsUiSettings, { global_offset_ms: val }));
    applyLyricsSettings({ global_offset_ms: val });
  });
  lyricsGlobalSlider?.addEventListener('change', () => {
    saveLyricsSettingsPatch({ global_offset_ms: clampLyricsOffset(lyricsGlobalSlider.value) }, { silent: true });
  });
  $('btn-lyrics-global-offset-reset')?.addEventListener('click', () => {
    saveLyricsSettingsPatch({ global_offset_ms: 0 }, { silent: true });
  });

  $('lyrics-providers-list')?.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;
    const moveBtn = target.closest('[data-provider-move]');
    if (moveBtn) {
      moveLyricsProvider(moveBtn.dataset.providerId, moveBtn.dataset.providerMove);
      return;
    }
    const toggleBtn = target.closest('[data-provider-toggle]');
    if (toggleBtn) toggleLyricsProvider(toggleBtn.dataset.providerToggle);
  });

  // Authentication & Login Modal Listeners
  $('btn-close-auth-overlay')?.addEventListener('click', closeAuthModal);
  $('auth-backdrop')?.addEventListener('click', closeAuthModal);
  $('btn-continue-guest')?.addEventListener('click', closeAuthModal);

  // Authentication & Login Modal Listeners
  $('tab-sign-in')?.addEventListener('click', () => setAuthMode('sign-in'));
  $('tab-register')?.addEventListener('click', () => setAuthMode('register'));
  $('btn-social-google')?.addEventListener('click', async () => {
    if (!window.SongBuddyCloud) {
      showAuthAlert('Authentication service is still loading. Please try again.');
      return;
    }
    hideAuthAlert();
    try {
      const userData = await window.SongBuddyCloud.signInWithGoogle();
      loginUser(userData, true);
      await hydrateFromCloud(userData);
    } catch (err) {
      showAuthAlert(window.SongBuddyCloud.formatAuthError(err));
    }
  });

  // Dynamically hide demo account button in production if disabled on backend
  fetch(apiUrl('/api/health'))
    .then(r => r.json())
    .then(data => {
      const demoEnabled = data?.demo_account_enabled ?? data?.auth_storage?.demo_account_enabled;
      if (demoEnabled === false) {
        const demoBox = document.querySelector('.quick-demo-box');
        if (demoBox) demoBox.style.display = 'none';
        const divider = document.querySelector('.auth-divider');
        if (divider) divider.style.display = 'none';
      }
    })
    .catch(() => {});

  // Password visibility eye toggle
  $('btn-toggle-password')?.addEventListener('click', () => {
    const pwInput = $('auth-input-password');
    const showIcon = $('eye-icon-show');
    const hideIcon = $('eye-icon-hide');
    if (!pwInput) return;
    const isPw = pwInput.type === 'password';
    pwInput.type = isPw ? 'text' : 'password';
    if (isPw) {
      showIcon?.classList.add('hidden');
      hideIcon?.classList.remove('hidden');
    } else {
      showIcon?.classList.remove('hidden');
      hideIcon?.classList.add('hidden');
    }
  });

  // Forgot password reset email
  $('link-forgot-pw')?.addEventListener('click', async (e) => {
    e.preventDefault();
    const emailVal = $('auth-input-email')?.value.trim();
    if (!emailVal) {
      showAuthAlert('Enter your email address above first to receive a password reset link.');
      return;
    }
    if (!window.SongBuddyCloud) {
      showAuthAlert('Authentication service is still loading.');
      return;
    }
    try {
      await window.SongBuddyCloud.sendPasswordReset(emailVal);
      showAuthAlert(`Password reset email sent to ${emailVal}.`, 'success');
    } catch (err) {
      showAuthAlert(window.SongBuddyCloud.formatAuthError(err));
    }
  });

  // Form submission
  $('auth-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    handleAuthFormSubmit();
  });

  syncVinylSpinPreference();
  $('btn-toggle-vinyl-spin')?.addEventListener('click', () => {
    state.vinylSpin = !(state.vinylSpin !== false);
    localStorage.setItem('songbuddy_vinyl_spin', state.vinylSpin ? 'true' : 'false');
    syncVinylSpinPreference();
  });

  // Export Library & User Dropdown interactions
  $('user-profile-pill')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleUserDropdown();
  });

  $('dropdown-user-email')?.addEventListener('click', () => {
    if (!state.user) {
      closeUserDropdown();
      openAuthModal($('user-profile-pill'));
    }
  });

  $('btn-sync-cloud')?.addEventListener('click', async () => {
    await syncCloudNow();
    closeUserDropdown();
  });

  $('btn-export-library')?.addEventListener('click', () => {
    exportLibraryBackup();
    closeUserDropdown();
  });

  const navExportLibrary = $('nav-export-library');
  navExportLibrary?.addEventListener('click', () => {
    exportLibraryBackup();
  });
  navExportLibrary?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      exportLibraryBackup();
    }
  });

  document.addEventListener('click', (e) => {
    const container = $('user-profile-container');
    if (container && !container.contains(e.target)) {
      closeUserDropdown();
    }
  });

  $('btn-menu-logout')?.addEventListener('click', () => {
    logoutUser();
  });

  $('btn-menu-switch-account')?.addEventListener('click', () => {
    closeUserDropdown();
    openAuthModal($('user-profile-pill'));
  });

  $('btn-menu-liked')?.addEventListener('click', () => {
    closeUserDropdown();
    switchView('library');
  });

  if (typeof initSpotifyFeatureUpgrades === 'function') initSpotifyFeatureUpgrades();

  // Wrap api-config.js server settings modal open/close for accessible focus management & Escape
  if (typeof window.openServerSettings === 'function' && !window.openServerSettings.__accessibleServerSettings) {
    const origOpenServerSettings = window.openServerSettings;
    const accessibleOpenServerSettings = function (...args) {
      const modal = $('server-settings-modal');
      if (modal && !modal.classList.contains('active')) {
        saveModalReturnFocus(modal);
      }
      const res = origOpenServerSettings.apply(this, args);
      if (modal) {
        modal.setAttribute('role', 'dialog');
        modal.setAttribute('aria-modal', 'true');
        modal.setAttribute('aria-hidden', 'false');
        const focusTarget = $('server-url-input') || $('close-server-modal-btn');
        if (focusTarget && typeof focusTarget.focus === 'function') {
          requestAnimationFrame(() => focusTarget.focus({ preventScroll: true }));
        }
      }
      return res;
    };
    accessibleOpenServerSettings.__accessibleServerSettings = true;
    window.openServerSettings = accessibleOpenServerSettings;

    const serverModal = $('server-settings-modal');
    $('close-server-modal-btn')?.addEventListener('click', () => {
      if (serverModal) {
        serverModal.setAttribute('aria-hidden', 'true');
        restoreModalFocus(serverModal);
      }
    });
    $('save-server-btn')?.addEventListener('click', () => {
      if (serverModal) {
        serverModal.setAttribute('aria-hidden', 'true');
        restoreModalFocus(serverModal);
      }
    });
    serverModal?.addEventListener('click', (e) => {
      if (e.target === serverModal) {
        serverModal.setAttribute('aria-hidden', 'true');
        restoreModalFocus(serverModal);
      }
    });
  }

  initCloudAuthSync();
  window.addEventListener('songbuddy:cloud-ready', initCloudAuthSync);
}

// ============================================================================
// Progressive Web App (PWA) Controller & Installation Service
// ============================================================================
let deferredPWAInstallPrompt = null;

function initPWA() {
  // 1. Service Worker is for the web/PWA build only. Android and Electron shells
  // already load bundled assets from disk; a service worker there would keep
  // serving the PREVIOUS APK's index.html/app.js after an update. So native
  // shells unregister any worker and drop its caches left by older builds.
  const isNativeShell = !!(window.songBuddyApi && (window.songBuddyApi.isCapacitor || window.songBuddyApi.isElectron));
  if (isNativeShell) {
    const sweepNativeServiceWorkerState = () => {
      if ('serviceWorker' in navigator && typeof navigator.serviceWorker.getRegistrations === 'function') {
        navigator.serviceWorker.getRegistrations()
          .then((regs) => Promise.all(regs.map((reg) => reg.unregister())))
          .catch((err) => console.warn('[SongBuddy] Service Worker cleanup failed:', err));
      }
      if (window.caches && typeof window.caches.keys === 'function') {
        window.caches.keys()
          .then((keys) => Promise.all(keys.map((key) => window.caches.delete(key))))
          .catch((err) => console.warn('[SongBuddy] Cache cleanup failed:', err));
      }
    };
    // Run now, then repeat briefly: a worker left over from the previous APK can
    // stay in control of this first page and write a few assets into its cache
    // right after the first sweep deletes it. The worker stops controlling the
    // page (and stops being registered) on the next launch.
    sweepNativeServiceWorkerState();
    [1500, 4000].forEach((delay) => setTimeout(sweepNativeServiceWorkerState, delay));
    window.addEventListener('pagehide', sweepNativeServiceWorkerState);
  } else if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js')
        .then((registration) => {
          console.log('[SongBuddy PWA] Service Worker active with scope:', registration.scope);
          registration.onupdatefound = () => {
            const installingWorker = registration.installing;
            if (installingWorker) {
              installingWorker.onstatechange = () => {
                if (installingWorker.state === 'installed' && navigator.serviceWorker.controller) {
                  console.log('[SongBuddy PWA] New version installed; refreshing for the latest build.');
                }
              };
            }
          };
        })
        .catch((err) => {
          console.warn('[SongBuddy PWA] Service Worker registration failed:', err);
        });
    });
  }

  // 2. Capture install prompt
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPWAInstallPrompt = e;

    // Reveal install triggers in UI
    const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone;
    if (!isStandalone) {
      $('pwa-install-sidebar')?.classList.remove('hidden');
      $('btn-pwa-install-header')?.classList.remove('hidden');
      $('dock-action-install')?.classList.remove('hidden');

      // Show bottom toast banner if not recently dismissed
      const dismissed = localStorage.getItem('songbuddy_pwa_dismissed');
      const now = Date.now();
      if (!dismissed || (now - parseInt(dismissed, 10)) > 24 * 60 * 60 * 1000) {
        setTimeout(() => {
          if (deferredPWAInstallPrompt && !window.matchMedia('(display-mode: standalone)').matches) {
            $('pwa-install-toast')?.classList.remove('hidden');
            setTimeout(() => {
              $('pwa-install-toast')?.classList.add('hidden');
            }, 5500);
          }
        }, 3500);
      }
    }
  });

  // 3. Handle install completion
  window.addEventListener('appinstalled', () => {
    console.log('[SongBuddy PWA] Application successfully installed.');
    $('pwa-install-toast')?.classList.add('hidden');
    $('pwa-install-sidebar')?.classList.add('hidden');
    $('btn-pwa-install-header')?.classList.add('hidden');
    deferredPWAInstallPrompt = null;
    showToastNotification('SongBuddy successfully installed! Enjoy ad-free music.');
  });

  // 4. Hook up user trigger events
  const installElements = [
    $('pwa-install-sidebar'),
    $('btn-pwa-install-header'),
    $('btn-pwa-install-toast'),
    $('dock-action-install')
  ];

  installElements.forEach((btn) => {
    btn?.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleDockUserPopover(true);
      handlePWAInstallClick();
    });
  });

  $('btn-pwa-dismiss')?.addEventListener('click', () => {
    $('pwa-install-toast')?.classList.add('hidden');
    localStorage.setItem('songbuddy_pwa_dismissed', Date.now().toString());
  });
}

async function handlePWAInstallClick() {
  if (deferredPWAInstallPrompt) {
    deferredPWAInstallPrompt.prompt();
    const { outcome } = await deferredPWAInstallPrompt.userChoice;
    console.log('[SongBuddy PWA] User install response:', outcome);
    if (outcome === 'accepted') {
      $('pwa-install-toast')?.classList.add('hidden');
      $('pwa-install-sidebar')?.classList.add('hidden');
      $('btn-pwa-install-header')?.classList.add('hidden');
    }
    deferredPWAInstallPrompt = null;
  } else {
    // Fallback guidance for iOS Safari or browsers where prompt isn't directly invocable
    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
    if (isIOS) {
      alert('To install SongBuddy on iOS: Tap the Share button (square with arrow up) at the bottom of Safari, then tap "Add to Home Screen".');
    } else if (window.matchMedia('(display-mode: standalone)').matches) {
      showToastNotification('SongBuddy is already running as an installed App.');
    } else {
      showToastNotification('To install: click the Install icon in your browser address bar or menu.');
    }
  }
}

// Expose cross-platform bridge controls for Electron & native devices
window.songBuddyControls = {
  togglePlay: togglePlayPause,
  nextTrack: () => playNextTrack(true),
  prevTrack: playPrevTrack,
  stopTrack: () => {
    stopCurrentPlayback({ clearTrack: false });
  },
  toggleLyrics: () => {
    const overlay = $('lyrics-overlay');
    if (isMobileTabLayout() && typeof setMobilePlayerPage === 'function') {
      if (isMobilePlayerPagerActive() && getMobilePlayerPage() === 'lyrics') {
        setMobilePlayerPage('now');
      } else {
        showMobileNowPlayingTab();
        setMobilePlayerPage('lyrics');
      }
      return;
    }
    if (overlay && !overlay.classList.contains('hidden')) {
      closeAccessibleModal(overlay);
      state.lyrics.isOpen = false;
    } else if (overlay) {
      openAccessibleModal(overlay, $('btn-close-lyrics-overlay'));
      state.lyrics.isOpen = true;
      refreshLyricsHighlight();
    }
  },
  closeQueueDrawer: () => closeQueueDrawer(),
  closeMobileSearch: () => closeMobileSearch(),
  closeDockPopover: () => toggleDockUserPopover(true),
  closeAuthModal: () => closeAuthModal(),
  closeCinema: () => closeCinemaAmbilight(),
  closeStatsModal: () => closeStatsModal(),
  closeProfileEditSheet: () => closeProfileEditSheet(),
  closeBluetoothModal: () => closeBluetoothModal(),
  closeAppUpdateModal: () => closeAppUpdateModal(),
  goHomeTab: () => goHomeTab()
};

// ============================================================================
// Listening Stats: real played seconds tracker + Profile > Stats modal
// ============================================================================
const LISTENING_STATS_STORAGE_KEY = 'songbuddy_listening_stats';
const LISTENING_STATS_MAX_TRACKS = 5000;
const LISTENING_STATS_MAX_DAYS = 800;

const listeningTracker = {
  sessionKey: '',
  sessionTrack: null,
  sessionSeconds: 0,
  playCounted: false,
  lastTickAt: 0,
  active: false
};
let listeningStatsInterval = null;
let listeningStatsVisibilityBound = false;

function createEmptyListeningStats() {
  return { totalSeconds: 0, totalPlays: 0, tracks: {}, days: {} };
}

function getLocalDateKey(ts) {
  const d = new Date(Number.isFinite(Number(ts)) ? Number(ts) : Date.now());
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${month}-${day}`;
}

function sanitizeListeningDayEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const seconds = Number(raw.seconds);
  const plays = Number(raw.plays);
  const cleanSeconds = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) / 1000 : 0;
  const cleanPlays = Number.isFinite(plays) && plays > 0 ? Math.floor(plays) : 0;
  if (cleanSeconds <= 0 && cleanPlays <= 0) return null;
  return { seconds: cleanSeconds, plays: cleanPlays };
}

function sanitizeListeningDays(raw) {
  const days = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return days;
  Object.keys(raw)
    .filter((key) => /^\d{4}-\d{2}-\d{2}$/.test(key))
    .sort()
    .slice(-LISTENING_STATS_MAX_DAYS)
    .forEach((key) => {
      const entry = sanitizeListeningDayEntry(raw[key]);
      if (entry) days[key] = entry;
    });
  return days;
}

function pruneListeningDaysIfNeeded(stats) {
  if (!stats || !stats.days || typeof stats.days !== 'object') return;
  const keys = Object.keys(stats.days).sort();
  if (keys.length <= LISTENING_STATS_MAX_DAYS) return;
  keys.slice(0, keys.length - LISTENING_STATS_MAX_DAYS).forEach((key) => {
    delete stats.days[key];
  });
}

function sanitizeListeningTrackEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const seconds = Number(raw.seconds);
  const plays = Number(raw.plays);
  const lastPlayedAt = Number(raw.lastPlayedAt);
  const id = raw.id !== undefined && raw.id !== null ? String(raw.id).slice(0, 128) : '';
  const title = raw.title !== undefined && raw.title !== null ? String(raw.title).slice(0, 300) : '';
  const artist = raw.artist !== undefined && raw.artist !== null ? String(raw.artist).slice(0, 300) : '';
  const thumbnail = typeof raw.thumbnail === 'string' ? raw.thumbnail.slice(0, 1000) : '';
  if (!title && !id && !(Number.isFinite(seconds) && seconds > 0)) return null;
  return {
    id,
    title: title || 'Unknown Title',
    artist: artist || 'Unknown Artist',
    thumbnail,
    seconds: Number.isFinite(seconds) && seconds > 0 ? seconds : 0,
    plays: Number.isFinite(plays) && plays > 0 ? Math.floor(plays) : 0,
    lastPlayedAt: Number.isFinite(lastPlayedAt) && lastPlayedAt > 0 ? lastPlayedAt : 0
  };
}

function loadListeningStats() {
  const stats = createEmptyListeningStats();
  let raw = null;
  try {
    raw = JSON.parse(localStorage.getItem(LISTENING_STATS_STORAGE_KEY) || 'null');
  } catch (e) {
    raw = null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return stats;
  const totalSeconds = Number(raw.totalSeconds);
  const totalPlays = Number(raw.totalPlays);
  stats.totalSeconds = Number.isFinite(totalSeconds) && totalSeconds > 0 ? totalSeconds : 0;
  stats.totalPlays = Number.isFinite(totalPlays) && totalPlays > 0 ? Math.floor(totalPlays) : 0;
  const rawTracks = raw.tracks && typeof raw.tracks === 'object' && !Array.isArray(raw.tracks) ? raw.tracks : {};
  Object.keys(rawTracks).slice(0, LISTENING_STATS_MAX_TRACKS).forEach((key) => {
    const entry = sanitizeListeningTrackEntry(rawTracks[key]);
    if (entry) stats.tracks[String(key)] = entry;
  });
  stats.days = sanitizeListeningDays(raw.days);
  return stats;
}

function ensureListeningStatsShape() {
  if (!state.listeningStats || typeof state.listeningStats !== 'object' || Array.isArray(state.listeningStats)) {
    state.listeningStats = loadListeningStats();
  }
  const stats = state.listeningStats;
  if (!Number.isFinite(Number(stats.totalSeconds)) || stats.totalSeconds < 0) stats.totalSeconds = 0;
  if (!Number.isFinite(Number(stats.totalPlays)) || stats.totalPlays < 0) stats.totalPlays = 0;
  if (!stats.tracks || typeof stats.tracks !== 'object' || Array.isArray(stats.tracks)) stats.tracks = {};
  if (!stats.days || typeof stats.days !== 'object' || Array.isArray(stats.days)) stats.days = {};
  return stats;
}

function persistListeningStats(force = false) {
  if (!state.listeningStats) return;
  const now = Date.now();
  if (!force && listeningTracker.lastPersistAt && (now - listeningTracker.lastPersistAt) < 3000) return;
  listeningTracker.lastPersistAt = now;
  try {
    localStorage.setItem(LISTENING_STATS_STORAGE_KEY, JSON.stringify(state.listeningStats));
  } catch (e) {
    console.debug('[ListeningStats] Persistence warning:', e);
  }
}

function getListeningTrackKey(track) {
  if (!track || typeof track !== 'object') return '';
  const id = track.id !== undefined && track.id !== null ? String(track.id).trim() : '';
  if (id) return `id:${id.slice(0, 160)}`;
  const title = (track.title !== undefined && track.title !== null ? String(track.title) : 'Unknown Title').trim().toLowerCase();
  const artist = (track.artist !== undefined && track.artist !== null ? String(track.artist) : 'Unknown Artist').trim().toLowerCase();
  return `ta:${title.slice(0, 200)}|${artist.slice(0, 200)}`;
}

function getListeningTrackSnapshot(track) {
  if (!track || typeof track !== 'object') return null;
  const rawId = track.id !== undefined && track.id !== null ? String(track.id) : '';
  const rawTitle = track.title !== undefined && track.title !== null && String(track.title).trim() !== '' ? String(track.title) : 'Unknown Title';
  const rawArtist = track.artist !== undefined && track.artist !== null && String(track.artist).trim() !== '' ? String(track.artist) : 'Unknown Artist';
  const rawThumb = (typeof track.thumbnail === 'string' && track.thumbnail)
    ? track.thumbnail
    : ((typeof track.image === 'string' && track.image) ? track.image : '');
  return {
    id: rawId,
    title: rawTitle,
    artist: rawArtist,
    thumbnail: rawThumb
  };
}

function isListeningTransportPlaying() {
  if (!state.isPlaying || !state.currentTrack) return false;
  const track = state.currentTrack;
  if (isYTActive && ytPlayer && ytDriverReady() && ytPlayerMatchesTrack(track)) {
    try {
      return ytPlayer.getPlayerState() === 1;
    } catch (e) {
      return false;
    }
  }
  if (!isYTActive && audio && audioMatchesTrack(track) && !audio.paused && !audio.ended && audio.readyState >= 2) {
    return true;
  }
  return false;
}

function pruneListeningStatsIfNeeded(stats) {
  const keys = Object.keys(stats.tracks);
  if (keys.length <= LISTENING_STATS_MAX_TRACKS) return;
  keys.sort((a, b) => {
    const ea = stats.tracks[a];
    const eb = stats.tracks[b];
    return (Number(ea.lastPlayedAt) || 0) - (Number(eb.lastPlayedAt) || 0);
  });
  const removeCount = keys.length - LISTENING_STATS_MAX_TRACKS;
  for (let i = 0; i < removeCount; i++) {
    delete stats.tracks[keys[i]];
  }
}

function accrueListeningDelta(now) {
  if (!listeningTracker.active || !listeningTracker.sessionKey || !listeningTracker.sessionTrack) return;
  const last = listeningTracker.lastTickAt;
  listeningTracker.lastTickAt = now;
  if (!last || now <= last) return;
  const maxDelta = document.hidden ? 15 : 5;
  let delta = (now - last) / 1000;
  if (delta > maxDelta) delta = maxDelta;
  if (!(delta > 0)) return;

  const stats = ensureListeningStatsShape();
  const key = listeningTracker.sessionKey;
  const snap = listeningTracker.sessionTrack;
  let entry = stats.tracks[key];
  if (!entry) {
    entry = sanitizeListeningTrackEntry({ ...snap, seconds: 0, plays: 0, lastPlayedAt: 0 });
    if (!entry) return;
    stats.tracks[key] = entry;
    pruneListeningStatsIfNeeded(stats);
  } else {
    if (snap.title) entry.title = snap.title;
    if (snap.artist) entry.artist = snap.artist;
    if (snap.thumbnail) entry.thumbnail = snap.thumbnail;
  }

  const roundedDelta = Math.round(delta * 1000) / 1000;
  stats.totalSeconds = Math.round((Number(stats.totalSeconds || 0) + roundedDelta) * 1000) / 1000;
  entry.seconds = Math.round((Number(entry.seconds || 0) + roundedDelta) * 1000) / 1000;
  listeningTracker.sessionSeconds = Math.round((listeningTracker.sessionSeconds + roundedDelta) * 1000) / 1000;

  // Daily rollup powers Listening days and streaks on the profile.
  const dayKey = getLocalDateKey(now);
  let dayEntry = stats.days[dayKey];
  if (!dayEntry || typeof dayEntry !== 'object') dayEntry = { seconds: 0, plays: 0 };
  dayEntry.seconds = Math.round((Number(dayEntry.seconds || 0) + roundedDelta) * 1000) / 1000;
  stats.days[dayKey] = dayEntry;
  pruneListeningDaysIfNeeded(stats);

  if (!listeningTracker.playCounted && listeningTracker.sessionSeconds >= 1) {
    listeningTracker.playCounted = true;
    stats.totalPlays = Math.floor(Number(stats.totalPlays || 0)) + 1;
    entry.plays = Math.floor(Number(entry.plays || 0)) + 1;
    entry.lastPlayedAt = now;
    dayEntry.plays = Math.floor(Number(dayEntry.plays || 0)) + 1;
    persistListeningStats(true);
  }
}

function listeningStatsTick() {
  if (!listeningTracker.sessionKey || !listeningTracker.active) return;
  const now = Date.now();
  if (state.isPlaying && isListeningTransportPlaying()) {
    accrueListeningDelta(now);
    persistListeningStats(false);
  } else {
    // Paused, buffering, or otherwise not producing audio right now: skip
    // this interval instead of billing wall-clock time to the track.
    listeningTracker.lastTickAt = now;
  }
}

function markListeningPlaybackStart() {
  if (!listeningTracker.sessionKey || !listeningTracker.sessionTrack) return;
  if (!listeningTracker.active || !listeningTracker.lastTickAt) {
    listeningTracker.active = true;
    listeningTracker.lastTickAt = Date.now();
  }
}

function flushListeningStats() {
  if (!listeningTracker.active) {
    if (listeningTracker.sessionKey) persistListeningStats(true);
    return;
  }
  accrueListeningDelta(Date.now());
  listeningTracker.active = false;
  listeningTracker.lastTickAt = 0;
  persistListeningStats(true);
}

function beginListeningSession(track) {
  flushListeningStats();
  const snap = getListeningTrackSnapshot(track);
  if (!snap) {
    listeningTracker.sessionKey = '';
    listeningTracker.sessionTrack = null;
    listeningTracker.sessionSeconds = 0;
    listeningTracker.playCounted = false;
    listeningTracker.active = false;
    listeningTracker.lastTickAt = 0;
    return;
  }
  listeningTracker.sessionKey = getListeningTrackKey(track);
  listeningTracker.sessionTrack = snap;
  listeningTracker.sessionSeconds = 0;
  listeningTracker.playCounted = false;
  listeningTracker.active = false;
  listeningTracker.lastTickAt = 0;
}

function resetListeningPlaySession() {
  flushListeningStats();
  listeningTracker.sessionSeconds = 0;
  listeningTracker.playCounted = false;
  listeningTracker.active = false;
  listeningTracker.lastTickAt = 0;
}

function resetListeningSession() {
  flushListeningStats();
  listeningTracker.sessionKey = '';
  listeningTracker.sessionTrack = null;
  listeningTracker.sessionSeconds = 0;
  listeningTracker.playCounted = false;
  listeningTracker.active = false;
  listeningTracker.lastTickAt = 0;
}

function formatListeningDuration(seconds) {
  const total = Number.isFinite(Number(seconds)) ? Math.max(0, Math.floor(Number(seconds))) : 0;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m ${secs}s`;
}

function computeListeningStats() {
  const stats = state.listeningStats && typeof state.listeningStats === 'object'
    ? state.listeningStats
    : loadListeningStats();
  const tracks = stats.tracks && typeof stats.tracks === 'object' && !Array.isArray(stats.tracks) ? stats.tracks : {};

  const entries = [];
  Object.keys(tracks).forEach((key) => {
    const raw = tracks[key];
    if (!raw || typeof raw !== 'object') return;
    const seconds = Number.isFinite(Number(raw.seconds)) ? Math.max(0, Number(raw.seconds)) : 0;
    const plays = Number.isFinite(Number(raw.plays)) ? Math.max(0, Math.floor(Number(raw.plays))) : 0;
    if (seconds <= 0 && plays <= 0) return;
    // Sub-second fragments with no counted play (for example skipping midway
    // through the first second) should not show up as "0m 0s · 0 plays" rows.
    if (seconds < 1 && plays <= 0) return;
    entries.push({
      key,
      id: raw.id !== undefined && raw.id !== null ? String(raw.id) : '',
      title: raw.title ? String(raw.title) : 'Unknown Title',
      artist: raw.artist ? String(raw.artist) : 'Unknown Artist',
      thumbnail: typeof raw.thumbnail === 'string' ? raw.thumbnail : '',
      secondsRaw: seconds,
      seconds: Math.floor(seconds),
      plays,
      lastPlayedAt: Number.isFinite(Number(raw.lastPlayedAt)) ? Number(raw.lastPlayedAt) : 0
    });
  });

  const artistMap = new Map();
  entries.forEach((entry) => {
    const display = entry.artist || 'Unknown Artist';
    const key = display.trim().toLowerCase() || 'unknown artist';
    let agg = artistMap.get(key);
    if (!agg) {
      agg = { artist: display, secondsRaw: 0, plays: 0 };
      artistMap.set(key, agg);
    }
    agg.secondsRaw += entry.secondsRaw;
    agg.plays += entry.plays;
  });
  const topArtists = Array.from(artistMap.values())
    .map((a) => ({ artist: a.artist, seconds: Math.floor(a.secondsRaw), plays: a.plays }))
    .sort((a, b) => (b.seconds - a.seconds) || (b.plays - a.plays) || a.artist.localeCompare(b.artist))
    .slice(0, 5);

  const topTracks = entries
    .sort((a, b) => (b.secondsRaw - a.secondsRaw) || (b.plays - a.plays) || (b.lastPlayedAt - a.lastPlayedAt) || a.title.localeCompare(b.title))
    .slice(0, 8)
    .map((entry) => ({
      key: entry.key,
      id: entry.id,
      title: entry.title,
      artist: entry.artist,
      thumbnail: entry.thumbnail,
      seconds: entry.seconds,
      plays: entry.plays,
      lastPlayedAt: entry.lastPlayedAt
    }));

  let likedSource = Array.isArray(state.likedTracks) ? state.likedTracks : safeParseStorageJSON('songbuddy_liked_tracks', []);
  likedSource = Array.isArray(likedSource) ? likedSource : [];
  const likedTracks = likedSource
    .filter((t) => t && typeof t === 'object')
    .map((t) => ({
      id: t.id !== undefined && t.id !== null ? String(t.id) : '',
      title: t.title ? String(t.title) : 'Unknown Title',
      artist: t.artist ? String(t.artist) : 'Unknown Artist',
      thumbnail: typeof t.thumbnail === 'string' ? t.thumbnail : ''
    }))
    .slice(0, 30);

  let customPlaylists = [];
  try {
    customPlaylists = typeof getCustomPlaylists === 'function' ? getCustomPlaylists() : [];
  } catch (e) {
    customPlaylists = [];
  }
  const playlists = (Array.isArray(customPlaylists) ? customPlaylists : [])
    .filter((p) => p && typeof p === 'object')
    .map((p) => {
      const trackCount = Array.isArray(p.tracks) ? p.tracks.length : (Number.isFinite(Number(p.trackCount)) ? Math.max(0, Math.floor(Number(p.trackCount))) : 0);
      return {
        id: p.id !== undefined && p.id !== null ? String(p.id) : '',
        name: p.name ? String(p.name) : 'Untitled Playlist',
        trackCount
      };
    })
    .slice(0, 30);

  return {
    totalSeconds: Math.floor(Number(stats.totalSeconds) || 0),
    totalPlays: Math.floor(Number(stats.totalPlays) || 0),
    uniqueTracks: entries.length,
    likedCount: likedTracks.length,
    playlistCount: playlists.length,
    topArtists,
    topTracks,
    likedTracks,
    playlists
  };
}

function renderStatsThumb(track) {
  const raw = track && typeof track.thumbnail === 'string' ? track.thumbnail.trim() : '';
  let src = '';
  if (/^(https?:\/\/|data:image\/)/i.test(raw)) {
    src = raw;
  } else if (typeof generateFallbackCover === 'function') {
    src = generateFallbackCover(track && track.title, track && track.artist);
  }
  if (!src) return '<span class="sb-stat-thumb sb-stat-thumb-fallback" aria-hidden="true">♪</span>';
  return `<img class="sb-stat-thumb" src="${escapeHTML(src)}" alt="" loading="lazy">`;
}

function renderStatsModal() {
  const body = $('stats-body');
  if (!body) return;
  const stats = computeListeningStats();
  const summaryTiles = `
    <div class="sb-stat-tiles">
      <div class="sb-stat-tile sb-stat-tile-acid">
        <span class="sb-stat-tile-label">Listening time</span>
        <strong class="sb-stat-tile-value">${escapeHTML(formatListeningDuration(stats.totalSeconds))}</strong>
        <span class="sb-stat-tile-note">Real seconds played</span>
      </div>
      <div class="sb-stat-tile">
        <span class="sb-stat-tile-label">Plays</span>
        <strong class="sb-stat-tile-value">${escapeHTML(String(stats.totalPlays))}</strong>
        <span class="sb-stat-tile-note">Sessions past 1 second</span>
      </div>
      <div class="sb-stat-tile">
        <span class="sb-stat-tile-label">Unique tracks</span>
        <strong class="sb-stat-tile-value">${escapeHTML(String(stats.uniqueTracks))}</strong>
        <span class="sb-stat-tile-note">Tracks with listening time</span>
      </div>
      <div class="sb-stat-tile sb-stat-tile-rose">
        <span class="sb-stat-tile-label">Favourites</span>
        <strong class="sb-stat-tile-value">${escapeHTML(String(stats.likedCount))}</strong>
        <span class="sb-stat-tile-note">Liked tracks saved</span>
      </div>
    </div>
  `;

  const artistsHtml = stats.topArtists.length > 0
    ? `<div class="sb-stat-list">${stats.topArtists.map((artist, index) => `
        <div class="sb-stat-row sb-stat-artist-row">
          <span class="sb-stat-rank">${index + 1}</span>
          <span class="sb-stat-avatar" aria-hidden="true">${escapeHTML(artist.artist.trim().slice(0, 1).toUpperCase() || '?')}</span>
          <span class="sb-stat-row-main">
            <span class="sb-stat-row-title">${escapeHTML(artist.artist)}</span>
            <span class="sb-stat-row-sub">${escapeHTML(String(artist.plays))} ${artist.plays === 1 ? 'play' : 'plays'}</span>
          </span>
          <span class="sb-stat-row-meta">${escapeHTML(formatListeningDuration(artist.seconds))}</span>
        </div>`).join('')}</div>`
    : '<div class="sb-stat-empty">Play a song for at least a second and your top artists will appear here.</div>';

  const tracksHtml = stats.topTracks.length > 0
    ? `<div class="sb-stat-list">${stats.topTracks.map((track, index) => `
        <div class="sb-stat-row sb-stat-track-row">
          <span class="sb-stat-rank">${index + 1}</span>
          ${renderStatsThumb(track)}
          <span class="sb-stat-row-main">
            <span class="sb-stat-row-title">${escapeHTML(track.title)}</span>
            <span class="sb-stat-row-sub">${escapeHTML(track.artist)}</span>
          </span>
          <span class="sb-stat-row-meta">${escapeHTML(formatListeningDuration(track.seconds))} · ${escapeHTML(String(track.plays))} ${track.plays === 1 ? 'play' : 'plays'}</span>
        </div>`).join('')}</div>`
    : '<div class="sb-stat-empty">No played tracks yet. Start listening and real played time will show up here.</div>';

  const likedHtml = stats.likedTracks.length > 0
    ? `<div class="sb-stat-list">${stats.likedTracks.map((track) => `
        <div class="sb-stat-row sb-stat-liked-row">
          ${renderStatsThumb(track)}
          <span class="sb-stat-row-main">
            <span class="sb-stat-row-title">${escapeHTML(track.title)}</span>
            <span class="sb-stat-row-sub">${escapeHTML(track.artist)}</span>
          </span>
          <span class="sb-stat-heart" aria-hidden="true">♥</span>
        </div>`).join('')}</div>`
    : '<div class="sb-stat-empty">No liked tracks yet. Tap the heart on a song to save it here.</div>';

  const playlistsHtml = stats.playlists.length > 0
    ? `<div class="sb-stat-list">${stats.playlists.map((pl) => `
        <div class="sb-stat-row sb-stat-playlist-row">
          <span class="sb-stat-playlist-icon" aria-hidden="true">≡</span>
          <span class="sb-stat-row-main">
            <span class="sb-stat-row-title">${escapeHTML(pl.name)}</span>
            <span class="sb-stat-row-sub">${escapeHTML(String(pl.trackCount))} ${pl.trackCount === 1 ? 'track' : 'tracks'}</span>
          </span>
        </div>`).join('')}</div>`
    : '<div class="sb-stat-empty">No custom playlists yet. Create one from Drop / Notepad or a playlist action.</div>';

  body.innerHTML = `
    ${summaryTiles}
    <p class="sb-sheet-fineprint">Stats are stored on this device and count only seconds that actually played — a 30-second listen shows about 30 seconds, never the full track length.</p>
    <section class="sb-stat-section" aria-labelledby="stats-top-artists-heading">
      <h3 class="sb-stat-section-title" id="stats-top-artists-heading">Top artists <span>by listening time</span></h3>
      ${artistsHtml}
    </section>
    <section class="sb-stat-section" aria-labelledby="stats-top-tracks-heading">
      <h3 class="sb-stat-section-title" id="stats-top-tracks-heading">Top tracks <span>time + plays</span></h3>
      ${tracksHtml}
    </section>
    <section class="sb-stat-section" aria-labelledby="stats-liked-heading">
      <h3 class="sb-stat-section-title" id="stats-liked-heading">Liked tracks <span>${escapeHTML(String(stats.likedCount))}</span></h3>
      ${likedHtml}
    </section>
    <section class="sb-stat-section" aria-labelledby="stats-playlists-heading">
      <h3 class="sb-stat-section-title" id="stats-playlists-heading">Playlists <span>${escapeHTML(String(stats.playlistCount))}</span></h3>
      ${playlistsHtml}
    </section>
  `;
}

function openStatsModal(triggerEl = null) {
  const modal = $('stats-modal');
  if (!modal) return;
  listeningStatsTick();
  renderStatsModal();
  openAccessibleModal(modal, $('btn-close-stats'), triggerEl || $('btn-menu-stats') || $('dock-action-stats'));
}

function closeStatsModal() {
  const modal = $('stats-modal');
  if (modal) closeAccessibleModal(modal);
}

function initListeningStats() {
  state.listeningStats = loadListeningStats();
  if (listeningStatsInterval) clearInterval(listeningStatsInterval);
  listeningStatsInterval = setInterval(listeningStatsTick, 500);
  if (!listeningStatsVisibilityBound) {
    listeningStatsVisibilityBound = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        flushListeningStats();
        if (state.isPlaying && isListeningTransportPlaying()) {
          markListeningPlaybackStart();
        }
      } else {
        if (state.isPlaying && isListeningTransportPlaying() && !listeningTracker.active) {
          markListeningPlaybackStart();
        }
        persistListeningStats(true);
      }
    });
  }
}

function initStatsFeature() {
  const openFromMenu = () => {
    closeUserDropdown();
    openStatsModal($('user-profile-pill'));
  };
  const openFromDock = () => {
    toggleDockUserPopover(true);
    openStatsModal($('dock-btn-user'));
  };
  $('btn-menu-stats')?.addEventListener('click', openFromMenu);
  $('dock-action-stats')?.addEventListener('click', openFromDock);
  $('btn-close-stats')?.addEventListener('click', closeStatsModal);
  $('stats-modal-backdrop')?.addEventListener('click', closeStatsModal);
  document.addEventListener('keydown', (e) => {
    const modal = $('stats-modal');
    if (!modal || modal.classList.contains('hidden')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeStatsModal();
    }
  });
}

// ---- Local profile: soft indigo ring, first-steps badges and edit sheet ----
const PROFILE_STORAGE_KEY = 'songbuddy_profile_v1';
const PROFILE_NAME_MAX = 40;
const PROFILE_PHOTO_MAX_CHARS = 900000;
const PROFILE_PHOTO_MAX_BYTES = 12 * 1024 * 1024;
const PROFILE_PHOTO_PX = 256;
const PROFILE_RING_DOTS = 48;
const PROFILE_RING_MINUTES_PER_DOT = 10;
const PROFILE_EDIT_ERROR_SAVE = 'Could not save your profile. Please try again.';
const PROFILE_EDIT_ERROR_LARGE = 'Profile photo is too large';
const PROFILE_EDIT_ERROR_READ = 'Could not read that photo. Try another image.';

function createEmptyLocalProfile() {
  return { name: '', photo: '', updatedAt: 0 };
}

function sanitizeProfilePhoto(raw) {
  if (typeof raw !== 'string') return '';
  const photo = raw.trim();
  if (!photo || photo.length > PROFILE_PHOTO_MAX_CHARS) return '';
  return /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(photo) ? photo : '';
}

function loadLocalProfile() {
  let raw = null;
  try {
    raw = JSON.parse(localStorage.getItem(PROFILE_STORAGE_KEY) || 'null');
  } catch (e) {
    raw = null;
  }
  const profile = createEmptyLocalProfile();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return profile;
  if (typeof raw.name === 'string') profile.name = raw.name.replace(/\s+/g, ' ').trim().slice(0, PROFILE_NAME_MAX);
  profile.photo = sanitizeProfilePhoto(raw.photo);
  const updatedAt = Number(raw.updatedAt);
  profile.updatedAt = Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : 0;
  return profile;
}

function saveLocalProfile(profile) {
  const next = {
    name: typeof profile.name === 'string' ? profile.name.replace(/\s+/g, ' ').trim().slice(0, PROFILE_NAME_MAX) : '',
    photo: sanitizeProfilePhoto(profile.photo),
    updatedAt: Date.now()
  };
  localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(next));
  return next;
}

function getProfileIdentity() {
  const profile = loadLocalProfile();
  const user = state.user || null;
  const accountName = user && user.name ? String(user.name).replace(/\s+/g, ' ').trim() : '';
  const accountPhoto = user && typeof user.avatar === 'string' ? user.avatar : '';
  const displayName = (profile.name || accountName || '').trim();
  return {
    profile,
    accountName,
    accountPhoto,
    displayName,
    heading: displayName || 'Set up your profile',
    photo: profile.photo,
    avatar: profile.photo || accountPhoto || GUEST_AVATAR_SRC,
    signedIn: Boolean(user)
  };
}

function parseLocalDateKey(key) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isNaN(date.getTime()) ? null : date;
}

function shiftLocalDateKey(key, deltaDays) {
  const date = parseLocalDateKey(key);
  if (!date) return '';
  date.setDate(date.getDate() + deltaDays);
  return getLocalDateKey(date.getTime());
}

function formatProfileListeningTime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  if (total <= 0) return '0m';
  if (total < 60) return `${total}s`;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

function computeProfileStats(stats) {
  const source = stats && typeof stats === 'object' ? stats : createEmptyListeningStats();
  const tracks = source.tracks && typeof source.tracks === 'object' && !Array.isArray(source.tracks) ? source.tracks : {};
  const artistKeys = new Set();
  Object.keys(tracks).forEach((key) => {
    const entry = tracks[key];
    if (!entry || typeof entry !== 'object') return;
    const seconds = Number(entry.seconds) || 0;
    const plays = Number(entry.plays) || 0;
    if (seconds < 1 && plays <= 0) return;
    const artist = String(entry.artist || '').trim().toLowerCase();
    if (artist) artistKeys.add(artist);
  });

  const days = source.days && typeof source.days === 'object' && !Array.isArray(source.days) ? source.days : {};
  const activeDays = new Set();
  Object.keys(days).forEach((key) => {
    const entry = days[key];
    if (!entry || typeof entry !== 'object' || !parseLocalDateKey(key)) return;
    if ((Number(entry.seconds) || 0) >= 1 || (Number(entry.plays) || 0) > 0) activeDays.add(key);
  });

  const sortedDays = Array.from(activeDays).sort();
  let longestStreak = 0;
  let run = 0;
  let prevKey = '';
  sortedDays.forEach((key) => {
    run = prevKey && shiftLocalDateKey(prevKey, 1) === key ? run + 1 : 1;
    if (run > longestStreak) longestStreak = run;
    prevKey = key;
  });

  const todayKey = getLocalDateKey(Date.now());
  const yesterdayKey = shiftLocalDateKey(todayKey, -1);
  let cursorKey = activeDays.has(todayKey) ? todayKey : (activeDays.has(yesterdayKey) ? yesterdayKey : '');
  let currentStreak = 0;
  while (cursorKey && activeDays.has(cursorKey)) {
    currentStreak += 1;
    cursorKey = shiftLocalDateKey(cursorKey, -1);
  }

  const totalSeconds = Math.max(0, Number(source.totalSeconds) || 0);
  const totalPlays = Math.max(0, Math.floor(Number(source.totalPlays) || 0));
  const filledDots = Math.floor((totalSeconds / 60) / PROFILE_RING_MINUTES_PER_DOT);
  return {
    totalSeconds,
    totalPlays,
    artistsPlayed: artistKeys.size,
    listeningDays: sortedDays.length,
    currentStreak,
    longestStreak,
    ringFilled: Math.max(0, Math.min(PROFILE_RING_DOTS, filledDots)),
    ringTotal: PROFILE_RING_DOTS
  };
}

function buildProfileRingDots(container, filled) {
  if (!container) return;
  const total = PROFILE_RING_DOTS;
  const count = Math.max(0, Math.min(total, Math.floor(Number(filled) || 0)));
  let dots = container.querySelectorAll('circle[data-ring-dot]');
  if (dots.length !== total) {
    const svgNS = 'http://www.w3.org/2000/svg';
    container.textContent = '';
    for (let i = 0; i < total; i++) {
      const angle = (-90 + (360 / total) * i) * (Math.PI / 180);
      const dot = document.createElementNS(svgNS, 'circle');
      dot.setAttribute('data-ring-dot', String(i));
      dot.setAttribute('cx', (60 + 51 * Math.cos(angle)).toFixed(2));
      dot.setAttribute('cy', (60 + 51 * Math.sin(angle)).toFixed(2));
      dot.setAttribute('r', '2.7');
      container.appendChild(dot);
    }
    dots = container.querySelectorAll('circle[data-ring-dot]');
  }
  dots.forEach((dot, i) => {
    dot.classList.toggle('is-filled', i < count);
  });
}

function syncProfileSteps() {
  const stats = ensureListeningStatsShape();
  const summary = computeProfileStats(stats);
  buildProfileRingDots($('sb-prof-ring-dots'), summary.ringFilled);
  const ring = $('sb-prof-ring');
  if (ring) {
    ring.setAttribute('aria-label', `Listening ring: ${summary.ringFilled} of ${summary.ringTotal} dots filled`);
  }
  const values = {
    listening: formatProfileListeningTime(summary.totalSeconds),
    songs: String(summary.totalPlays),
    artists: String(summary.artistsPlayed),
    days: String(summary.listeningDays),
    currentStreak: String(summary.currentStreak),
    longestStreak: String(summary.longestStreak)
  };
  const earned = {
    listening: summary.totalSeconds >= 60,
    songs: summary.totalPlays > 0,
    artists: summary.artistsPlayed > 0,
    days: summary.listeningDays > 0,
    currentStreak: summary.currentStreak > 0,
    longestStreak: summary.longestStreak > 0
  };
  Object.keys(values).forEach((key) => {
    const valueEl = document.querySelector(`#sb-prof-badges [data-profile-value="${key}"]`);
    if (valueEl) valueEl.textContent = values[key];
    const badgeEl = document.querySelector(`#sb-prof-badges [data-profile-badge="${key}"]`);
    if (badgeEl) badgeEl.classList.toggle('is-earned', Boolean(earned[key]));
  });
}

// ---- Edit profile sheet -----------------------------------------------------
const profileEditDraft = { name: '', photo: '', saving: false };

function setProfileEditError(message) {
  const box = $('sb-prof-edit-error');
  if (!box) return;
  if (message) {
    box.textContent = message;
    box.classList.remove('hidden');
  } else {
    box.textContent = '';
    box.classList.add('hidden');
  }
}

function syncProfileEditPreview() {
  const identity = getProfileIdentity();
  setAvatarImage($('sb-prof-edit-preview'), profileEditDraft.photo || identity.accountPhoto || GUEST_AVATAR_SRC);
  const removeBtn = $('sb-prof-edit-remove-photo');
  if (removeBtn) removeBtn.disabled = !profileEditDraft.photo;
}

function openProfileEditSheet(triggerEl = null) {
  const sheet = $('profile-edit-sheet');
  if (!sheet) return;
  const profile = loadLocalProfile();
  profileEditDraft.name = profile.name;
  profileEditDraft.photo = profile.photo;
  profileEditDraft.saving = false;
  const nameInput = $('sb-prof-edit-name');
  if (nameInput) nameInput.value = profile.name;
  const fileInput = $('sb-prof-edit-photo-input');
  if (fileInput) {
    try { fileInput.value = ''; } catch (e) { /* ignore */ }
  }
  setProfileEditError('');
  syncProfileEditPreview();
  openAccessibleModal(sheet, nameInput || $('sb-prof-edit-close'), triggerEl || null);
}

function closeProfileEditSheet() {
  const sheet = $('profile-edit-sheet');
  if (!sheet || sheet.classList.contains('hidden')) return;
  profileEditDraft.saving = false;
  closeAccessibleModal(sheet);
}

function processProfilePhotoFile(file) {
  return new Promise((resolve, reject) => {
    if (!file || typeof file !== 'object' || !/^image\//i.test(String(file.type || ''))) {
      reject(new Error('Choose an image file to use as your photo.'));
      return;
    }
    if (Number(file.size) > PROFILE_PHOTO_MAX_BYTES) {
      reject(new Error(PROFILE_EDIT_ERROR_LARGE));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(PROFILE_EDIT_ERROR_READ));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error(PROFILE_EDIT_ERROR_READ));
      img.onload = () => {
        try {
          const sw = img.naturalWidth || img.width;
          const sh = img.naturalHeight || img.height;
          if (!sw || !sh) throw new Error('empty image');
          const canvas = document.createElement('canvas');
          canvas.width = PROFILE_PHOTO_PX;
          canvas.height = PROFILE_PHOTO_PX;
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('no canvas');
          const side = Math.min(sw, sh);
          ctx.drawImage(img, (sw - side) / 2, (sh - side) / 2, side, side, 0, 0, PROFILE_PHOTO_PX, PROFILE_PHOTO_PX);
          let dataUrl = '';
          try { dataUrl = canvas.toDataURL('image/webp', 0.82); } catch (e) { dataUrl = ''; }
          if (!/^data:image\/webp;base64,/.test(dataUrl)) dataUrl = canvas.toDataURL('image/jpeg', 0.84);
          if (!/^data:image\/(png|jpeg|webp);base64,/.test(dataUrl) || dataUrl.length > PROFILE_PHOTO_MAX_CHARS) {
            reject(new Error(PROFILE_EDIT_ERROR_LARGE));
            return;
          }
          resolve(dataUrl);
        } catch (e) {
          reject(new Error(PROFILE_EDIT_ERROR_READ));
        }
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}

function saveProfileEditSheet() {
  if (profileEditDraft.saving) return;
  const nameInput = $('sb-prof-edit-name');
  const rawName = String(nameInput ? nameInput.value : profileEditDraft.name || '');
  let saved = null;
  profileEditDraft.saving = true;
  try {
    saved = saveLocalProfile({ name: rawName.replace(/\s+/g, ' ').trim(), photo: profileEditDraft.photo });
  } catch (e) {
    profileEditDraft.saving = false;
    setProfileEditError(PROFILE_EDIT_ERROR_SAVE);
    return;
  }
  profileEditDraft.saving = false;
  profileEditDraft.name = saved.name;
  profileEditDraft.photo = saved.photo;
  closeProfileEditSheet();
  syncProfileIdentitySurfaces();
  showToastNotification(saved.name ? `Profile saved — ${saved.name}` : 'Profile saved');
}

function syncProfileIdentitySurfaces() {
  const identity = getProfileIdentity();
  const dropdownName = $('dropdown-user-name');
  if (dropdownName) dropdownName.textContent = identity.displayName || 'Guest Listener';
  setAvatarImage($('dropdown-avatar'), identity.avatar);
  updateDockPopoverUser();
  updateMobileMasthead();
}

function initProfileEditSheet() {
  const sheet = $('profile-edit-sheet');
  if (!sheet || sheet.dataset.profileBound === '1') return;
  sheet.dataset.profileBound = '1';
  sheet.querySelectorAll('[data-profile-edit-dismiss]').forEach((el) => {
    el.addEventListener('click', () => closeProfileEditSheet());
  });
  $('sb-prof-edit-name')?.addEventListener('input', () => setProfileEditError(''));
  const fileInput = $('sb-prof-edit-photo-input');
  $('sb-prof-edit-choose-photo')?.addEventListener('click', () => {
    setProfileEditError('');
    fileInput?.click();
  });
  fileInput?.addEventListener('change', () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    setProfileEditError('');
    processProfilePhotoFile(file)
      .then((dataUrl) => {
        profileEditDraft.photo = dataUrl;
        syncProfileEditPreview();
      })
      .catch((err) => {
        setProfileEditError(err && err.message ? err.message : PROFILE_EDIT_ERROR_READ);
      })
      .then(() => {
        try { fileInput.value = ''; } catch (e) { /* ignore */ }
      });
  });
  $('sb-prof-edit-remove-photo')?.addEventListener('click', () => {
    profileEditDraft.photo = '';
    setProfileEditError('');
    syncProfileEditPreview();
  });
  $('sb-prof-edit-cancel')?.addEventListener('click', () => closeProfileEditSheet());
  $('sb-prof-edit-save')?.addEventListener('click', () => saveProfileEditSheet());
  sheet.addEventListener('keydown', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (e.key === 'Enter' && target && target.id === 'sb-prof-edit-name') {
      e.preventDefault();
      saveProfileEditSheet();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (sheet.classList.contains('hidden')) return;
    e.preventDefault();
    e.stopPropagation();
    closeProfileEditSheet();
  }, true);
}

// ============================================================================
// Device Control: nearby Bluetooth discovery, pairing, and playback routing
// ============================================================================
const bluetoothUi = {
  state: null,
  loading: false,
  refreshing: false,
  busy: false,
  error: '',
  notice: '',
  pollTimer: null,
  listenersBound: false
};
const BLUETOOTH_MAC_PATTERN = /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/;

function getBluetoothDevicesPlugin() {
  const cap = window.Capacitor;
  if (!cap || typeof cap.isNativePlatform !== 'function' || !cap.isNativePlatform()) return null;
  const plugin = cap.Plugins && cap.Plugins.BluetoothDevices;
  if (!plugin || typeof plugin.getState !== 'function' || typeof plugin.startDiscovery !== 'function') return null;
  return plugin;
}

function normalizeBluetoothDevice(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const address = raw.address !== undefined && raw.address !== null ? String(raw.address).trim().toUpperCase() : '';
  if (!address) return null;
  const bondState = raw.bondState === 'bonded' || raw.bondState === 'bonding' ? raw.bondState : (raw.bonded ? 'bonded' : 'none');
  const device = {
    address,
    name: raw.name !== undefined && raw.name !== null && String(raw.name).trim() !== '' ? String(raw.name).trim() : '',
    type: Number.isFinite(Number(raw.type)) ? Number(raw.type) : 0,
    bondState,
    bonded: raw.bonded === true || bondState === 'bonded',
    connected: raw.connected === true
  };
  if (Number.isFinite(Number(raw.rssi))) device.rssi = Number(raw.rssi);
  return device;
}

function normalizeBluetoothDeviceList(list) {
  const out = [];
  const seen = new Set();
  (Array.isArray(list) ? list : []).forEach((raw) => {
    const device = normalizeBluetoothDevice(raw);
    if (!device || seen.has(device.address)) return;
    seen.add(device.address);
    out.push(device);
  });
  return out;
}

function normalizeBluetoothState(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const perms = src.permissions && typeof src.permissions === 'object' ? src.permissions : {};
  const permissions = {
    scan: perms.scan === true,
    connect: perms.connect === true,
    location: perms.location === true
  };
  permissions.all = permissions.scan && permissions.connect && permissions.location;
  return {
    supported: src.supported === true,
    enabled: src.enabled === true,
    discovering: src.discovering === true,
    permissions,
    bonded: normalizeBluetoothDeviceList(src.bonded),
    discovered: normalizeBluetoothDeviceList(src.discovered),
    connectedDevice: normalizeBluetoothDevice(src.connectedDevice),
    needsLocationServices: src.needsLocationServices === true,
    legacyLocationPermission: src.legacyLocationPermission === true
  };
}

function bluetoothErrorMessage(err) {
  const code = err && err.code ? String(err.code) : '';
  const fallback = err && err.message ? String(err.message) : 'Bluetooth request failed.';
  switch (code) {
    case 'PERMISSION_REQUIRED':
      return 'Bluetooth permission is required. Tap Allow Bluetooth Access, then try again.';
    case 'BLUETOOTH_DISABLED':
      return 'Bluetooth is turned off. Turn it on in system settings, then refresh.';
    case 'UNSUPPORTED':
      return 'This device does not report Bluetooth support.';
    case 'INVALID_ADDRESS':
      return 'That Bluetooth device address is not valid.';
    case 'PAIR_FAILED':
      return 'Could not start pairing with that device. Make sure it is nearby and discoverable.';
    case 'SCAN_FAILED':
      return 'Could not start Bluetooth scanning. Check Bluetooth permissions and try again.';
    case 'SETTINGS_UNAVAILABLE':
      return 'Could not open system Bluetooth settings on this device.';
    default:
      return fallback;
  }
}

function isBluetoothModalOpen() {
  const modal = $('bluetooth-modal');
  return !!(modal && !modal.classList.contains('hidden'));
}

function mergeBluetoothDiscovered(list) {
  if (!bluetoothUi.state) return;
  const existing = bluetoothUi.state.discovered.slice();
  const byAddress = new Map(existing.map((d) => [d.address, d]));
  normalizeBluetoothDeviceList(list).forEach((device) => {
    const prev = byAddress.get(device.address);
    if (prev) {
      byAddress.set(device.address, {
        ...prev,
        ...device,
        name: device.name || prev.name,
        bonded: prev.bonded || device.bonded,
        bondState: device.bondState !== 'none' ? device.bondState : prev.bondState
      });
    } else {
      byAddress.set(device.address, device);
    }
  });
  bluetoothUi.state.discovered = Array.from(byAddress.values());
}

function bindBluetoothListeners() {
  if (bluetoothUi.listenersBound) return;
  const plugin = getBluetoothDevicesPlugin();
  if (!plugin || typeof plugin.addListener !== 'function') return;
  bluetoothUi.listenersBound = true;

  try {
    plugin.addListener('deviceFound', (data) => {
      if (!data) return;
      mergeBluetoothDiscovered([data]);
      if (isBluetoothModalOpen()) renderBluetoothModal();
    });
    plugin.addListener('discoveryUpdate', (data) => {
      if (!bluetoothUi.state) return;
      bluetoothUi.state.discovering = !!(data && data.discovering);
      if (data && Array.isArray(data.devices)) mergeBluetoothDiscovered(data.devices);
      if (isBluetoothModalOpen()) renderBluetoothModal();
    });
    plugin.addListener('discoveryFinished', (data) => {
      if (bluetoothUi.state) {
        bluetoothUi.state.discovering = false;
        if (data && Array.isArray(data.devices)) mergeBluetoothDiscovered(data.devices);
      }
      if (isBluetoothModalOpen()) {
        const count = bluetoothUi.state ? bluetoothUi.state.discovered.length : 0;
        bluetoothUi.notice = count > 0
          ? `Scan finished — ${count} nearby ${count === 1 ? 'device' : 'devices'} found.`
          : 'Scan finished — no nearby devices found yet. Make sure your device is in pairing mode.';
        renderBluetoothModal();
      }
    });
    plugin.addListener('bondStateChanged', (data) => {
      if (!data) return;
      const device = normalizeBluetoothDevice(data);
      const label = device && device.name ? device.name : (device && device.address ? device.address : 'device');
      if (data.bondState === 'bonded') {
        bluetoothUi.notice = `Paired with ${label}. Open Bluetooth settings to connect it, then come back and tap Play on Device.`;
        showToastNotification(`Paired with ${label}`);
      } else if (data.bondState === 'bonding') {
        bluetoothUi.notice = `Pairing with ${label}… Confirm the pairing prompt on both devices.`;
      } else if (data.previousBondState === 'bonding') {
        bluetoothUi.notice = `Pairing with ${label} did not complete. Try again from the device list.`;
      }
      refreshBluetoothState({ silent: true });
    });
    plugin.addListener('adapterStateChanged', (data) => {
      const enabled = !!(data && data.enabled);
      bluetoothUi.notice = enabled ? 'Bluetooth is on.' : 'Bluetooth was turned off.';
      if (!enabled && bluetoothUi.state) bluetoothUi.state.discovered = [];
      refreshBluetoothState({ silent: true });
    });
  } catch (e) {
    console.warn('[Bluetooth] Listener setup warning:', e);
  }
}

async function refreshBluetoothState({ silent = false } = {}) {
  const plugin = getBluetoothDevicesPlugin();
  if (!plugin) {
    bluetoothUi.state = null;
    bluetoothUi.error = '';
    if (isBluetoothModalOpen()) renderBluetoothModal();
    return null;
  }
  if (bluetoothUi.refreshing) return bluetoothUi.state;
  bluetoothUi.refreshing = true;
  if (!silent && !bluetoothUi.state) {
    bluetoothUi.loading = true;
    if (isBluetoothModalOpen()) renderBluetoothModal();
  }
  const previousJson = bluetoothUi.state ? JSON.stringify(bluetoothUi.state) : '';
  try {
    const raw = await plugin.getState();
    const next = normalizeBluetoothState(raw);
    const changed = JSON.stringify(next) !== previousJson;
    bluetoothUi.state = next;
    bluetoothUi.error = '';
    bluetoothUi.loading = false;
    if (isBluetoothModalOpen() && changed) renderBluetoothModal();
    else if (isBluetoothModalOpen() && !silent) renderBluetoothModal();
  } catch (err) {
    bluetoothUi.loading = false;
    if (!silent) bluetoothUi.error = bluetoothErrorMessage(err);
    if (isBluetoothModalOpen()) renderBluetoothModal();
  } finally {
    bluetoothUi.refreshing = false;
  }
  return bluetoothUi.state;
}

async function handleBluetoothPermissionRequest() {
  const plugin = getBluetoothDevicesPlugin();
  if (!plugin || typeof plugin.requestPermissions !== 'function') {
    bluetoothUi.error = 'Bluetooth permissions are unavailable on this platform.';
    return false;
  }
  bluetoothUi.busy = true;
  bluetoothUi.error = '';
  renderBluetoothModal();
  try {
    const raw = await plugin.requestPermissions();
    bluetoothUi.state = normalizeBluetoothState(raw);
    if (bluetoothUi.state.permissions.all) {
      bluetoothUi.notice = 'Bluetooth access granted. Tap Scan for Devices to look for nearby devices.';
    } else if (bluetoothUi.state.supported && !bluetoothUi.state.enabled) {
      bluetoothUi.notice = 'Bluetooth is off. Turn it on in system settings, then refresh.';
    } else {
      bluetoothUi.error = 'Bluetooth permission is still denied. Allow Nearby devices (or Location on Android 11 and older) in system settings.';
    }
    return bluetoothUi.state.permissions.all;
  } catch (err) {
    bluetoothUi.error = bluetoothErrorMessage(err);
    return false;
  } finally {
    bluetoothUi.busy = false;
    renderBluetoothModal();
  }
}

async function startBluetoothScan() {
  const plugin = getBluetoothDevicesPlugin();
  if (!plugin || bluetoothUi.busy) return;
  if (!bluetoothUi.state || !bluetoothUi.state.permissions.all) {
    const granted = await handleBluetoothPermissionRequest();
    if (!granted) return;
  }
  bluetoothUi.busy = true;
  bluetoothUi.error = '';
  bluetoothUi.notice = '';
  renderBluetoothModal();
  try {
    const res = await plugin.startDiscovery();
    if (bluetoothUi.state) {
      bluetoothUi.state.discovering = !!(res && res.discovering !== false);
      bluetoothUi.state.discovered = normalizeBluetoothDeviceList(res && res.devices);
    }
    bluetoothUi.notice = 'Scanning for nearby Bluetooth devices… Keep your speaker or earbuds in pairing mode.';
  } catch (err) {
    bluetoothUi.error = bluetoothErrorMessage(err);
  } finally {
    bluetoothUi.busy = false;
    renderBluetoothModal();
  }
}

async function stopBluetoothScan() {
  const plugin = getBluetoothDevicesPlugin();
  if (!plugin || bluetoothUi.busy) return;
  bluetoothUi.busy = true;
  bluetoothUi.error = '';
  try {
    await plugin.stopDiscovery();
    if (bluetoothUi.state) bluetoothUi.state.discovering = false;
    bluetoothUi.notice = 'Bluetooth scan stopped.';
  } catch (err) {
    bluetoothUi.error = bluetoothErrorMessage(err);
  } finally {
    bluetoothUi.busy = false;
    renderBluetoothModal();
  }
}

async function pairBluetoothDevice(address) {
  const plugin = getBluetoothDevicesPlugin();
  const mac = String(address || '').trim().toUpperCase();
  if (!plugin || bluetoothUi.busy) return;
  if (!BLUETOOTH_MAC_PATTERN.test(mac)) {
    bluetoothUi.error = 'That Bluetooth device address is not valid.';
    renderBluetoothModal();
    return;
  }
  bluetoothUi.busy = true;
  bluetoothUi.error = '';
  const known = bluetoothUi.state
    ? bluetoothUi.state.discovered.concat(bluetoothUi.state.bonded).find((d) => d.address === mac)
    : null;
  const label = known && known.name ? known.name : mac;
  bluetoothUi.notice = `Starting pairing with ${label}…`;
  renderBluetoothModal();
  try {
    const res = await plugin.pairDevice({ address: mac });
    if (res && res.bonded) {
      bluetoothUi.notice = `Paired with ${label}. Open Bluetooth settings to connect it, then come back and tap Play on Device.`;
      showToastNotification(`Paired with ${label}`);
    } else {
      bluetoothUi.notice = `Pairing request sent to ${label}. Confirm the pairing prompt on both devices.`;
    }
    refreshBluetoothState({ silent: true });
  } catch (err) {
    bluetoothUi.error = bluetoothErrorMessage(err);
  } finally {
    bluetoothUi.busy = false;
    renderBluetoothModal();
  }
}

async function openBluetoothSystemSettings() {
  const plugin = getBluetoothDevicesPlugin();
  if (!plugin || typeof plugin.openBluetoothSettings !== 'function') {
    bluetoothUi.error = 'Bluetooth settings are unavailable on this platform.';
    renderBluetoothModal();
    return;
  }
  try {
    await plugin.openBluetoothSettings();
    bluetoothUi.notice = 'Connect to your device in Bluetooth settings, then return here and tap Play on Device.';
    renderBluetoothModal();
  } catch (err) {
    bluetoothUi.error = bluetoothErrorMessage(err);
    renderBluetoothModal();
  }
}

async function playOnBluetoothDevice() {
  const connected = bluetoothUi.state && bluetoothUi.state.connectedDevice;
  if (!connected) {
    bluetoothUi.notice = 'No Bluetooth audio device is connected yet. Open Bluetooth settings, connect your device, then come back and tap Play on Device.';
    renderBluetoothModal();
    return;
  }
  const label = connected.name || connected.address || 'Bluetooth device';
  try {
    if (state.isPlaying) {
      bluetoothUi.notice = `Already playing through ${label} (system audio output).`;
      showToastNotification(`Already playing on ${label}`);
      renderBluetoothModal();
      return;
    }
    if (state.currentTrack) {
      await resumePlayback('bluetooth_device');
    } else if (Array.isArray(state.featuredTracks) && state.featuredTracks.length > 0) {
      await playTrack(state.featuredTracks[0], { startRadio: false });
    } else if (typeof HERO_SLIDES !== 'undefined' && Array.isArray(HERO_SLIDES) && HERO_SLIDES[0]) {
      await playTrack(HERO_SLIDES[0], { startRadio: false });
    } else {
      bluetoothUi.error = 'No track is ready to play yet. Pick a song from Explore, then try again.';
      renderBluetoothModal();
      return;
    }
    showToastNotification(`Playing on ${label}`);
    closeBluetoothModal();
    if (typeof isMobileTabLayout === 'function' && isMobileTabLayout() && typeof showMobileNowPlayingTab === 'function') {
      showMobileNowPlayingTab();
    }
  } catch (err) {
    bluetoothUi.error = `Could not start playback: ${err && err.message ? err.message : 'unknown error'}`;
    renderBluetoothModal();
  }
}

function renderBluetoothDeviceRow(device, connectedDevice) {
  const isConnected = !!(connectedDevice && connectedDevice.address === device.address);
  const isBonding = device.bondState === 'bonding';
  const name = device.name || 'Unknown device';
  let actions = '';
  if (!isConnected) {
    if (!device.bonded) {
      actions = isBonding
        ? '<button type="button" class="sb-btn sb-btn-outline sb-bt-row-btn" disabled>Pairing…</button>'
        : `<button type="button" class="sb-btn sb-btn-outline sb-bt-row-btn" data-bt-action="pair" data-bt-address="${escapeHTML(device.address)}" ${bluetoothUi.busy ? 'disabled' : ''}>Pair</button>`;
    } else {
      actions = `<button type="button" class="sb-btn sb-btn-outline sb-bt-row-btn" data-bt-action="settings">Connect in Settings</button>`;
    }
  }
  const pills = [];
  if (isConnected) pills.push('<span class="sb-bt-pill sb-bt-pill-live">Connected</span>');
  if (device.bonded) pills.push('<span class="sb-bt-pill">Paired</span>');
  if (isBonding) pills.push('<span class="sb-bt-pill sb-bt-pill-warn">Pairing</span>');
  if (Number.isFinite(device.rssi)) pills.push(`<span class="sb-bt-pill sb-bt-pill-signal">${escapeHTML(String(device.rssi))} dBm</span>`);
  return `
    <div class="sb-bt-device-row${isConnected ? ' is-connected' : ''}">
      <div class="sb-bt-device-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="18" height="18">
          <polyline points="6.5 6.5 17.5 17.5 12 23 12 1 17.5 6.5 6.5 17.5"></polyline>
        </svg>
      </div>
      <div class="sb-bt-device-main">
        <span class="sb-bt-device-name">${escapeHTML(name)}</span>
        <span class="sb-bt-device-meta"><span class="sb-bt-device-address">${escapeHTML(device.address)}</span>${pills.join('')}</span>
      </div>
      ${actions ? `<div class="sb-bt-device-actions">${actions}</div>` : ''}
    </div>
  `;
}

function renderBluetoothModal() {
  const body = $('bluetooth-body');
  if (!body) return;
  const plugin = getBluetoothDevicesPlugin();
  if (!plugin) {
    body.innerHTML = `
      <div class="sb-bt-fallback">
        <span class="sb-sheet-kicker">ANDROID APP FEATURE</span>
        <h3 class="sb-sheet-subheading">Device Control lives in SongBuddy for Android</h3>
        <p class="sb-sheet-copy">Web browsers do not expose classic Bluetooth audio devices (speakers, earbuds, car kits), so nearby-device scanning and pairing require the SongBuddy Android app with the built-in Bluetooth bridge.</p>
        <p class="sb-bt-tip">On Android, open <strong>Profile → Device Control</strong> to grant Nearby devices permission, scan for devices, pair them in-app, connect in Bluetooth settings, and start playback on the connected device.</p>
      </div>
    `;
    return;
  }
  if (!bluetoothUi.state) {
    body.innerHTML = `
      <div class="sb-sheet-loading">
        <span class="sb-spinner" aria-hidden="true"></span>
        <span>${bluetoothUi.error ? escapeHTML(bluetoothUi.error) : 'Checking Bluetooth status…'}</span>
      </div>
    `;
    return;
  }

  const st = bluetoothUi.state;
  const connected = st.connectedDevice;
  const notices = [];
  if (bluetoothUi.error) notices.push(`<div class="sb-sheet-notice sb-sheet-notice-error" role="alert">${escapeHTML(bluetoothUi.error)}</div>`);
  if (bluetoothUi.notice) notices.push(`<div class="sb-sheet-notice" role="status">${escapeHTML(bluetoothUi.notice)}</div>`);

  let statusHtml = '';
  if (!st.supported) {
    statusHtml = `
      <div class="sb-bt-status-card sb-bt-status-warn">
        <div class="sb-bt-status-copy">
          <strong>Bluetooth not supported</strong>
          <span>This device does not expose a Bluetooth adapter to Android apps.</span>
        </div>
      </div>
    `;
  } else if (!st.permissions.all) {
    // Permission first: on Android 12+ adapter.isEnabled() cannot be read
    // before BLUETOOTH_CONNECT is granted, so `enabled: false` there means
    // "unknown", not "Bluetooth is turned off".
    const usesLegacyLocation = st.legacyLocationPermission;
    statusHtml = `
      <div class="sb-bt-permission-card">
        <div class="sb-bt-status-copy">
          <strong>Allow Bluetooth access</strong>
          <span>${usesLegacyLocation
            ? 'This Android version uses Location permission (and Location services) to discover nearby Bluetooth devices.'
            : 'Android 12 and newer asks for Nearby devices permission to scan for and pair with Bluetooth audio devices.'}</span>
          ${st.needsLocationServices ? '<span class="sb-bt-permission-warning">Location services are off. Turn them on in Android settings so nearby devices can be discovered on this Android version.</span>' : ''}
        </div>
        <button type="button" class="sb-btn sb-btn-primary" data-bt-action="grant" ${bluetoothUi.busy ? 'disabled' : ''}>${bluetoothUi.busy ? 'Requesting…' : 'Allow Bluetooth Access'}</button>
      </div>
    `;
  } else if (!st.enabled) {
    statusHtml = `
      <div class="sb-bt-status-card sb-bt-status-warn">
        <div class="sb-bt-status-copy">
          <strong>Bluetooth is turned off</strong>
          <span>Turn Bluetooth on in system settings, then refresh this panel.</span>
        </div>
        <button type="button" class="sb-btn sb-btn-outline" data-bt-action="settings">Open Bluetooth Settings</button>
      </div>
    `;
  }

  const connectedHtml = st.supported && st.enabled ? `
    <section class="sb-bt-section" aria-labelledby="bt-connected-heading">
      <h3 class="sb-bt-section-title" id="bt-connected-heading">Audio output</h3>
      ${connected ? `
        <div class="sb-bt-connected-card">
          <div class="sb-bt-connected-copy">
            <span class="sb-bt-connected-kicker">CONNECTED VIA BLUETOOTH</span>
            <strong class="sb-bt-connected-name">${escapeHTML(connected.name || 'Bluetooth audio device')}</strong>
            <span class="sb-bt-connected-meta">${escapeHTML(connected.address)} · Android routes media audio here automatically</span>
          </div>
          <button type="button" class="sb-btn sb-btn-primary sb-bt-play-btn" data-bt-action="play">
            <svg viewBox="0 0 24 24" fill="currentColor" width="15" height="15" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>
            <span>Play on Device</span>
          </button>
        </div>
      ` : `
        <div class="sb-bt-status-card">
          <div class="sb-bt-status-copy">
            <strong>No Bluetooth audio device connected</strong>
            <span>Pair below, then connect your device in Bluetooth settings. Once connected, return here and tap Play on Device.</span>
          </div>
          <button type="button" class="sb-btn sb-btn-outline" data-bt-action="settings">Open Bluetooth Settings</button>
        </div>
      `}
    </section>
  ` : '';

  let devicesHtml = '';
  if (st.supported && st.enabled) {
    const byAddress = new Map();
    st.bonded.forEach((d) => byAddress.set(d.address, { ...d }));
    st.discovered.forEach((d) => {
      const prev = byAddress.get(d.address);
      byAddress.set(d.address, prev ? {
        ...prev,
        ...d,
        name: d.name || prev.name,
        bonded: prev.bonded || d.bonded,
        bondState: prev.bonded ? 'bonded' : d.bondState
      } : { ...d });
    });
    if (connected) {
      const prev = byAddress.get(connected.address);
      byAddress.set(connected.address, {
        ...(prev || connected),
        name: (prev && prev.name) || connected.name || '',
        bonded: true,
        connected: true
      });
    }
    const devices = Array.from(byAddress.values()).sort((a, b) => {
      const ac = connected && a.address === connected.address ? 1 : 0;
      const bc = connected && b.address === connected.address ? 1 : 0;
      if (ac !== bc) return bc - ac;
      if (a.bonded !== b.bonded) return a.bonded ? -1 : 1;
      return (a.name || '').localeCompare(b.name || '');
    });
    devicesHtml = `
      <section class="sb-bt-section" aria-labelledby="bt-devices-heading">
        <div class="sb-bt-section-head">
          <div>
            <h3 class="sb-bt-section-title" id="bt-devices-heading">Nearby &amp; paired devices</h3>
            <p class="sb-bt-section-sub">${st.discovering ? 'Scanning… Keep your device in pairing mode.' : 'Pair a nearby device in-app, then connect it in Bluetooth settings.'}</p>
          </div>
          <div class="sb-bt-scan-actions">
            ${st.discovering
              ? `<button type="button" class="sb-btn sb-btn-outline sb-bt-scan-btn" data-bt-action="stop-scan" ${bluetoothUi.busy ? 'disabled' : ''}><span class="sb-spinner sb-spinner-dark" aria-hidden="true"></span><span>Stop Scan</span></button>`
              : `<button type="button" class="sb-btn sb-btn-primary sb-bt-scan-btn" data-bt-action="scan" ${bluetoothUi.busy ? 'disabled' : ''}><span>${bluetoothUi.busy ? 'Working…' : 'Scan for Devices'}</span></button>`}
          </div>
        </div>
        ${devices.length > 0
          ? `<div class="sb-bt-device-list">${devices.map((d) => renderBluetoothDeviceRow(d, connected)).join('')}</div>`
          : '<div class="sb-bt-empty">No paired or nearby devices yet. Tap Scan for Devices while your speaker or earbuds are in pairing mode.</div>'}
      </section>
    `;
  }

  body.innerHTML = `
    ${notices.join('')}
    ${statusHtml}
    ${connectedHtml}
    ${devicesHtml}
    <div class="sb-bt-footer">
      <button type="button" class="sb-btn sb-btn-outline" data-bt-action="refresh" ${bluetoothUi.busy ? 'disabled' : ''}>Refresh Status</button>
      <button type="button" class="sb-btn sb-btn-outline" data-bt-action="settings">Bluetooth Settings</button>
    </div>
    <p class="sb-sheet-fineprint">SongBuddy uses public Android Bluetooth APIs. Pairing happens in-app; Android does not provide a public per-device A2DP connect call, so connection is completed in system Bluetooth settings and playback follows Android's media audio route.</p>
  `;
}

async function handleBluetoothAction(action, target) {
  switch (action) {
    case 'refresh':
      bluetoothUi.error = '';
      bluetoothUi.notice = '';
      await refreshBluetoothState();
      break;
    case 'grant':
      await handleBluetoothPermissionRequest();
      break;
    case 'scan':
      await startBluetoothScan();
      break;
    case 'stop-scan':
      await stopBluetoothScan();
      break;
    case 'pair':
      await pairBluetoothDevice(target && target.dataset ? target.dataset.btAddress : '');
      break;
    case 'settings':
      await openBluetoothSystemSettings();
      break;
    case 'play':
      await playOnBluetoothDevice();
      break;
    default:
      break;
  }
}

function stopBluetoothPolling() {
  if (bluetoothUi.pollTimer) {
    clearInterval(bluetoothUi.pollTimer);
    bluetoothUi.pollTimer = null;
  }
}

function startBluetoothPolling() {
  stopBluetoothPolling();
  bluetoothUi.pollTimer = setInterval(() => {
    if (!isBluetoothModalOpen() || document.hidden) return;
    refreshBluetoothState({ silent: true });
  }, 3000);
}

async function openBluetoothModal(triggerEl = null) {
  const modal = $('bluetooth-modal');
  if (!modal) return;
  bluetoothUi.error = '';
  bluetoothUi.notice = '';
  bindBluetoothListeners();
  renderBluetoothModal();
  openAccessibleModal(modal, $('btn-close-bluetooth'), triggerEl || $('btn-menu-bluetooth') || $('dock-action-bluetooth'));
  await refreshBluetoothState();
  if (isBluetoothModalOpen()) {
    renderBluetoothModal();
    startBluetoothPolling();
  }
}

function closeBluetoothModal() {
  const modal = $('bluetooth-modal');
  if (modal) closeAccessibleModal(modal);
  stopBluetoothPolling();
  const plugin = getBluetoothDevicesPlugin();
  if (plugin && typeof plugin.stopDiscovery === 'function') {
    Promise.resolve(plugin.stopDiscovery()).then(() => {
      if (bluetoothUi.state) bluetoothUi.state.discovering = false;
    }).catch(() => {});
  }
}

function initBluetoothFeature() {
  bindBluetoothListeners();
  $('btn-menu-bluetooth')?.addEventListener('click', () => {
    closeUserDropdown();
    openBluetoothModal($('user-profile-pill'));
  });
  $('dock-action-bluetooth')?.addEventListener('click', () => {
    toggleDockUserPopover(true);
    openBluetoothModal($('dock-btn-user'));
  });
  $('btn-close-bluetooth')?.addEventListener('click', closeBluetoothModal);
  $('bluetooth-modal-backdrop')?.addEventListener('click', closeBluetoothModal);
  const body = $('bluetooth-body');
  body?.addEventListener('click', (e) => {
    const btn = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-bt-action]') : null;
    if (!btn || btn.disabled) return;
    const action = btn.dataset.btAction;
    const currentBody = $('bluetooth-body');
    if (action === 'refresh' || action === 'grant' || action === 'scan' || action === 'stop-scan' || action === 'pair' || action === 'settings' || action === 'play') {
      if (currentBody && currentBody.contains(btn)) {
        Promise.resolve(handleBluetoothAction(action, btn)).catch((err) => {
          bluetoothUi.error = bluetoothErrorMessage(err);
          renderBluetoothModal();
        });
      }
    }
  });
  document.addEventListener('keydown', (e) => {
    const modal = $('bluetooth-modal');
    if (!modal || modal.classList.contains('hidden')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeBluetoothModal();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && isBluetoothModalOpen()) {
      refreshBluetoothState({ silent: true });
    }
  });
  window.addEventListener('focus', () => {
    if (isBluetoothModalOpen()) refreshBluetoothState({ silent: true });
  });
}

// ============================================================================
// App Updates: sideloaded Android update check, verified download + install UI
// ============================================================================
const MAX_UPDATE_APK_BYTES = 300 * 1024 * 1024;
const DEFAULT_HOSTED_BASE = 'https://songbuddy-swart.vercel.app';

const appUpdateUi = {
  installed: null,
  manifest: null,
  manifestUrl: '',
  checked: false,
  checking: false,
  error: '',
  info: '',
  available: false,
  downloading: false,
  phase: '',
  downloaded: 0,
  total: 0,
  percent: 0,
  installPermissionNeeded: false,
  listenersBound: false
};
let appUpdateCheckSeq = 0;
let appUpdateCheckController = null;

function getAppUpdatePlugin() {
  const cap = window.Capacitor;
  if (!cap || typeof cap.isNativePlatform !== 'function' || !cap.isNativePlatform()) return null;
  const plugin = cap.Plugins && cap.Plugins.AppUpdate;
  if (!plugin || typeof plugin.getInfo !== 'function' || typeof plugin.downloadAndInstall !== 'function') return null;
  return plugin;
}

function isAppUpdateModalOpen() {
  const modal = $('app-update-modal');
  return !!(modal && !modal.classList.contains('hidden'));
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = n / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const rounded = value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} ${units[unitIndex]}`;
}

function compareVersionStrings(a, b) {
  const parse = (v) => String(v === null || v === undefined ? '' : v)
    .trim()
    .replace(/^v/i, '')
    .split(/[^0-9]+/)
    .filter((part) => part !== '')
    .map((part) => Number(part))
    .filter((num) => Number.isFinite(num));
  const left = parse(a);
  const right = parse(b);
  if (left.length === 0 && right.length === 0) return 0;
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i++) {
    const l = i < left.length ? left[i] : 0;
    const r = i < right.length ? right[i] : 0;
    if (l > r) return 1;
    if (l < r) return -1;
  }
  return 0;
}

function isLoopbackOrLanUpdateHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host === '::1' || host === '127.0.0.1' || host.startsWith('127.')) return true;
  if (host.startsWith('10.') || host.startsWith('192.168.')) return true;
  if (host.startsWith('172.')) {
    const second = Number(host.split('.')[1]);
    return Number.isInteger(second) && second >= 16 && second <= 31;
  }
  return false;
}

function isAllowedUpdateUrl(urlString) {
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch (e) {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol === 'https:') return true;
  if (parsed.protocol === 'http:') return isLoopbackOrLanUpdateHost(parsed.hostname);
  return false;
}

function resolveUpdateUrl(raw, baseUrl) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^https?:/i.test(trimmed)) return '';
  try {
    const base = baseUrl && typeof baseUrl === 'string' ? baseUrl : window.location.href;
    const resolved = new URL(trimmed, base);
    if (resolved.username || resolved.password) return '';
    if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return '';
    return resolved.href;
  } catch (e) {
    return '';
  }
}

function parseAppUpdateManifest(raw, baseUrl) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Update manifest is not a valid JSON object.');
  }
  if (raw.schemaVersion !== 1) {
    throw new Error('Unsupported update manifest schema.');
  }
  const enabled = raw.enabled === true;
  const versionCode = Number(raw.versionCode);
  if (!Number.isInteger(versionCode) || versionCode <= 0) {
    throw new Error('Update manifest has an invalid versionCode.');
  }
  const versionName = typeof raw.versionName === 'string' ? raw.versionName.trim() : '';
  if (!versionName || versionName.length > 64) {
    throw new Error('Update manifest has an invalid versionName.');
  }
  const sha256 = typeof raw.sha256 === 'string' ? raw.sha256.trim().toLowerCase() : '';
  if (sha256 && !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error('Update manifest has an invalid SHA-256 checksum.');
  }
  const rawSize = raw.sizeBytes === undefined || raw.sizeBytes === null ? 0 : Number(raw.sizeBytes);
  if (!Number.isFinite(rawSize) || !Number.isInteger(rawSize) || rawSize < 0 || rawSize > MAX_UPDATE_APK_BYTES) {
    throw new Error('Update manifest has an invalid APK size.');
  }
  const rawApkUrl = typeof raw.apkUrl === 'string' ? raw.apkUrl.trim() : '';
  const apkUrl = rawApkUrl ? resolveUpdateUrl(rawApkUrl, baseUrl) : '';
  if (rawApkUrl && !apkUrl) {
    throw new Error('Update manifest has an invalid APK URL.');
  }
  if (apkUrl && !isAllowedUpdateUrl(apkUrl)) {
    throw new Error('Update APK URL must use HTTPS.');
  }
  if (enabled) {
    if (!apkUrl) throw new Error('Update manifest is enabled but has no APK URL.');
    if (!sha256) throw new Error('Update manifest is enabled but has no SHA-256 checksum.');
    if (rawSize <= 0) throw new Error('Update manifest is enabled but has no APK size.');
  }
  const publishedAt = typeof raw.publishedAt === 'string' ? raw.publishedAt.trim().slice(0, 64) : '';
  const releaseNotes = typeof raw.releaseNotes === 'string' ? raw.releaseNotes.trim().slice(0, 4000) : '';
  return {
    schemaVersion: 1,
    enabled,
    versionCode,
    versionName,
    apkUrl,
    sha256,
    sizeBytes: rawSize,
    publishedAt,
    releaseNotes
  };
}

function getAppUpdateManifestCandidates() {
  const override = typeof window.__sbUpdateManifestUrl === 'string' ? window.__sbUpdateManifestUrl.trim() : '';
  if (override) return [override];
  const candidates = [];
  const api = window.songBuddyApi;
  const hostedBase = ((api && api.hostedBase) || DEFAULT_HOSTED_BASE).replace(/\/+$/, '');
  const hostedUrl = `${hostedBase}/app-update.json`;
  candidates.push(hostedUrl);
  const activeBase = api && typeof api.baseUrl === 'string' ? api.baseUrl.replace(/\/+$/, '') : '';
  if (activeBase) {
    const baseManifest = `${activeBase}/app-update.json`;
    if (!candidates.includes(baseManifest)) candidates.push(baseManifest);
  }
  try {
    const sameOrigin = new URL('app-update.json', window.location.href).href;
    if (!candidates.includes(sameOrigin)) candidates.push(sameOrigin);
  } catch (e) { /* ignore URL resolution issues */ }
  return candidates;
}

async function fetchUpdateManifestFrom(url, timeoutMs = 10000, externalSignal = null) {
  const target = String(url || '').trim();
  if (!target) throw new Error('Missing update manifest URL.');
  let parsedUrl;
  try {
    parsedUrl = new URL(target, window.location.href);
  } catch (e) {
    throw new Error('Update manifest URL is invalid.');
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    throw new Error('Update manifest URL must use HTTP or HTTPS.');
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new Error('Update manifest URL is invalid.');
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timedOut = false;
  const onExternalAbort = () => {
    try { if (controller) controller.abort(); } catch (e) { /* ignore */ }
  };
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = controller ? setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs) : null;
  try {
    if (externalSignal && externalSignal.aborted) {
      const aborted = new Error('Update check superseded.');
      aborted.code = 'ABORTED';
      throw aborted;
    }
    const response = await fetch(parsedUrl.href, {
      method: 'GET',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: controller ? controller.signal : undefined
    });
    if (!response.ok) throw new Error(`Update server returned HTTP ${response.status}.`);
    const text = await response.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      throw new Error('Update server returned invalid JSON.');
    }
    return parseAppUpdateManifest(data, response.url || parsedUrl.href);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      if (timedOut) throw new Error('Update check timed out.');
      const aborted = new Error('Update check superseded.');
      aborted.code = 'ABORTED';
      throw aborted;
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

async function readInstalledAppInfo() {
  const plugin = getAppUpdatePlugin();
  if (plugin) {
    try {
      const raw = await plugin.getInfo();
      return {
        native: true,
        versionCode: Number.isFinite(Number(raw && raw.versionCode)) ? Math.max(0, Math.floor(Number(raw.versionCode))) : 0,
        versionName: raw && raw.versionName ? String(raw.versionName) : '',
        packageName: raw && raw.packageName ? String(raw.packageName) : '',
        canRequestPackageInstalls: !!(raw && raw.canRequestPackageInstalls === true)
      };
    } catch (err) {
      console.warn('[AppUpdate] Could not read native installed info:', err);
    }
  }
  const build = typeof APP_BUILD !== 'undefined' ? APP_BUILD : (window.SONGBUDDY_BUILD || '0.0.0');
  return {
    native: false,
    versionCode: 0,
    versionName: String(build || '0.0.0'),
    packageName: '',
    canRequestPackageInstalls: false
  };
}

function isUpdateNewer(manifest, installed) {
  if (!manifest || !installed) return false;
  const installedCode = Number(installed.versionCode);
  const manifestCode = Number(manifest.versionCode);
  if (Number.isFinite(installedCode) && installedCode > 0 && Number.isFinite(manifestCode)) {
    return manifestCode > installedCode;
  }
  return compareVersionStrings(manifest.versionName, installed.versionName) > 0;
}

function hasValidUpdateDownload(manifest) {
  if (!manifest || manifest.enabled !== true) return false;
  if (!manifest.apkUrl || !isAllowedUpdateUrl(manifest.apkUrl)) return false;
  if (!/^[0-9a-f]{64}$/.test(String(manifest.sha256 || ''))) return false;
  const size = Number(manifest.sizeBytes);
  return Number.isFinite(size) && size > 0 && size <= MAX_UPDATE_APK_BYTES;
}

function appUpdateErrorMessage(err) {
  const message = err && err.message ? String(err.message) : 'Could not check for updates right now.';
  return message.length > 240 ? `${message.slice(0, 237)}…` : message;
}

function appUpdateDownloadError(err) {
  const code = err && err.code ? String(err.code) : '';
  switch (code) {
    case 'INSTALL_PERMISSION_REQUIRED':
      return 'Allow SongBuddy to install unknown apps first, then tap Download & Install again.';
    case 'INVALID_URL':
      return 'The update download URL is not allowed. Updates must use HTTPS (HTTP only for local development servers).';
    case 'INVALID_SHA256':
      return 'The update manifest checksum is missing or invalid.';
    case 'INVALID_SIZE':
      return 'The update size is missing or exceeds the 300 MB limit.';
    case 'BUSY':
      return 'An update download is already in progress.';
    case 'HTTP_ERROR':
      return err && err.httpStatus ? `Update server returned HTTP ${err.httpStatus}.` : 'Update server returned an error.';
    case 'SIZE_MISMATCH':
      return 'Downloaded update size did not match the published manifest. Nothing was installed.';
    case 'SHA256_MISMATCH':
      return 'Downloaded update failed checksum verification. Nothing was installed.';
    case 'INVALID_APK':
      return (err && err.message) ? String(err.message) : 'Downloaded file is not a valid SongBuddy update APK.';
    case 'STORAGE_ERROR':
      return 'Could not save the update file in the app cache.';
    case 'CANCELLED':
      return 'Update download was cancelled.';
    case 'INSTALL_FAILED':
      return 'Could not open the Android installer.';
    default:
      return (err && err.message) ? String(err.message) : 'Update download failed.';
  }
}

function updateAppUpdateBadges() {
  const available = appUpdateUi.available === true;
  ['badge-menu-updates', 'badge-dock-updates'].forEach((id) => {
    const badge = $(id);
    if (badge) badge.classList.toggle('hidden', !available);
  });
  const menuBtn = $('btn-menu-updates');
  if (menuBtn) menuBtn.classList.toggle('has-update', available);
  const dockBtn = $('dock-action-updates');
  if (dockBtn) dockBtn.classList.toggle('has-update', available);
  syncSettingsHubDynamic();
}

function appUpdatePhaseLabel() {
  switch (appUpdateUi.phase) {
    case 'starting': return 'Preparing download…';
    case 'downloading': return 'Downloading update…';
    case 'verifying': return 'Verifying SHA-256 checksum…';
    case 'installing': return 'Opening Android installer…';
    default: return appUpdateUi.downloading ? 'Downloading update…' : '';
  }
}

function updateAppUpdateProgressUi() {
  const fill = $('update-progress-fill');
  const track = $('update-progress-track');
  const label = $('update-progress-label');
  const percentEl = $('update-progress-percent');
  if (!fill || !track || !label || !percentEl) {
    if (isAppUpdateModalOpen() && (appUpdateUi.downloading || appUpdateUi.phase)) {
      renderAppUpdateModal();
    }
    return;
  }
  const pct = Math.max(0, Math.min(100, Math.round(Number(appUpdateUi.percent) || 0)));
  fill.style.width = `${pct}%`;
  track.setAttribute('aria-valuenow', String(pct));
  percentEl.textContent = `${pct}%`;
  label.textContent = appUpdatePhaseLabel();
  const bytesEl = document.querySelector('#update-progress .sb-update-progress-bytes');
  if (bytesEl && appUpdateUi.total > 0 && appUpdateUi.phase !== 'installing') {
    bytesEl.textContent = `${formatBytes(appUpdateUi.downloaded)} of ${formatBytes(appUpdateUi.total)}`;
  }
}

function bindAppUpdateListeners() {
  if (appUpdateUi.listenersBound) return;
  const plugin = getAppUpdatePlugin();
  if (!plugin || typeof plugin.addListener !== 'function') return;
  appUpdateUi.listenersBound = true;
  try {
    plugin.addListener('updateProgress', (data) => {
      if (!data) return;
      const phase = data.phase ? String(data.phase) : '';
      appUpdateUi.phase = phase;
      const downloaded = Number(data.downloaded);
      appUpdateUi.downloaded = Number.isFinite(downloaded) ? Math.max(0, downloaded) : 0;
      const total = Number(data.total);
      if (Number.isFinite(total) && total > 0) appUpdateUi.total = total;
      if (phase === 'verifying' || phase === 'installing') {
        appUpdateUi.percent = 100;
      } else {
        const reported = Number(data.percent);
        if (Number.isFinite(reported)) appUpdateUi.percent = Math.max(0, Math.min(100, reported));
        else if (appUpdateUi.total > 0) appUpdateUi.percent = Math.min(100, Math.round((appUpdateUi.downloaded / appUpdateUi.total) * 100));
      }
      if (phase === 'installing') {
        appUpdateUi.downloading = false;
        appUpdateUi.percent = 100;
        appUpdateUi.installPermissionNeeded = false;
        if (isAppUpdateModalOpen()) renderAppUpdateModal();
        else {
          showToastNotification('Update downloaded — continue in the Android installer.');
          updateAppUpdateProgressUi();
        }
        return;
      }
      updateAppUpdateProgressUi();
    });
    plugin.addListener('updateError', (data) => {
      const message = appUpdateDownloadError(data || {});
      appUpdateUi.downloading = false;
      appUpdateUi.phase = '';
      appUpdateUi.percent = 0;
      appUpdateUi.downloaded = 0;
      appUpdateUi.error = message;
      if (data && data.code === 'INSTALL_PERMISSION_REQUIRED') {
        appUpdateUi.installPermissionNeeded = true;
      }
      if (isAppUpdateModalOpen()) renderAppUpdateModal();
      showToastNotification(`Update failed: ${message}`);
    });
  } catch (err) {
    console.warn('[AppUpdate] Listener setup warning:', err);
  }
}

async function fetchAppUpdateManifest(signal = null) {
  const candidates = getAppUpdateManifestCandidates();
  const errors = [];
  for (let i = 0; i < candidates.length; i++) {
    if (signal && signal.aborted) {
      const aborted = new Error('Update check superseded.');
      aborted.code = 'ABORTED';
      throw aborted;
    }
    try {
      const manifest = await fetchUpdateManifestFrom(candidates[i], 10000, signal);
      appUpdateUi.manifestUrl = candidates[i];
      return manifest;
    } catch (err) {
      if (err && err.code === 'ABORTED') throw err;
      errors.push(err);
    }
  }
  throw errors[errors.length - 1] || new Error('Could not load update manifest.');
}

async function checkForAppUpdate({ manual = false } = {}) {
  if (appUpdateUi.checking && !manual) return;
  const runId = ++appUpdateCheckSeq;
  if (appUpdateCheckController) {
    try { appUpdateCheckController.abort(); } catch (e) { /* ignore */ }
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  appUpdateCheckController = controller;
  appUpdateUi.checking = true;
  if (manual) {
    appUpdateUi.error = '';
    appUpdateUi.info = '';
  }
  if (isAppUpdateModalOpen()) renderAppUpdateModal();
  try {
    const installed = await readInstalledAppInfo();
    if (runId !== appUpdateCheckSeq) return;
    appUpdateUi.installed = installed;
    const manifest = await fetchAppUpdateManifest(controller ? controller.signal : null);
    if (runId !== appUpdateCheckSeq) return;
    appUpdateUi.manifest = manifest;
    appUpdateUi.checked = true;
    const validDownload = hasValidUpdateDownload(manifest);
    const newer = isUpdateNewer(manifest, installed);
    appUpdateUi.available = !!(manifest.enabled && newer && validDownload);
    appUpdateUi.installPermissionNeeded = !!(installed.native && installed.canRequestPackageInstalls === false);
    if (manifest.enabled && newer && !validDownload) {
      appUpdateUi.error = 'Update manifest is enabled but its download details are incomplete.';
    } else if (manifest.enabled && !newer) {
      appUpdateUi.info = `You are running the latest published version (${installed.versionName || manifest.versionName}).`;
    } else if (!manifest.enabled) {
      appUpdateUi.info = 'No update has been published yet. You are on the latest build.';
    } else {
      appUpdateUi.info = `Version ${manifest.versionName} (build ${manifest.versionCode}) is available.`;
    }
    if (!manual) appUpdateUi.error = '';
    updateAppUpdateBadges();
    if (appUpdateUi.available && !manual) {
      const notifyKey = `sb_update_notified_${manifest.versionCode}`;
      let alreadyNotified = false;
      try {
        alreadyNotified = sessionStorage.getItem(notifyKey) === '1';
        if (!alreadyNotified) sessionStorage.setItem(notifyKey, '1');
      } catch (e) { /* ignore storage errors */ }
      if (!alreadyNotified) {
        showToastNotification(`Update ${manifest.versionName} available — open Profile → Check for Updates.`);
      }
    }
  } catch (err) {
    if (runId !== appUpdateCheckSeq) return;
    if (err && err.code === 'ABORTED') return;
    if (manual) {
      appUpdateUi.checked = true;
      appUpdateUi.manifest = null;
      appUpdateUi.available = false;
      appUpdateUi.error = appUpdateErrorMessage(err);
      appUpdateUi.info = '';
      updateAppUpdateBadges();
    } else {
      console.debug('[AppUpdate] Silent launch check failed:', err);
    }
  } finally {
    if (runId === appUpdateCheckSeq) {
      appUpdateUi.checking = false;
      appUpdateCheckController = null;
      if (isAppUpdateModalOpen()) renderAppUpdateModal();
    }
  }
}

async function refreshUpdateInstallPermission() {
  const plugin = getAppUpdatePlugin();
  if (!plugin) return;
  try {
    const info = await plugin.getInfo();
    const canInstall = info && info.canRequestPackageInstalls === true;
    const nextInstalled = {
      native: true,
      versionCode: Number.isFinite(Number(info && info.versionCode)) ? Math.max(0, Math.floor(Number(info.versionCode))) : 0,
      versionName: info && info.versionName ? String(info.versionName) : '',
      packageName: info && info.packageName ? String(info.packageName) : '',
      canRequestPackageInstalls: canInstall
    };
    appUpdateUi.installed = nextInstalled;
    const needed = !canInstall;
    if (appUpdateUi.installPermissionNeeded !== needed) {
      appUpdateUi.installPermissionNeeded = needed;
      if (isAppUpdateModalOpen()) renderAppUpdateModal();
    }
  } catch (err) {
    console.debug('[AppUpdate] Install permission refresh failed:', err);
  }
}

async function openAppUpdateInstallPermission() {
  const plugin = getAppUpdatePlugin();
  if (!plugin || typeof plugin.openInstallPermissionSettings !== 'function') {
    appUpdateUi.error = 'Install permission settings are only available in the SongBuddy Android app.';
    renderAppUpdateModal();
    return;
  }
  try {
    await plugin.openInstallPermissionSettings();
    appUpdateUi.installPermissionNeeded = true;
    appUpdateUi.info = 'Allow SongBuddy to install unknown apps in the system screen, then return and tap Download & Install.';
    renderAppUpdateModal();
  } catch (err) {
    appUpdateUi.error = appUpdateDownloadError(err);
    renderAppUpdateModal();
  }
}

async function startAppUpdateDownload() {
  const manifest = appUpdateUi.manifest;
  if (!appUpdateUi.available || !hasValidUpdateDownload(manifest)) {
    appUpdateUi.error = 'No verified update download is available right now. Check for updates again.';
    renderAppUpdateModal();
    return;
  }
  const plugin = getAppUpdatePlugin();
  if (!plugin) {
    try {
      const opened = window.open(manifest.apkUrl, '_blank', 'noopener,noreferrer');
      if (!opened) window.location.href = manifest.apkUrl;
      appUpdateUi.info = 'Opened the APK download link. Open it on your Android phone to install.';
    } catch (e) {
      appUpdateUi.error = 'Could not open the APK download link. Use the direct link above.';
    }
    renderAppUpdateModal();
    return;
  }
  if (appUpdateUi.downloading) return;
  appUpdateUi.error = '';
  const installed = appUpdateUi.installed || await readInstalledAppInfo();
  appUpdateUi.installed = installed;
  if (installed.native && installed.canRequestPackageInstalls === false) {
    appUpdateUi.installPermissionNeeded = true;
    appUpdateUi.info = 'Allow SongBuddy to install unknown apps first, then tap Download & Install again.';
    renderAppUpdateModal();
    try {
      await plugin.openInstallPermissionSettings();
    } catch (err) {
      appUpdateUi.error = appUpdateDownloadError(err);
      renderAppUpdateModal();
    }
    return;
  }
  appUpdateUi.downloading = true;
  appUpdateUi.phase = 'starting';
  appUpdateUi.downloaded = 0;
  appUpdateUi.total = Number(manifest.sizeBytes) || 0;
  appUpdateUi.percent = 0;
  appUpdateUi.info = '';
  renderAppUpdateModal();
  try {
    const res = await plugin.downloadAndInstall({
      url: manifest.apkUrl,
      sha256: manifest.sha256,
      sizeBytes: manifest.sizeBytes
    });
    if (res && res.started === false) {
      throw new Error('Update download did not start.');
    }
  } catch (err) {
    appUpdateUi.downloading = false;
    appUpdateUi.phase = '';
    appUpdateUi.percent = 0;
    appUpdateUi.error = appUpdateDownloadError(err);
    if (err && err.code === 'INSTALL_PERMISSION_REQUIRED') appUpdateUi.installPermissionNeeded = true;
    if (isAppUpdateModalOpen()) renderAppUpdateModal();
  }
}

function appUpdateStatusInfo() {
  if (appUpdateUi.checking) return { label: 'Checking…', className: 'is-checking' };
  if (appUpdateUi.error) return { label: appUpdateUi.available ? 'Update issue' : 'Check failed', className: 'is-error' };
  if (appUpdateUi.available) return { label: 'Update available', className: 'is-available' };
  if (appUpdateUi.manifest && appUpdateUi.manifest.enabled === false) return { label: 'No update published', className: 'is-current' };
  return { label: 'Up to date', className: 'is-current' };
}

function renderAppUpdateModal() {
  const body = $('update-body');
  if (!body) return;
  if (appUpdateUi.checking && !appUpdateUi.available) {
    body.innerHTML = `
      <div class="sb-sheet-loading">
        <span class="sb-spinner" aria-hidden="true"></span>
        <span>Checking for updates…</span>
      </div>
    `;
    return;
  }
  if (!appUpdateUi.checked && !appUpdateUi.available) {
    body.innerHTML = `
      <div class="sb-sheet-loading">
        <span class="sb-spinner" aria-hidden="true"></span>
        <span>Preparing update check…</span>
      </div>
    `;
    return;
  }

  const installed = appUpdateUi.installed || {
    native: false,
    versionCode: 0,
    versionName: typeof APP_BUILD !== 'undefined' ? APP_BUILD : '',
    packageName: '',
    canRequestPackageInstalls: false
  };
  const manifest = appUpdateUi.manifest;
  const plugin = getAppUpdatePlugin();
  const currentLabel = `v${installed.versionName || 'unknown'}${installed.versionCode ? ` (build ${installed.versionCode})` : ''}`;
  const status = appUpdateStatusInfo();
  const hasUpdate = appUpdateUi.available && manifest;
  const isDownloading = appUpdateUi.downloading;
  const isInstalling = appUpdateUi.phase === 'installing' && !isDownloading;
  const permissionNeeded = !!(hasUpdate && installed.native && appUpdateUi.installPermissionNeeded);

  const notices = [];
  if (appUpdateUi.error) {
    notices.push(`<div class="sb-sheet-notice sb-sheet-notice-error" role="alert">${escapeHTML(appUpdateUi.error)}</div>`);
  }
  if (appUpdateUi.info) {
    notices.push(`<div class="sb-sheet-notice" role="status">${escapeHTML(appUpdateUi.info)}</div>`);
  }

  const heroHtml = `
    <div class="sb-update-hero ${status.className}">
      <div class="sb-update-hero-copy">
        <span class="sb-sheet-kicker">CURRENT BUILD</span>
        <strong class="sb-update-current-version">${escapeHTML(currentLabel)}</strong>
        <span class="sb-update-hero-sub">${hasUpdate
          ? `Version ${escapeHTML(manifest.versionName)} is ready to download and install.`
          : 'SongBuddy checks for sideloaded Android updates without the Play Store.'}</span>
      </div>
      <span class="sb-update-status-pill ${escapeHTML(status.className)}">${escapeHTML(status.label)}</span>
    </div>
  `;

  let manifestHtml = '';
  if (manifest) {
    const latestLabel = `v${manifest.versionName} (build ${manifest.versionCode})`;
    const metaItems = [
      ['Current version', currentLabel],
      ['Latest version', latestLabel],
      ['Update size', manifest.sizeBytes > 0 ? formatBytes(manifest.sizeBytes) : '—'],
      ['Published', manifest.publishedAt || '—']
    ].map(([label, value]) => `
      <div class="sb-update-meta-item">
        <span class="sb-update-meta-label">${escapeHTML(label)}</span>
        <span class="sb-update-meta-value">${escapeHTML(value)}</span>
      </div>
    `).join('');
    manifestHtml = `
      <div class="sb-update-meta-grid">${metaItems}</div>
      ${manifest.releaseNotes ? `
        <section class="sb-update-notes" aria-labelledby="update-notes-heading">
          <h3 class="sb-update-notes-title" id="update-notes-heading">What's new</h3>
          <p class="sb-update-notes-copy">${escapeHTML(manifest.releaseNotes)}</p>
        </section>
      ` : ''}
    `;
  }

  let permissionHtml = '';
  if (permissionNeeded) {
    permissionHtml = `
      <div class="sb-bt-permission-card sb-update-permission-card">
        <div class="sb-bt-status-copy">
          <strong>Allow install permission</strong>
          <span>Android requires permission for SongBuddy to install updates downloaded outside the Play Store. Allow it, then return here and tap Download &amp; Install.</span>
        </div>
        <button type="button" class="sb-btn sb-btn-primary" data-update-action="permission">Allow Install Permission</button>
      </div>
    `;
  }

  let actionHtml = '';
  if (hasUpdate && manifest) {
    if (isInstalling) {
      actionHtml = `
        <div class="sb-update-progress" id="update-progress">
          <div class="sb-update-progress-track" id="update-progress-track" role="progressbar" aria-label="Update install" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100">
            <div class="sb-update-progress-fill" id="update-progress-fill" style="width:100%"></div>
          </div>
          <div class="sb-update-progress-meta">
            <span id="update-progress-label">Opening Android installer…</span>
            <span id="update-progress-percent">100%</span>
          </div>
        </div>
        <div class="sb-sheet-actions sb-update-actions">
          <button type="button" class="sb-btn sb-btn-primary" disabled>Installer Opened</button>
        </div>
      `;
    } else if (isDownloading || appUpdateUi.phase) {
      const pct = Math.max(0, Math.min(100, Math.round(Number(appUpdateUi.percent) || 0)));
      const phaseText = appUpdatePhaseLabel();
      const bytesLine = appUpdateUi.total > 0
        ? `${formatBytes(appUpdateUi.downloaded)} of ${formatBytes(appUpdateUi.total)}`
        : '';
      actionHtml = `
        <div class="sb-update-progress" id="update-progress">
          <div class="sb-update-progress-track" id="update-progress-track" role="progressbar" aria-label="Update download progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}">
            <div class="sb-update-progress-fill" id="update-progress-fill" style="width:${pct}%"></div>
          </div>
          <div class="sb-update-progress-meta">
            <span id="update-progress-label">${escapeHTML(phaseText)}</span>
            <span id="update-progress-percent">${pct}%</span>
          </div>
          ${bytesLine ? `<span class="sb-update-progress-bytes">${escapeHTML(bytesLine)}</span>` : ''}
        </div>
        <div class="sb-sheet-actions sb-update-actions">
          <button type="button" class="sb-btn sb-btn-primary" disabled>Downloading…</button>
        </div>
      `;
    } else if (plugin) {
      actionHtml = `
        <div class="sb-sheet-actions sb-update-actions">
          <button type="button" class="sb-btn sb-btn-outline" data-update-action="check">Check Again</button>
          <button type="button" class="sb-btn sb-btn-primary" data-update-action="download" ${permissionNeeded ? 'disabled' : ''}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
            <span>Download &amp; Install</span>
          </button>
        </div>
      `;
    } else {
      actionHtml = `
        <div class="sb-sheet-notice">In-app install is available in SongBuddy for Android. On the web you can download the APK below and open it on your Android phone.</div>
        <div class="sb-sheet-actions sb-update-actions">
          <button type="button" class="sb-btn sb-btn-outline" data-update-action="check">Check Again</button>
          <a class="sb-btn sb-btn-primary" href="${escapeHTML(manifest.apkUrl)}" target="_blank" rel="noopener noreferrer">Download APK</a>
        </div>
      `;
    }
    if (manifest.sha256) {
      actionHtml += `<p class="sb-sheet-fineprint">SHA-256: <code>${escapeHTML(manifest.sha256)}</code></p>`;
    }
  } else {
    actionHtml = `
      <div class="sb-sheet-actions sb-update-actions">
        <button type="button" class="sb-btn sb-btn-outline" data-update-action="check">Check Again</button>
      </div>
    `;
  }

  body.innerHTML = `
    ${heroHtml}
    ${notices.join('')}
    ${manifestHtml}
    ${permissionHtml}
    ${actionHtml}
    <p class="sb-sheet-fineprint">Updates are verified before install: SongBuddy checks the exact byte size, SHA-256 checksum, package name, and a higher version code before opening Android's installer.${installed.native ? '' : ' Web browsers cannot install APKs directly.'}</p>
  `;
}

async function openAppUpdateModal(triggerEl = null) {
  const modal = $('app-update-modal');
  if (!modal) return;
  bindAppUpdateListeners();
  openAccessibleModal(modal, $('btn-close-update'), triggerEl || $('btn-menu-updates') || $('dock-action-updates'));
  if (!appUpdateUi.downloading && appUpdateUi.phase !== 'installing') {
    renderAppUpdateModal();
    checkForAppUpdate({ manual: true });
  } else {
    renderAppUpdateModal();
  }
}

function closeAppUpdateModal() {
  const modal = $('app-update-modal');
  if (modal) closeAccessibleModal(modal);
}

function initAppUpdateFeature() {
  bindAppUpdateListeners();
  $('btn-menu-updates')?.addEventListener('click', () => {
    closeUserDropdown();
    openAppUpdateModal($('user-profile-pill'));
  });
  $('dock-action-updates')?.addEventListener('click', () => {
    toggleDockUserPopover(true);
    openAppUpdateModal($('dock-btn-user'));
  });
  $('btn-close-update')?.addEventListener('click', closeAppUpdateModal);
  $('app-update-modal-backdrop')?.addEventListener('click', closeAppUpdateModal);
  const body = $('update-body');
  body?.addEventListener('click', (e) => {
    const btn = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-update-action]') : null;
    if (!btn || btn.disabled) return;
    const action = btn.dataset.updateAction;
    const currentBody = $('update-body');
    if (!currentBody || !currentBody.contains(btn)) return;
    if (action === 'check') {
      checkForAppUpdate({ manual: true });
    } else if (action === 'download') {
      startAppUpdateDownload().catch((err) => {
        appUpdateUi.error = appUpdateDownloadError(err);
        if (isAppUpdateModalOpen()) renderAppUpdateModal();
      });
    } else if (action === 'permission') {
      openAppUpdateInstallPermission();
    }
  });
  document.addEventListener('keydown', (e) => {
    const modal = $('app-update-modal');
    if (!modal || modal.classList.contains('hidden')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeAppUpdateModal();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && isAppUpdateModalOpen()) refreshUpdateInstallPermission();
  });
  window.addEventListener('focus', () => {
    if (isAppUpdateModalOpen()) refreshUpdateInstallPermission();
  });

  const isNativeCap = !!(window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform());
  if (isNativeCap) {
    setTimeout(() => {
      if (!appUpdateUi.checked && !appUpdateUi.checking && !appUpdateUi.downloading) {
        checkForAppUpdate({ manual: false });
      }
    }, 1400);
  }
}

// ============================================================================
// Spotify APK-Inspired Upgrades: Sleep Timer, Smart Shuffle & Magic Link Auth
// ============================================================================
let _sleepTimerInterval = null;
let _sleepTimerRemainingSec = 0;
let _sleepTimerMode = 'off'; // 'off' | 'minutes' | 'end'
let _sleepTimerPreset = null; // chosen minute preset while its timer runs

function updateSleepTimerBadge() {
  const badge = $('sleep-timer-badge');
  const btn = $('btn-sleep-timer');
  let text = '';
  if (_sleepTimerMode === 'end') {
    text = 'End';
  } else if (_sleepTimerMode === 'minutes' && _sleepTimerRemainingSec > 0) {
    text = _sleepTimerRemainingSec < 60
      ? `${_sleepTimerRemainingSec}s`
      : `${Math.ceil(_sleepTimerRemainingSec / 60)}m`;
  }
  if (badge) badge.textContent = text;
  if (btn) {
    btn.classList.toggle('is-active', Boolean(text));
    const label = !text
      ? 'Sleep timer'
      : (text === 'End' ? 'Sleep timer: stops after this track' : `Sleep timer: ${text} remaining`);
    btn.setAttribute('aria-label', label);
  }
  syncSettingsHubSleepTimer();
}

function updateSleepTimerSheetUI() {
  const stateEl = $('sleep-timer-state');
  let checkedValue = '0';
  if (_sleepTimerMode === 'end') {
    checkedValue = 'end';
  } else if (_sleepTimerMode === 'minutes' && _sleepTimerRemainingSec > 0 && _sleepTimerPreset) {
    checkedValue = String(_sleepTimerPreset);
  }
  document.querySelectorAll('#sleep-timer-options [data-sleep-option]').forEach((opt) => {
    opt.setAttribute('aria-checked', opt.dataset.sleepOption === checkedValue ? 'true' : 'false');
  });
  if (!stateEl) return;
  if (_sleepTimerMode === 'end') {
    stateEl.textContent = 'Stops after this track ends — the next song will not start.';
  } else if (_sleepTimerMode === 'minutes' && _sleepTimerRemainingSec > 0) {
    const mins = Math.floor(_sleepTimerRemainingSec / 60);
    const secs = _sleepTimerRemainingSec % 60;
    stateEl.textContent = `Pauses playback in ${mins}:${String(secs).padStart(2, '0')}.`;
  } else {
    stateEl.textContent = 'Off — playback continues until you pause.';
  }
  syncSettingsHubSleepTimer();
}

function stopSleepTimerTicker() {
  if (_sleepTimerInterval) clearInterval(_sleepTimerInterval);
  _sleepTimerInterval = null;
}

function startSleepTimerTicker() {
  stopSleepTimerTicker();
  _sleepTimerInterval = setInterval(() => {
    if (_sleepTimerMode !== 'minutes') return;
    _sleepTimerRemainingSec -= 1;
    if (_sleepTimerRemainingSec <= 0) {
      _sleepTimerRemainingSec = 0;
      stopSleepTimerTicker();
      _sleepTimerMode = 'off';
      _sleepTimerPreset = null;
      updateSleepTimerBadge();
      updateSleepTimerSheetUI();
      pausePlayback('sleep');
      showToastNotification('Sleep timer ended — playback paused');
      return;
    }
    updateSleepTimerBadge();
    updateSleepTimerSheetUI();
  }, 1000);
}

function setSleepTimer(option) {
  const raw = String(option ?? '').trim().toLowerCase();
  stopSleepTimerTicker();
  if (raw === '' || raw === '0' || raw === 'off') {
    _sleepTimerMode = 'off';
    _sleepTimerRemainingSec = 0;
    _sleepTimerPreset = null;
    updateSleepTimerBadge();
    updateSleepTimerSheetUI();
    showToastNotification('Sleep timer off');
    return;
  }
  if (raw === 'end') {
    _sleepTimerMode = 'end';
    _sleepTimerRemainingSec = 0;
    _sleepTimerPreset = null;
    updateSleepTimerBadge();
    updateSleepTimerSheetUI();
    showToastNotification('Sleep timer: stops after this track');
    return;
  }
  const minutes = Math.round(Number(raw));
  if (!Number.isFinite(minutes) || minutes <= 0) {
    showToastNotification('Pick a sleep timer length');
    return;
  }
  _sleepTimerMode = 'minutes';
  _sleepTimerRemainingSec = minutes * 60;
  _sleepTimerPreset = minutes;
  updateSleepTimerBadge();
  updateSleepTimerSheetUI();
  showToastNotification(`Sleep timer set for ${minutes} minutes`);
  startSleepTimerTicker();
}

// Test hook: start a short countdown without waiting a full minute.
function setSleepTimerSeconds(sec) {
  const seconds = Math.max(0, Math.round(Number(sec) || 0));
  stopSleepTimerTicker();
  if (seconds <= 0) {
    _sleepTimerMode = 'off';
    _sleepTimerRemainingSec = 0;
    _sleepTimerPreset = null;
    updateSleepTimerBadge();
    updateSleepTimerSheetUI();
    return;
  }
  _sleepTimerMode = 'minutes';
  _sleepTimerRemainingSec = seconds;
  _sleepTimerPreset = null;
  updateSleepTimerBadge();
  updateSleepTimerSheetUI();
  startSleepTimerTicker();
}

function getSleepTimerState() {
  return {
    mode: _sleepTimerMode,
    remainingSec: _sleepTimerRemainingSec,
    active: _sleepTimerMode !== 'off',
    badge: $('sleep-timer-badge')?.textContent || ''
  };
}

function resetSleepTimerState() {
  stopSleepTimerTicker();
  _sleepTimerMode = 'off';
  _sleepTimerRemainingSec = 0;
  _sleepTimerPreset = null;
  updateSleepTimerBadge();
  updateSleepTimerSheetUI();
}

function consumeEndOfTrackSleepTimer() {
  if (_sleepTimerMode !== 'end') return false;
  stopSleepTimerTicker();
  _sleepTimerMode = 'off';
  _sleepTimerRemainingSec = 0;
  _sleepTimerPreset = null;
  updateSleepTimerBadge();
  updateSleepTimerSheetUI();
  pausePlayback('sleep');
  showToastNotification('Sleep timer ended — playback paused');
  return true;
}

function openSleepTimerSheet(triggerEl = null) {
  const sheet = $('sleep-timer-sheet');
  if (!sheet) return;
  toggleDockUserPopover(true);
  updateSleepTimerSheetUI();
  openAccessibleModal(sheet, $('btn-close-sleep-timer'), triggerEl || $('btn-sleep-timer'));
}

function closeSleepTimerSheet() {
  const sheet = $('sleep-timer-sheet');
  if (sheet) closeAccessibleModal(sheet);
}

function cycleSleepTimer() {
  openSleepTimerSheet();
}

async function runPlaylistSmartShuffle() {
  const pl = state.currentViewingPlaylist;
  if (!pl || !Array.isArray(pl.tracks) || pl.tracks.length === 0) {
    showToastNotification('Open a playlist with at least 1 song for Smart Shuffle');
    return;
  }
  const seedIds = pl.tracks.map(t => t.id).filter(Boolean).slice(0, 50);
  const seedArtists = Array.from(new Set(pl.tracks.map(t => t.artist).filter(Boolean))).slice(0, 20);
  showToastNotification('Smart Shuffle: mixing recommended tracks...');
  try {
    const resp = await fetch(apiUrl('/api/recommendations'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        history_ids: seedIds,
        liked_artists: seedArtists,
        recent_tracks: pl.tracks.slice(0, 20).map(t => ({
          id: typeof t.id === 'string' ? t.id.slice(0, 64) : undefined,
          title: typeof t.title === 'string' ? t.title.slice(0, 300) : undefined,
          artist: typeof t.artist === 'string' ? t.artist.slice(0, 200) : undefined
        })),
        facet: 'smart_shuffle',
        profile_id: getRecsProfileId()
      })
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const recs = await resp.json();
    if (Array.isArray(recs)) {
      recs.forEach(r => { if (r && r.id) recommendedTracksById.set(String(r.id), r); });
    }
    const combined = [...pl.tracks];
    if (Array.isArray(recs) && recs.length > 0) {
      recs.slice(0, 8).forEach((r, i) => {
        const insertAt = Math.min(combined.length, (i + 1) * 2);
        combined.splice(insertAt, 0, r);
      });
    }
    state.queue = combined.slice(1);
    if (typeof saveQueueToStorage === 'function') saveQueueToStorage();
    if (typeof updateQueueBadge === 'function') updateQueueBadge();
    if (typeof playTrack === 'function') playTrack(combined[0], { startRadio: true });
    showToastNotification(`Smart Shuffle active (${recs?.length || 0} recommended tracks mixed in)`);
  } catch (err) {
    showToastNotification('Smart Shuffle could not fetch recommendations right now');
  }
}

function initSpotifyFeatureUpgrades() {
  $('btn-sleep-timer')?.addEventListener('click', (e) => openSleepTimerSheet(e.currentTarget));
  $('btn-playlist-smart-shuffle')?.addEventListener('click', runPlaylistSmartShuffle);

  $('btn-magic-link')?.addEventListener('click', async () => {
    const emailVal = $('auth-input-email')?.value.trim();
    if (!emailVal) {
      showAuthAlert('Enter your email address above to receive a passwordless Magic Link.');
      return;
    }
    if (!window.SongBuddyCloud?.sendMagicLink) {
      showAuthAlert('Authentication service is still loading.');
      return;
    }
    hideAuthAlert();
    try {
      await window.SongBuddyCloud.sendMagicLink(emailVal);
      showAuthAlert(`Magic sign-in link sent to ${emailVal}. Check your inbox.`, 'success');
    } catch (err) {
      showAuthAlert(window.SongBuddyCloud.formatAuthError(err));
    }
  });

  window.SongBuddyCloud?.completeMagicLinkIfPresent?.().then((userData) => {
    if (userData) {
      loginUser(userData, true);
      hydrateFromCloud(userData);
    }
  }).catch(() => {});
}

// ============================================================================
// Player Surface (Step C): swipeable mobile pages, look settings, auto-hide,
// sleep timer sheet.
// ============================================================================
const PLAYER_UI_SETTINGS_KEY = 'songbuddy_player_ui_settings_v1';
const PLAYER_UI_DEFAULTS = Object.freeze({
  coverStyle: 'card',
  coverFade: 'medium',
  wholeCover: false,
  albumArtBesideLyrics: false,
  miniPlayer: 'full',
  autoHideControls: false,
  autoHideDelay: 5000
});
const PLAYER_UI_OPTIONS = {
  coverStyle: ['card', 'full'],
  coverFade: ['short', 'medium', 'long'],
  miniPlayer: ['full', 'compact']
};
const PLAYER_UI_COPY = {
  cover: {
    card: 'Artwork as a card above the controls.',
    full: 'Artwork fills the top and fades into the page.'
  },
  whole: 'Keeps the sides of a full screen cover; it ends above the title.',
  mini: {
    full: 'Cover, title, artist and lyric line while browsing.',
    compact: 'Just cover, title and play — leaves more room for browsing.'
  }
};

function normalizePlayerUiSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = Object.assign({}, PLAYER_UI_DEFAULTS);
  if (PLAYER_UI_OPTIONS.coverStyle.includes(src.coverStyle)) out.coverStyle = src.coverStyle;
  if (PLAYER_UI_OPTIONS.coverFade.includes(src.coverFade)) out.coverFade = src.coverFade;
  if (PLAYER_UI_OPTIONS.miniPlayer.includes(src.miniPlayer)) out.miniPlayer = src.miniPlayer;
  if (typeof src.wholeCover === 'boolean') out.wholeCover = src.wholeCover;
  if (typeof src.albumArtBesideLyrics === 'boolean') out.albumArtBesideLyrics = src.albumArtBesideLyrics;
  if (typeof src.autoHideControls === 'boolean') out.autoHideControls = src.autoHideControls;
  const delay = Number(src.autoHideDelay);
  if (Number.isFinite(delay)) out.autoHideDelay = Math.max(400, Math.min(60000, Math.round(delay)));
  return out;
}

function readLocalPlayerUiSettings() {
  try {
    const raw = localStorage.getItem(PLAYER_UI_SETTINGS_KEY);
    if (!raw) return Object.assign({}, PLAYER_UI_DEFAULTS);
    return normalizePlayerUiSettings(JSON.parse(raw));
  } catch (e) {
    return Object.assign({}, PLAYER_UI_DEFAULTS);
  }
}

let playerUiSettings = readLocalPlayerUiSettings();

function saveLocalPlayerUiSettings() {
  try {
    localStorage.setItem(PLAYER_UI_SETTINGS_KEY, JSON.stringify(playerUiSettings));
  } catch (e) { /* storage unavailable */ }
}

function getPlayerUiSettings() {
  return Object.assign({}, playerUiSettings);
}

function applyPlayerUiSettings(options = {}) {
  const s = playerUiSettings;
  const body = document.body;
  body.classList.toggle('sb-cover-full', s.coverStyle === 'full');
  ['short', 'medium', 'long'].forEach((fade) => {
    body.classList.toggle(`sb-cover-fade-${fade}`, s.coverFade === fade);
  });
  body.classList.toggle('sb-whole-cover', s.wholeCover);
  body.classList.toggle('sb-lyrics-art-beside', s.albumArtBesideLyrics);
  body.classList.toggle('sb-mini-compact', s.miniPlayer === 'compact');
  body.classList.toggle('sb-autohide-controls', s.autoHideControls);
  syncPlayerOptionsSheetUI();
  if (!options || options.reschedule !== false) schedulePlayerAutoHide();
}

function updatePlayerUiSettings(patch) {
  playerUiSettings = normalizePlayerUiSettings(Object.assign({}, playerUiSettings, patch || {}));
  saveLocalPlayerUiSettings();
  applyPlayerUiSettings();
  return getPlayerUiSettings();
}

// ---- Mobile player pager ---------------------------------------------------
const MOBILE_PLAYER_PAGES = ['now', 'queue', 'lyrics'];
let mobilePlayerPage = 'now';
let _playerAutoHideTimer = null;

function isMobilePlayerPagerActive() {
  return isMobileTabLayout() && !document.body.classList.contains('mobile-tab-explore');
}

function getMobilePlayerPage() {
  return mobilePlayerPage;
}

function setMobilePlayerPage(page) {
  mobilePlayerPage = MOBILE_PLAYER_PAGES.includes(page) ? page : 'now';
  syncMobilePlayerPagesVisibility();
  return mobilePlayerPage;
}

function clearPlayerAutoHideTimer() {
  if (_playerAutoHideTimer) {
    clearTimeout(_playerAutoHideTimer);
    _playerAutoHideTimer = null;
  }
}

function schedulePlayerAutoHide() {
  clearPlayerAutoHideTimer();
  document.body.classList.remove('sb-controls-hidden');
  if (!playerUiSettings.autoHideControls) return;
  if (!state.isPlaying) return;
  if (!isMobilePlayerPagerActive()) return;
  if (mobilePlayerPage !== 'now' && mobilePlayerPage !== 'lyrics') return;
  const delay = Math.max(400, Number(playerUiSettings.autoHideDelay) || 5000);
  _playerAutoHideTimer = setTimeout(() => {
    _playerAutoHideTimer = null;
    if (!playerUiSettings.autoHideControls) return;
    if (!state.isPlaying || !isMobilePlayerPagerActive()) return;
    if (mobilePlayerPage !== 'now' && mobilePlayerPage !== 'lyrics') return;
    document.body.classList.add('sb-controls-hidden');
  }, delay);
}

function revealPlayerControls(options = {}) {
  document.body.classList.remove('sb-controls-hidden');
  if (!options || options.reschedule !== false) schedulePlayerAutoHide();
}

function syncMobilePlayerPagesVisibility() {
  if (isMobilePlayerPagerActive()) {
    embedQueuePage();
    embedLyricsPage();
  } else {
    releaseQueuePage();
    releaseLyricsPage();
  }
  syncPlayerPagerChrome();
  if (isMobilePlayerPagerActive()) {
    revealPlayerControls();
  } else {
    clearPlayerAutoHideTimer();
    document.body.classList.remove('sb-controls-hidden');
  }
}

function embedQueuePage() {
  const overlay = $('queue-drawer-overlay');
  const mount = $('sb-mp-queue-mount');
  if (!overlay || !mount) return;
  if (overlay.parentElement !== mount) mount.appendChild(overlay);
  const newlyEmbedded = !overlay.classList.contains('sb-mp-embedded');
  overlay.classList.add('sb-mp-embedded');
  overlay.classList.remove('hidden');
  overlay.setAttribute('aria-hidden', 'false');
  overlay.removeAttribute('aria-modal');
  if (newlyEmbedded) renderQueueDrawer();
}

function releaseQueuePage() {
  const overlay = $('queue-drawer-overlay');
  if (!overlay || !overlay.classList.contains('sb-mp-embedded')) return;
  overlay.classList.remove('sb-mp-embedded');
  overlay.classList.add('hidden');
  overlay.setAttribute('aria-hidden', 'true');
  overlay.setAttribute('aria-modal', 'true');
  if (overlay.parentElement !== document.body) document.body.appendChild(overlay);
}

function embedLyricsPage() {
  const overlay = $('lyrics-overlay');
  const mount = $('sb-mp-lyrics-mount');
  if (!overlay || !mount) return;
  if (overlay.parentElement !== mount) mount.appendChild(overlay);
  overlay.classList.add('sb-mp-embedded');
  overlay.classList.remove('hidden');
  overlay.setAttribute('aria-hidden', 'false');
  overlay.removeAttribute('aria-modal');
  const lyricsPageActive = mobilePlayerPage === 'lyrics';
  state.lyrics.isOpen = lyricsPageActive;
  const track = state.currentTrack;
  if (track) {
    const art = $('lyrics-preview-art');
    if (art) {
      art.alt = `${track.title || 'Track'} cover`;
      setSafeCoverArt(art, track);
    }
    setSafeCoverArt($('sb-lyrics-side-art-img'), track);
    // Restored or otherwise un-hydrated tracks load their lyrics on demand
    // the first time the lyrics view is available.
    if (!state.lyrics.trackKey && !state.lyrics.synced.length && !state.lyrics.plain) {
      fetchLyrics(track);
    }
  }
  setLyricsTab(state.lyrics.activeTab || 'read');
  refreshLyricsHighlight();
  updateLyricsInPlayerLine();
  if (lyricsPageActive && lyricsUiSettings && lyricsUiSettings.keep_screen_on) {
    requestScreenWakeLock();
  } else if (!lyricsPageActive) {
    releaseScreenWakeLock();
  }
}

function releaseLyricsPage() {
  const overlay = $('lyrics-overlay');
  if (!overlay || !overlay.classList.contains('sb-mp-embedded')) return;
  overlay.classList.remove('sb-mp-embedded');
  overlay.classList.add('hidden');
  overlay.setAttribute('aria-hidden', 'true');
  overlay.setAttribute('aria-modal', 'true');
  if (overlay.parentElement !== document.body) document.body.appendChild(overlay);
  state.lyrics.isOpen = false;
  releaseScreenWakeLock();
}

function syncPlayerPagerChrome() {
  const pager = $('sb-mp-pager');
  const track = $('sb-mp-track');
  const title = document.querySelector('#player-panel .neu-panel-header .neu-panel-title');
  const titles = { now: 'Now Playing', queue: 'Queue', lyrics: 'Lyrics' };
  if (title) title.textContent = titles[mobilePlayerPage] || 'Now Playing';
  if (pager) {
    pager.setAttribute('data-page', mobilePlayerPage);
    pager.classList.remove('is-dragging');
    // scrollIntoView() inside the lyrics page must never leave the pager
    // scrolled sideways (it is translated with transforms, not scrolling).
    if (pager.scrollLeft !== 0) pager.scrollLeft = 0;
    if (pager.scrollTop !== 0) pager.scrollTop = 0;
  }
  if (track) track.style.transform = '';
  document.querySelectorAll('#player-panel .sb-mp-tab').forEach((tab) => {
    const active = tab.dataset.mpPage === mobilePlayerPage;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  const mobile = isMobileTabLayout();
  document.querySelectorAll('#player-panel .sb-mp-page').forEach((page) => {
    const current = page.dataset.mpPage === mobilePlayerPage;
    if (mobile && !current) {
      page.setAttribute('inert', '');
      page.setAttribute('aria-hidden', 'true');
    } else {
      page.removeAttribute('inert');
      page.removeAttribute('aria-hidden');
    }
  });
  if (isMobilePlayerPagerActive()) {
    const targetDock = mobilePlayerPage === 'queue' ? 'dock-btn-queue' : 'dock-btn-music';
    const active = document.querySelector('.neu-dock-item.active');
    if (!active || active.id !== targetDock) updateDockActive(targetDock);
  }
}

// ---- Player look sheet -----------------------------------------------------
function syncPlayerPreviewArt() {
  const img = $('sb-player-preview-art');
  if (!img) return;
  const track = state.currentTrack
    || (Array.isArray(state.featuredTracks) && state.featuredTracks[0])
    || (typeof HERO_SLIDES !== 'undefined' && Array.isArray(HERO_SLIDES) ? HERO_SLIDES[0] : null);
  if (track) setSafeCoverArt(img, track);
  syncSettingsHubPreviewArt();
}

function syncPlayerOptionsSheetUI() {
  const s = playerUiSettings;
  document.querySelectorAll('#sb-player-cover-style [data-cover-style]').forEach((btn) => {
    btn.setAttribute('aria-checked', btn.dataset.coverStyle === s.coverStyle ? 'true' : 'false');
  });
  document.querySelectorAll('#sb-player-cover-fade [data-cover-fade]').forEach((btn) => {
    btn.setAttribute('aria-checked', btn.dataset.coverFade === s.coverFade ? 'true' : 'false');
  });
  document.querySelectorAll('#sb-player-mini-style [data-mini-style]').forEach((btn) => {
    btn.setAttribute('aria-checked', btn.dataset.miniStyle === s.miniPlayer ? 'true' : 'false');
  });
  const whole = $('sb-toggle-whole-cover');
  if (whole) whole.setAttribute('aria-checked', s.wholeCover ? 'true' : 'false');
  const artSwitch = $('sb-toggle-lyrics-art');
  if (artSwitch) artSwitch.setAttribute('aria-checked', s.albumArtBesideLyrics ? 'true' : 'false');
  const autoSwitch = $('sb-toggle-autohide-controls');
  if (autoSwitch) autoSwitch.setAttribute('aria-checked', s.autoHideControls ? 'true' : 'false');
  const fadeRow = $('sb-player-fade-row');
  if (fadeRow) fadeRow.classList.toggle('is-disabled', s.coverStyle !== 'full');
  const frame = $('sb-player-preview-frame');
  if (frame) {
    frame.classList.toggle('is-full', s.coverStyle === 'full');
    frame.classList.toggle('is-whole', s.wholeCover);
    ['short', 'medium', 'long'].forEach((fade) => {
      frame.classList.toggle(`is-fade-${fade}`, s.coverFade === fade);
    });
  }
  const desc = $('sb-player-preview-desc');
  if (desc) {
    desc.textContent = (s.coverStyle === 'full' && s.wholeCover)
      ? PLAYER_UI_COPY.whole
      : (PLAYER_UI_COPY.cover[s.coverStyle] || PLAYER_UI_COPY.cover.card);
  }
  const coverHint = $('sb-player-cover-hint');
  if (coverHint) coverHint.textContent = PLAYER_UI_COPY.cover[s.coverStyle] || PLAYER_UI_COPY.cover.card;
  const miniDesc = $('sb-player-mini-desc');
  if (miniDesc) miniDesc.textContent = PLAYER_UI_COPY.mini[s.miniPlayer] || PLAYER_UI_COPY.mini.full;
  syncSettingsHubPlayerControls();
}

function openPlayerOptionsSheet(triggerEl = null) {
  const sheet = $('player-options-sheet');
  if (!sheet) return;
  toggleDockUserPopover(true);
  syncPlayerPreviewArt();
  syncPlayerOptionsSheetUI();
  openAccessibleModal(sheet, $('btn-close-player-options'), triggerEl || $('btn-neu-more'));
}

function closePlayerOptionsSheet() {
  const sheet = $('player-options-sheet');
  if (sheet) closeAccessibleModal(sheet);
}

// ---- Player pager swipe + keyboard -----------------------------------------
function initPlayerPagerSwipe() {
  const pager = $('sb-mp-pager');
  const track = $('sb-mp-track');
  if (!pager || !track) return;

  let drag = null;
  let lastSwipeAt = 0;

  const pageIndex = () => {
    const idx = MOBILE_PLAYER_PAGES.indexOf(mobilePlayerPage);
    return idx < 0 ? 0 : idx;
  };
  const isInteractiveTarget = (target) => Boolean(
    target && typeof target.closest === 'function'
    && target.closest('input[type="range"], select, textarea')
  );

  function beginDrag(x, y, kind, pointerId = null) {
    if (!isMobilePlayerPagerActive()) return;
    drag = {
      kind,
      pointerId,
      startX: x,
      startY: y,
      lastX: x,
      lastT: performance.now(),
      dx: 0,
      velocity: 0,
      axis: null
    };
  }

  function moveDrag(x, y, ev) {
    if (!drag) return;
    const dx = x - drag.startX;
    const dy = y - drag.startY;
    if (!drag.axis) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      drag.axis = Math.abs(dy) > Math.abs(dx) * 1.2 ? 'y' : 'x';
      if (drag.axis === 'y') return;
    }
    if (drag.axis !== 'x') return;
    if (ev && ev.cancelable) ev.preventDefault();
    const now = performance.now();
    const dt = Math.max(1, now - drag.lastT);
    const sample = (x - drag.lastX) / dt;
    drag.velocity = drag.velocity * 0.4 + sample * 0.6;
    drag.lastX = x;
    drag.lastT = now;
    const idx = pageIndex();
    let applied = dx;
    if ((idx === 0 && dx > 0) || (idx === MOBILE_PLAYER_PAGES.length - 1 && dx < 0)) {
      applied = dx * 0.28;
    }
    drag.dx = applied;
    pager.classList.add('is-dragging');
    track.style.transform = `translate3d(calc(${(-idx * 33.333333).toFixed(6)}% + ${applied.toFixed(2)}px), 0, 0)`;
  }

  function finishDrag() {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (d.kind === 'pointer' && d.pointerId != null) {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
    }
    pager.classList.remove('is-dragging');
    track.style.transform = '';
    if (d.axis !== 'x') return;
    if (Math.abs(d.dx) >= 8) lastSwipeAt = Date.now();
    const width = pager.clientWidth || window.innerWidth || 360;
    const threshold = Math.max(42, width * 0.18);
    let idx = pageIndex();
    let dir = 0;
    if (d.dx <= -threshold) dir = 1;
    else if (d.dx >= threshold) dir = -1;
    else if (d.velocity <= -0.45 && d.dx <= 0) dir = 1;
    else if (d.velocity >= 0.45 && d.dx >= 0) dir = -1;
    if (dir !== 0) {
      idx = Math.max(0, Math.min(MOBILE_PLAYER_PAGES.length - 1, idx + dir));
    }
    if (MOBILE_PLAYER_PAGES[idx] !== mobilePlayerPage) {
      setMobilePlayerPage(MOBILE_PLAYER_PAGES[idx]);
    } else {
      syncPlayerPagerChrome();
    }
  }

  function onPointerMove(e) {
    if (!drag || drag.kind !== 'pointer' || e.pointerId !== drag.pointerId) return;
    moveDrag(e.clientX, e.clientY, e);
  }

  function onPointerUp(e) {
    if (!drag || drag.kind !== 'pointer' || e.pointerId !== drag.pointerId) return;
    finishDrag();
  }

  // The pager pages are moved with transforms, never by scrolling; undo any
  // scroll-into-view attempt on a focusable or highlighted descendant.
  pager.addEventListener('scroll', () => {
    if (pager.scrollLeft !== 0) pager.scrollLeft = 0;
    if (pager.scrollTop !== 0) pager.scrollTop = 0;
  }, { passive: true });

  pager.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    if (isInteractiveTarget(e.target)) return;
    const t = e.touches[0];
    beginDrag(t.clientX, t.clientY, 'touch');
  }, { passive: true });

  pager.addEventListener('touchmove', (e) => {
    if (!drag || drag.kind !== 'touch' || !e.touches.length) return;
    const t = e.touches[0];
    moveDrag(t.clientX, t.clientY, e);
  }, { passive: false });

  pager.addEventListener('touchend', () => {
    if (drag && drag.kind === 'touch') finishDrag();
  }, { passive: true });

  pager.addEventListener('touchcancel', () => {
    if (drag && drag.kind === 'touch') finishDrag();
  }, { passive: true });

  pager.addEventListener('pointerdown', (e) => {
    revealPlayerControls();
    if (e.pointerType === 'touch') return; // touch events drive the drag
    if (e.button !== 0) return;
    if (isInteractiveTarget(e.target)) return;
    beginDrag(e.clientX, e.clientY, 'pointer', e.pointerId);
    if (!drag) return;
    window.addEventListener('pointermove', onPointerMove, { passive: false });
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
  });

  // A swipe should never activate the button/row underneath the finger.
  pager.addEventListener('click', (e) => {
    if (Date.now() - lastSwipeAt < 350) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    if (!isMobilePlayerPagerActive()) return;
    const target = e.target;
    if (target && typeof target.closest === 'function'
      && target.closest('input, textarea, select, [contenteditable="true"], [role="slider"]')) return;
    if (document.querySelector('.sb-sheet-overlay:not(.hidden)')) return;
    const idx = pageIndex();
    const nextIdx = e.key === 'ArrowRight' ? idx + 1 : idx - 1;
    if (nextIdx < 0 || nextIdx >= MOBILE_PLAYER_PAGES.length) return;
    e.preventDefault();
    revealPlayerControls();
    setMobilePlayerPage(MOBILE_PLAYER_PAGES[nextIdx]);
  });
}

// ---- Init ------------------------------------------------------------------
let _playerSurfaceBound = false;
function initPlayerSurface() {
  if (_playerSurfaceBound) return;
  _playerSurfaceBound = true;

  applyPlayerUiSettings({ reschedule: false });

  document.querySelectorAll('#player-panel .sb-mp-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      revealPlayerControls();
      setMobilePlayerPage(tab.dataset.mpPage);
    });
  });

  const optionsSheet = $('player-options-sheet');
  $('btn-close-player-options')?.addEventListener('click', closePlayerOptionsSheet);
  $('player-options-backdrop')?.addEventListener('click', closePlayerOptionsSheet);
  document.querySelectorAll('#sb-player-cover-style [data-cover-style]').forEach((btn) => {
    btn.addEventListener('click', () => updatePlayerUiSettings({ coverStyle: btn.dataset.coverStyle }));
  });
  document.querySelectorAll('#sb-player-cover-fade [data-cover-fade]').forEach((btn) => {
    btn.addEventListener('click', () => updatePlayerUiSettings({ coverFade: btn.dataset.coverFade }));
  });
  document.querySelectorAll('#sb-player-mini-style [data-mini-style]').forEach((btn) => {
    btn.addEventListener('click', () => updatePlayerUiSettings({ miniPlayer: btn.dataset.miniStyle }));
  });
  $('sb-toggle-whole-cover')?.addEventListener('click', () => {
    updatePlayerUiSettings({ wholeCover: !playerUiSettings.wholeCover });
  });
  $('sb-toggle-lyrics-art')?.addEventListener('click', () => {
    updatePlayerUiSettings({ albumArtBesideLyrics: !playerUiSettings.albumArtBesideLyrics });
  });
  $('sb-toggle-autohide-controls')?.addEventListener('click', () => {
    updatePlayerUiSettings({ autoHideControls: !playerUiSettings.autoHideControls });
  });

  const sleepSheet = $('sleep-timer-sheet');
  $('btn-close-sleep-timer')?.addEventListener('click', closeSleepTimerSheet);
  $('sleep-timer-backdrop')?.addEventListener('click', closeSleepTimerSheet);
  document.querySelectorAll('#sleep-timer-options [data-sleep-option]').forEach((opt) => {
    opt.addEventListener('click', () => setSleepTimer(opt.dataset.sleepOption));
  });

  // Capture phase: close an open sheet without also closing the player pages.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const optionsOpen = Boolean(optionsSheet && !optionsSheet.classList.contains('hidden'));
    const sleepOpen = Boolean(sleepSheet && !sleepSheet.classList.contains('hidden'));
    if (!optionsOpen && !sleepOpen) return;
    e.preventDefault();
    e.stopPropagation();
    if (optionsOpen) closePlayerOptionsSheet();
    if (sleepOpen) closeSleepTimerSheet();
  }, true);

  initPlayerPagerSwipe();
  updateSleepTimerSheetUI();
  updateSleepTimerBadge();
  syncPlayerPagerChrome();
}

window.SongBuddyPlayerUI = {
  getSettings: getPlayerUiSettings,
  updateSettings: updatePlayerUiSettings,
  applySettings: applyPlayerUiSettings,
  openOptionsSheet: openPlayerOptionsSheet,
  closeOptionsSheet: closePlayerOptionsSheet,
  setPage: setMobilePlayerPage,
  getPage: getMobilePlayerPage,
  openSleepTimerSheet,
  closeSleepTimerSheet,
  setSleepTimer,
  setSleepTimerSeconds,
  getSleepTimerState,
  scheduleAutoHide: schedulePlayerAutoHide,
  revealControls: revealPlayerControls
};

// ============================================================================
// SETTINGS HUB (Step D): bento home, sub-screens, in-app settings search
// ============================================================================
const SETTINGS_HUB_META = {
  home: { kicker: 'SETTINGS', title: 'SongBuddy' },
  'search-results': { kicker: 'SEARCH', title: 'Results' },
  appearance: { kicker: 'APPEARANCE', title: 'Appearance' },
  layout: { kicker: 'LAYOUT', title: 'Layout' },
  player: { kicker: 'PLAYER', title: 'Player' },
  playback: { kicker: 'PLAYBACK', title: 'Playback' },
  lyrics: { kicker: 'LYRICS', title: 'Lyrics' },
  search: { kicker: 'SEARCH', title: 'Search' },
  about: { kicker: 'ABOUT', title: 'About' },
  account: { kicker: 'YOU', title: 'Profile' }
};

const SETTINGS_HUB_SCREENS = Object.keys(SETTINGS_HUB_META);

const SETTINGS_HUB_ICONS = {
  appearance: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="17" height="17" aria-hidden="true"><path d="M12 2a10 10 0 0 0 0 20 2 2 0 0 0 2-2 2 2 0 0 1 2-2h2a4 4 0 0 0 4-4 10 10 0 0 0-10-10z"></path><circle cx="8.5" cy="9.5" r="1"></circle><circle cx="12" cy="6.5" r="1"></circle><circle cx="15.5" cy="9.5" r="1"></circle></svg>',
  layout: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="17" height="17" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.5"></rect><rect x="14" y="7" width="7" height="14" rx="1.5"></rect><rect x="3" y="14" width="7" height="7" rx="1.5"></rect></svg>',
  player: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="17" height="17" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><polygon points="10 8 16 12 10 16 10 8" fill="currentColor" stroke="none"></polygon></svg>',
  playback: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="17" height="17" aria-hidden="true"><path d="M3 12h3l2-6 4 12 3-9 2 3h4"></path></svg>',
  lyrics: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="17" height="17" aria-hidden="true"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path><path d="M19 10v2a7 7 0 0 1-14 0v-2"></path><line x1="12" y1="19" x2="12" y2="23"></line><line x1="8" y1="23" x2="16" y2="23"></line></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="17" height="17" aria-hidden="true"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>',
  about: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="17" height="17" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="16" x2="12" y2="12"></line><line x1="12" y1="8" x2="12.01" y2="8"></line></svg>',
  account: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="17" height="17" aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle></svg>'
};

const SETTINGS_HUB_INDEX = [
  // Appearance
  { label: 'Appearance', sub: 'Light theme, palette and spinning vinyl', keywords: 'theme color colour palette light indigo mist cloud periwinkle pastel look style', section: 'Appearance', screen: 'appearance', anchor: 'sb-hub-appearance-theme', icon: 'appearance' },
  { label: 'Theme', sub: 'Light — the look SongBuddy ships with', keywords: 'light theme mode color colour soft indigo daylight mist cloud periwinkle pastel', section: 'Appearance', screen: 'appearance', anchor: 'sb-hub-appearance-theme', icon: 'appearance' },
  { label: 'Palette', sub: 'Mist, cloud, indigo and periwinkle accent colours', keywords: 'palette colors colours mist cloud indigo periwinkle swatches brand', section: 'Appearance', screen: 'appearance', icon: 'appearance' },
  { label: 'Spinning vinyl', sub: 'Rotate the record while a song plays', keywords: 'vinyl spin rotate record turntable disc animation motion', section: 'Appearance', screen: 'appearance', anchor: 'sb-hub-vinyl-spin-row', icon: 'appearance' },

  // Layout
  { label: 'Layout', sub: 'Mini-player style, lyrics artwork and player look', keywords: 'layout mini player mini-player compact full browse', section: 'Layout', screen: 'layout', icon: 'layout' },
  { label: 'Mini-player style', sub: 'Full or compact mini-player while browsing', keywords: 'mini player mini-player compact full browse bar dock', section: 'Layout', screen: 'layout', anchor: 'sb-hub-row-layout-mini', icon: 'layout' },
  { label: 'Album art beside lyrics', sub: 'Show the cover next to the lines while reading lyrics', keywords: 'album art artwork cover lyrics beside layout', section: 'Layout', screen: 'layout', anchor: 'sb-hub-row-layout-lyrics-art', icon: 'layout' },
  { label: 'Player look', sub: 'Cover style, fade and controls', keywords: 'player look cover fade full screen whole art auto-hide controls', section: 'Layout', screen: 'player', anchor: 'sb-hub-layout-player-link', icon: 'layout' },

  // Player
  { label: 'Player', sub: 'Cover style, fade, mini-player and auto-hide controls', keywords: 'player look cover style fade mini-player auto-hide controls', section: 'Player', screen: 'player', icon: 'player' },
  { label: 'Cover style', sub: 'Card artwork or a full screen cover that fades into the page', keywords: 'cover style card full screen artwork album art', section: 'Player', screen: 'player', anchor: 'sb-hub-row-cover-style', icon: 'player' },
  { label: 'Fade into the page', sub: 'Short, medium or long full screen cover fade', keywords: 'fade cover full screen short medium long gradient', section: 'Player', screen: 'player', anchor: 'sb-hub-fade-row', icon: 'player' },
  { label: 'Keep the whole cover', sub: 'Keep the sides of a full screen cover', keywords: 'whole cover full screen sides artwork', section: 'Player', screen: 'player', anchor: 'sb-hub-row-whole-cover', icon: 'player' },
  { label: 'Hide the controls after 5 seconds', sub: 'Auto-hide playback controls while a song plays', keywords: 'auto-hide autohide controls hide fade away immersive', section: 'Player', screen: 'player', anchor: 'sb-hub-row-autohide', icon: 'player' },

  // Playback
  { label: 'Playback', sub: 'Autoplay, screen-off audio, keep screen on and sleep timer', keywords: 'playback autoplay screen-off screen off keep awake sleep timer', section: 'Playback', screen: 'playback', icon: 'playback' },
  { label: 'Autoplay', sub: 'Keep similar songs playing when the queue runs out', keywords: 'autoplay radio queue similar songs continue', section: 'Playback', screen: 'playback', anchor: 'sb-hub-row-autoplay', icon: 'playback' },
  { label: 'Screen-Off Audio', sub: 'Keep audio playing when the display turns off', keywords: 'screen off screen-off audio background lock display playback', section: 'Playback', screen: 'playback', anchor: 'sb-hub-row-screenoff', icon: 'playback' },
  { label: 'Keep screen on while playing', sub: 'Stop the display from sleeping during playback', keywords: 'keep screen on awake wake lock display sleep', section: 'Playback', screen: 'playback', anchor: 'sb-hub-row-keepawake', icon: 'playback' },
  { label: 'Sleep timer', sub: 'Pause playback after a set time or at the end of the track', keywords: 'sleep timer pause stop minutes end track bedtime', section: 'Playback', screen: 'playback', anchor: 'sb-hub-row-sleep-timer', icon: 'playback' },

  // Lyrics
  { label: 'Lyrics', sub: 'Text size, timing, screen-on and sources', keywords: 'lyrics text size font timing offset sync screen sources providers', section: 'Lyrics', screen: 'lyrics', tab: 'reading', icon: 'lyrics' },
  { label: 'Lyrics text size', sub: 'Scale the lines while reading lyrics', keywords: 'lyrics text size font scale bigger smaller zoom reading', section: 'Lyrics', screen: 'lyrics', anchor: 'sb-hub-row-lyrics-font', tab: 'reading', icon: 'lyrics' },
  { label: 'Lyrics timing', sub: 'Show synced lyrics later or earlier for the current song', keywords: 'lyrics timing offset sync delay late early bluetooth current song', section: 'Lyrics', screen: 'lyrics', anchor: 'sb-hub-row-lyrics-timing', tab: 'reading', icon: 'lyrics' },
  { label: 'Default lyrics timing for all songs', sub: 'Starting timing for songs with no adjustment of their own', keywords: 'lyrics timing default global offset sync all songs', section: 'Lyrics', screen: 'lyrics', anchor: 'sb-hub-row-lyrics-global', tab: 'reading', icon: 'lyrics' },
  { label: 'Lyric line in player', sub: 'Show the current line under the title', keywords: 'lyrics line player title under now playing mini-player', section: 'Lyrics', screen: 'lyrics', anchor: 'sb-hub-row-lyrics-line-in-player', tab: 'reading', icon: 'lyrics' },
  { label: 'Keep screen on while viewing lyrics', sub: 'Also while the song is paused', keywords: 'lyrics keep screen on awake reading', section: 'Lyrics', screen: 'lyrics', anchor: 'sb-hub-row-lyrics-keep-screen', tab: 'reading', icon: 'lyrics' },
  { label: 'Best timing first', sub: 'Timing mode: best timing from any provider or provider order', keywords: 'lyrics timing mode best first provider order sources priority', section: 'Lyrics', screen: 'lyrics', anchor: 'sb-hub-row-lyrics-best-timing', tab: 'sources', icon: 'lyrics' },
  { label: 'Lyrics provider priority', sub: 'Reorder or disable lyrics sources', keywords: 'lyrics providers sources priority order enable disable lrc genius musixmatch', section: 'Lyrics', screen: 'lyrics', anchor: 'sb-hub-lyrics-providers-list', tab: 'sources', icon: 'lyrics' },
  { label: 'Lyrics language and speakers', sub: 'Speaker labels, translation and romanization', keywords: 'lyrics language speakers multi person duet translation transliteration romanization', section: 'Lyrics', screen: 'lyrics', tab: 'language', icon: 'lyrics' },
  { label: 'Multiple singers', sub: 'Show who sings each line when a song has several singers', keywords: 'lyrics speakers multiple singers duet vocal group label', section: 'Lyrics', screen: 'lyrics', anchor: 'sb-hub-row-lyrics-multi-person', tab: 'language', icon: 'lyrics' },
  { label: 'Show translation', sub: 'Show translated lyrics when a source provides them', keywords: 'lyrics translation translated language english subtitle', section: 'Lyrics', screen: 'lyrics', anchor: 'sb-hub-row-lyrics-translation', tab: 'language', icon: 'lyrics' },
  { label: 'Show transliteration', sub: 'Show romanized lyrics when a source provides them', keywords: 'lyrics transliteration romanization romanized pronunciation language', section: 'Lyrics', screen: 'lyrics', anchor: 'sb-hub-row-lyrics-transliteration', tab: 'language', icon: 'lyrics' },

  // Search
  { label: 'Search', sub: 'Recent searches and offline search cache', keywords: 'search recent history cache offline clear', section: 'Search', screen: 'search', icon: 'search' },
  { label: 'Recent searches', sub: 'Clear searches kept on this device', keywords: 'recent searches history clear reset queries', section: 'Search', screen: 'search', anchor: 'sb-hub-row-recents', icon: 'search' },
  { label: 'Offline search cache', sub: 'Clear cached search results stored on this device', keywords: 'offline search cache clear results storage', section: 'Search', screen: 'search', anchor: 'sb-hub-row-search-cache', icon: 'search' },

  // About
  { label: 'About SongBuddy', sub: 'Version, build, platform and updates', keywords: 'about version build platform app info update', section: 'About', screen: 'about', anchor: 'sb-hub-about-version', icon: 'about' },

  // Account & device (home actions)
  { label: 'My Favourites', sub: 'Open your liked songs', keywords: 'my favourites favourites favorites liked saved songs heart library', section: 'Account & device', action: 'favs', icon: 'account' },
  { label: 'Stats', sub: 'Listening time, top artists and tracks', keywords: 'stats listening time top artists tracks history insights', section: 'Account & device', action: 'stats', icon: 'account' },
  { label: 'Device Control', sub: 'Bluetooth players and this phone', keywords: 'bluetooth device control output speaker headphones phone', section: 'Account & device', action: 'bluetooth', icon: 'account' },
  { label: 'TV Mode', sub: 'Full-screen ambilight player', keywords: 'tv mode cinema ambilight fullscreen full-screen player f', section: 'Account & device', action: 'cinema', icon: 'account' },
  { label: 'Check for Updates', sub: 'See if a newer build is available', keywords: 'check updates update version upgrade download apk', section: 'Account & device', action: 'updates', icon: 'account' },
  { label: 'Install App', sub: 'Add SongBuddy to your home screen', keywords: 'install app pwa home screen add shortcut', section: 'Account & device', action: 'install', icon: 'account' },

  // Profile & Account
  { label: 'Set up your profile', sub: 'Name, photo, listening ring and first steps', keywords: 'profile set up name photo avatar ring edit listening steps badges streak', section: 'Profile', screen: 'account', anchor: 'sb-hub-account-name', icon: 'account' },
  { label: 'Edit profile', sub: 'Change your name or profile photo', keywords: 'edit profile name photo avatar picture change', section: 'Profile', action: 'profile-edit', icon: 'account' },
  { label: 'Your first steps', sub: 'Listening time, songs, artists, days and streaks', keywords: 'first steps badges achievements listening time songs played artists days streak profile stats', section: 'Profile', screen: 'account', anchor: 'sb-prof-steps-title', icon: 'account' },
  { label: 'Account & cloud sync', sub: 'Sign in, switch account and keep your library backed up', keywords: 'account cloud sync sign in login sign out switch google email backup', section: 'Account', screen: 'account', anchor: 'sb-hub-account-auth', icon: 'account' },
  { label: 'Cloud library sync', sub: "Push this device's playlists, favourites and history", keywords: 'sync cloud library push playlists favourites history backup', section: 'Account', screen: 'account', anchor: 'sb-hub-account-sync', icon: 'account' },
  { label: 'Export Library', sub: 'Download playlists, favourites and history as JSON', keywords: 'export library backup download json playlists favourites', section: 'Account', screen: 'account', anchor: 'sb-hub-account-export', icon: 'account' },
  { label: 'Server Connection', sub: 'Choose the backend this device talks to', keywords: 'server connection backend url lan hosted api', section: 'Account', screen: 'account', anchor: 'sb-hub-account-server', icon: 'account' },
  { label: 'Log Out', sub: 'Sign out of cloud sync on this device', keywords: 'log out logout sign out disconnect account', section: 'Account', screen: 'account', anchor: 'sb-hub-account-logout', icon: 'account' }
];

let settingsHubScreen = 'home';
let settingsHubHistory = [];
let settingsHubSearchMode = false;
let settingsHubSearchReturn = 'home';
let settingsHubLyricsTab = 'reading';
let settingsHubLastTrigger = null;
let settingsHubCurrentResults = [];
let settingsHubBound = false;
let settingsHubHighlightTimer = null;
let _settingsHubProvidersRequested = false;

function isSettingsHubOpen() {
  const hub = $('settings-hub');
  return Boolean(hub && !hub.classList.contains('hidden'));
}

function getSettingsHubPlatformLabel() {
  const api = window.songBuddyApi || {};
  const cap = window.Capacitor;
  if (api.isCapacitor || (cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform())) {
    const plat = cap && typeof cap.getPlatform === 'function' ? String(cap.getPlatform() || '') : '';
    return plat === 'ios' ? 'iOS' : 'Android';
  }
  if (api.isElectron || (window.electronAPI && window.electronAPI.isElectron)) return 'Desktop';
  return 'Web';
}

// ---- Settings index search --------------------------------------------------
function normalizeSettingsHubQueryText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeSettingsHubRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function querySettingsHubIndex(query) {
  const normalized = normalizeSettingsHubQueryText(query);
  if (!normalized) return [];
  const tokens = normalized.split(' ').filter(Boolean);
  if (!tokens.length) return [];
  const scored = [];
  SETTINGS_HUB_INDEX.forEach((item, index) => {
    const label = normalizeSettingsHubQueryText(item.label);
    const sub = normalizeSettingsHubQueryText(item.sub || '');
    const keywords = normalizeSettingsHubQueryText(item.keywords || '');
    const section = normalizeSettingsHubQueryText(item.section || '');
    const haystack = `${label} ${sub} ${keywords} ${section}`;
    let score = 0;
    for (const token of tokens) {
      if (!haystack.includes(token)) return;
      if (label === token) score += 12;
      else if (label.startsWith(token)) score += 8;
      else if (label.includes(token)) score += 6;
      else if (sub.includes(token)) score += 3;
      else if (keywords.includes(token)) score += 2;
      else score += 1;
    }
    if (label === normalized) score += 20;
    else if (label.includes(normalized)) score += 10;
    scored.push({ item, score, index });
  });
  scored.sort((a, b) => (b.score - a.score) || (a.index - b.index));
  return scored.map((entry) => entry.item);
}

function highlightHubText(text, tokens) {
  const raw = String(text || '');
  const list = (Array.isArray(tokens) ? tokens : [])
    .filter(Boolean)
    .slice()
    .sort((a, b) => b.length - a.length);
  if (!list.length) return escapeHTML(raw);
  const re = new RegExp(`(${list.map(escapeSettingsHubRegExp).join('|')})`, 'gi');
  return raw
    .split(re)
    .map((part, idx) => (idx % 2 === 1 ? `<mark>${escapeHTML(part)}</mark>` : escapeHTML(part)))
    .join('');
}

function renderSettingsHubSearchResults(rawQuery) {
  const resultsEl = $('sb-hub-search-results');
  const summaryEl = $('sb-hub-search-summary');
  const query = String(rawQuery || '').trim();
  const tokens = normalizeSettingsHubQueryText(query).split(' ').filter(Boolean);

  if (!query) {
    settingsHubCurrentResults = [];
    if (summaryEl) summaryEl.textContent = '';
    if (resultsEl) {
      resultsEl.innerHTML = `
        <div class="sb-hub-empty">
          <span class="sb-hub-empty-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="24" height="24"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
          </span>
          <p class="sb-hub-empty-title">Search SongBuddy</p>
          <p class="sb-hub-empty-sub">Find a setting, a screen or an action. Try <strong>lyrics</strong>, <strong>player</strong> or <strong>updates</strong>.</p>
        </div>`;
    }
    return;
  }

  const results = querySettingsHubIndex(query);
  settingsHubCurrentResults = results;

  if (!results.length) {
    if (summaryEl) summaryEl.textContent = `No matches for “${query}”`;
    if (resultsEl) {
      resultsEl.innerHTML = `
        <div class="sb-hub-empty">
          <span class="sb-hub-empty-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="24" height="24"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line><line x1="8" y1="11" x2="14" y2="11"></line></svg>
          </span>
          <p class="sb-hub-empty-title">No settings found</p>
          <p class="sb-hub-empty-sub">Nothing matches <strong>${escapeHTML(query)}</strong>. Try a shorter word like <strong>lyrics</strong> or <strong>player</strong>.</p>
        </div>`;
    }
    return;
  }

  if (summaryEl) summaryEl.textContent = `${results.length} result${results.length === 1 ? '' : 's'} for “${query}”`;
  if (!resultsEl) return;

  const groups = [];
  const groupIndex = new Map();
  results.forEach((item, idx) => {
    const section = item.section || 'Settings';
    if (!groupIndex.has(section)) {
      groupIndex.set(section, groups.length);
      groups.push({ section, items: [] });
    }
    groups[groupIndex.get(section)].items.push({ item, idx });
  });

  const html = groups.map((group) => {
    const rows = group.items.map(({ item, idx }) => {
      const iconKey = item.icon && SETTINGS_HUB_ICONS[item.icon] ? item.icon : 'appearance';
      const tag = item.action ? 'Action' : (item.tab === 'sources' ? 'Sources' : 'Setting');
      const rowClass = `sb-hub-result${item.action ? ' is-action' : ''}`;
      return `
        <button type="button" class="${rowClass}" data-hub-result-index="${idx}">
          <span class="sb-hub-result-icon" aria-hidden="true">${SETTINGS_HUB_ICONS[iconKey]}</span>
          <span class="sb-hub-result-copy">
            <span class="sb-hub-result-title">${highlightHubText(item.label, tokens)}</span>
            <span class="sb-hub-result-sub">${highlightHubText(item.sub || '', tokens)}</span>
          </span>
          <span class="sb-hub-result-tag">${escapeHTML(tag)}</span>
        </button>`;
    }).join('');
    return `
      <div class="sb-hub-result-group">
        <p class="sb-hub-result-group-title">${escapeHTML(group.section)}</p>
        ${rows}
      </div>`;
  }).join('');
  resultsEl.innerHTML = html;
}

function selectSettingsHubResult(index) {
  const item = settingsHubCurrentResults[Number(index)];
  if (!item) return;
  if (item.action) {
    runSettingsHubAction(item.action, $('sb-hub-close'));
    return;
  }
  const targetScreen = SETTINGS_HUB_SCREENS.includes(item.screen) && item.screen !== 'search-results' ? item.screen : 'home';
  if (settingsHubSearchMode) {
    settingsHubSearchMode = false;
    clearSettingsHubSearchChrome();
  }
  if (item.tab) settingsHubLyricsTab = normalizeHubLyricsTab(item.tab);
  showSettingsHubScreen(targetScreen, { resetHistory: true });
  if (item.anchor) highlightSettingsHubAnchor(item.anchor);
  ensureSettingsHubFocus();
}

// ---- Highlight helper -------------------------------------------------------
function clearSettingsHubHighlight() {
  if (settingsHubHighlightTimer) {
    clearTimeout(settingsHubHighlightTimer);
    settingsHubHighlightTimer = null;
  }
  document.querySelectorAll('#settings-hub .is-highlight').forEach((el) => el.classList.remove('is-highlight'));
}

function highlightSettingsHubAnchor(anchorId) {
  if (!anchorId) return;
  const el = $(anchorId);
  if (!el) return;
  clearSettingsHubHighlight();
  el.classList.remove('is-highlight');
  // Force a reflow so the highlight animation restarts when re-selected.
  void el.offsetWidth;
  el.classList.add('is-highlight');
  if (typeof el.matches === 'function' && el.matches('button, input, select, textarea, [tabindex]')) {
    try { el.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
  }
  requestAnimationFrame(() => {
    try {
      el.scrollIntoView({ block: 'center', behavior: getScrollBehavior() });
    } catch (e) {
      try { el.scrollIntoView(); } catch (err) { /* ignore */ }
    }
  });
  settingsHubHighlightTimer = setTimeout(() => {
    el.classList.remove('is-highlight');
    settingsHubHighlightTimer = null;
  }, 1700);
}

// ---- Screen rendering / navigation -----------------------------------------
function renderSettingsHubScreen() {
  const hub = $('settings-hub');
  const screen = SETTINGS_HUB_SCREENS.includes(settingsHubScreen) ? settingsHubScreen : 'home';
  if (hub) hub.dataset.hubScreen = screen;
  document.querySelectorAll('#settings-hub .sb-hub-screen[data-hub-screen]').forEach((section) => {
    section.classList.toggle('hidden', section.dataset.hubScreen !== screen);
  });
  const meta = SETTINGS_HUB_META[screen] || SETTINGS_HUB_META.home;
  const kicker = $('sb-hub-kicker');
  const title = $('sb-hub-title');
  if (kicker) kicker.textContent = meta.kicker;
  if (title) title.textContent = meta.title;
  const back = $('sb-hub-back');
  if (back) {
    const showBack = !settingsHubSearchMode && screen !== 'home' && screen !== 'search-results';
    if (showBack) back.removeAttribute('hidden');
    else back.setAttribute('hidden', '');
  }
}

function runSettingsHubScreenSync(screen) {
  if (screen === 'lyrics') {
    applySettingsHubLyricsTabUI();
    renderLyricsProviders();
    if (!lyricsProviders.length && !_settingsHubProvidersRequested) {
      _settingsHubProvidersRequested = true;
      Promise.resolve(loadLyricsSettings()).finally(() => {
        _settingsHubProvidersRequested = false;
      });
    }
  } else if (screen === 'search') {
    syncSettingsHubSearchScreen();
  } else if (screen === 'about') {
    syncSettingsHubAbout();
  } else if (screen === 'player' || screen === 'layout') {
    syncSettingsHubPlayerControls();
    syncSettingsHubPreviewArt();
  } else if (screen === 'playback') {
    syncSettingsHubSleepTimer();
  } else if (screen === 'account' || screen === 'home') {
    syncSettingsHubDynamic();
  }
}

function showSettingsHubScreen(screen, opts = {}) {
  const target = SETTINGS_HUB_SCREENS.includes(screen) && screen !== 'search-results' ? screen : 'home';
  const prev = settingsHubScreen;
  if (opts.resetHistory) {
    settingsHubHistory = [];
  } else if (!opts.fromBack && !opts.noHistory && prev !== target) {
    if (prev === 'search-results') {
      const returnScreen = settingsHubSearchReturn;
      if (SETTINGS_HUB_SCREENS.includes(returnScreen) && returnScreen !== target && returnScreen !== 'search-results') {
        settingsHubHistory.push(returnScreen);
      }
    } else if (SETTINGS_HUB_SCREENS.includes(prev) && prev !== 'search-results') {
      settingsHubHistory.push(prev);
    }
  }
  if (settingsHubSearchMode) {
    settingsHubSearchMode = false;
    clearSettingsHubSearchChrome();
  }
  clearSettingsHubHighlight();
  settingsHubScreen = target;
  renderSettingsHubScreen();
  const body = $('sb-hub-body');
  if (body) body.scrollTop = 0;
  runSettingsHubScreenSync(target);
  if (opts.highlightAnchor) highlightSettingsHubAnchor(opts.highlightAnchor);
  ensureSettingsHubFocus();
}

function settingsHubBack() {
  if (settingsHubSearchMode) {
    exitSettingsHubSearch();
    return;
  }
  if (settingsHubScreen === 'home' || settingsHubScreen === 'search-results') return;
  const prev = settingsHubHistory.pop();
  const target = prev && SETTINGS_HUB_SCREENS.includes(prev) && prev !== 'search-results' ? prev : 'home';
  showSettingsHubScreen(target, { fromBack: true });
}

function clearSettingsHubSearchChrome() {
  const hub = $('settings-hub');
  if (hub) hub.classList.remove('is-searching');
  $('sb-hub-searchbar')?.classList.add('hidden');
  const input = $('sb-hub-search-input');
  if (input) input.value = '';
  $('sb-hub-search-clear')?.classList.add('hidden');
  const results = $('sb-hub-search-results');
  if (results) results.innerHTML = '';
  const summary = $('sb-hub-search-summary');
  if (summary) summary.textContent = '';
  settingsHubCurrentResults = [];
}

function openSettingsHubSearch() {
  const hub = $('settings-hub');
  if (!hub || hub.classList.contains('hidden')) return;
  clearSettingsHubHighlight();
  if (!settingsHubSearchMode) {
    settingsHubSearchReturn = settingsHubScreen === 'search-results' ? 'home' : settingsHubScreen;
  }
  settingsHubSearchMode = true;
  hub.classList.add('is-searching');
  $('sb-hub-searchbar')?.classList.remove('hidden');
  const input = $('sb-hub-search-input');
  if (input) input.value = '';
  $('sb-hub-search-clear')?.classList.add('hidden');
  settingsHubScreen = 'search-results';
  renderSettingsHubScreen();
  renderSettingsHubSearchResults('');
  const body = $('sb-hub-body');
  if (body) body.scrollTop = 0;
  if (input) {
    setTimeout(() => {
      if (!settingsHubSearchMode) return;
      try { input.focus({ preventScroll: true }); } catch (e) { try { input.focus(); } catch (err) { /* ignore */ } }
    }, 40);
  }
}

function exitSettingsHubSearch(opts = {}) {
  if (!settingsHubSearchMode) return;
  settingsHubSearchMode = false;
  clearSettingsHubSearchChrome();
  if (opts.restore !== false) {
    const target = SETTINGS_HUB_SCREENS.includes(settingsHubSearchReturn) && settingsHubSearchReturn !== 'search-results'
      ? settingsHubSearchReturn
      : 'home';
    clearSettingsHubHighlight();
    settingsHubScreen = target;
    renderSettingsHubScreen();
    const body = $('sb-hub-body');
    if (body) body.scrollTop = 0;
    runSettingsHubScreenSync(target);
  } else {
    renderSettingsHubScreen();
  }
  ensureSettingsHubFocus();
}

function handleSettingsHubSearchInput() {
  if (!settingsHubSearchMode) return;
  const input = $('sb-hub-search-input');
  const raw = input ? input.value : '';
  const query = raw.trim();
  const clearBtn = $('sb-hub-search-clear');
  if (clearBtn) clearBtn.classList.toggle('hidden', !raw);

  if (!query) {
    settingsHubCurrentResults = [];
    const results = $('sb-hub-search-results');
    if (results) results.innerHTML = '';
    const summary = $('sb-hub-search-summary');
    if (summary) summary.textContent = '';
    const target = SETTINGS_HUB_SCREENS.includes(settingsHubSearchReturn) && settingsHubSearchReturn !== 'search-results'
      ? settingsHubSearchReturn
      : 'home';
    if (settingsHubScreen !== target) {
      clearSettingsHubHighlight();
      settingsHubScreen = target;
      renderSettingsHubScreen();
      const body = $('sb-hub-body');
      if (body) body.scrollTop = 0;
      runSettingsHubScreenSync(target);
    }
    return;
  }

  if (settingsHubScreen !== 'search-results') {
    clearSettingsHubHighlight();
    settingsHubScreen = 'search-results';
    renderSettingsHubScreen();
  }
  renderSettingsHubSearchResults(query);
}

// ---- Dynamic data sync ------------------------------------------------------
function syncSettingsHubAbout() {
  const build = typeof APP_BUILD !== 'undefined' ? APP_BUILD : (window.SONGBUDDY_BUILD || '0.0.0');
  const platform = getSettingsHubPlatformLabel();
  const versionEl = $('sb-hub-about-version');
  if (versionEl) versionEl.textContent = `Version ${build}`;
  const buildEl = $('sb-hub-about-build');
  if (buildEl) buildEl.textContent = build;
  const platformEl = $('sb-hub-about-platform');
  if (platformEl) platformEl.textContent = platform;
  const homeSub = $('sb-hub-card-sub-about');
  if (homeSub) homeSub.textContent = `Version ${build}`;
  document.querySelectorAll('#settings-hub .sb-hub-footer').forEach((footer) => {
    const screen = footer.closest('.sb-hub-screen');
    if (screen && screen.dataset.hubScreen === 'about') footer.textContent = `SongBuddy ${build} · Light`;
    else footer.textContent = `SongBuddy ${build}`;
  });

  const available = appUpdateUi.available === true;
  ['sb-hub-home-update-dot', 'sb-hub-about-card-dot', 'sb-hub-about-update-dot'].forEach((id) => {
    $(id)?.classList.toggle('hidden', !available);
  });
  const updatesSub = $('sb-hub-row-sub-updates');
  if (updatesSub) updatesSub.textContent = available ? 'Update available' : `Version ${build}`;
  const aboutUpdateSub = $('sb-hub-about-update-sub');
  if (aboutUpdateSub) aboutUpdateSub.textContent = available ? 'Update available — tap to review' : 'See if a newer build is available';
}

function getSettingsHubSleepBadgeText() {
  if (_sleepTimerMode === 'end') return 'End';
  if (_sleepTimerMode === 'minutes' && _sleepTimerRemainingSec > 0) {
    return _sleepTimerRemainingSec < 60
      ? `${_sleepTimerRemainingSec}s`
      : `${Math.ceil(_sleepTimerRemainingSec / 60)}m`;
  }
  return 'Off';
}

function syncSettingsHubSleepTimer() {
  const text = getSettingsHubSleepBadgeText();
  const badge = $('sb-hub-sleep-badge');
  if (badge) {
    badge.textContent = text;
    badge.classList.toggle('is-active', text !== 'Off');
  }
  const status = $('sb-hub-sleep-status');
  if (status) {
    let copy = 'Off — playback continues until you pause.';
    if (_sleepTimerMode === 'end') {
      copy = 'Stops after this track ends — the next song will not start.';
    } else if (_sleepTimerMode === 'minutes' && _sleepTimerRemainingSec > 0) {
      const mins = Math.floor(_sleepTimerRemainingSec / 60);
      const secs = _sleepTimerRemainingSec % 60;
      copy = `Pauses playback in ${mins}:${String(secs).padStart(2, '0')}.`;
    }
    status.textContent = copy;
  }
  const sub = $('sb-hub-card-sub-playback');
  if (sub) {
    const autoplayOn = state.autoplay !== false;
    const screenOffOn = Boolean(state.screenOffPlayback);
    sub.textContent = `Autoplay ${autoplayOn ? 'on' : 'off'} · Screen-off ${screenOffOn ? 'on' : 'off'} · Sleep ${text === 'Off' ? 'off' : text}`;
  }
}

function syncSettingsHubDynamic() {
  const user = state.user;
  const identity = getProfileIdentity();
  const profileName = $('sb-hub-profile-name');
  const profileSub = $('sb-hub-profile-sub');
  const profileAvatar = $('sb-hub-profile-avatar');
  const accountName = $('sb-hub-account-name');
  const accountEmail = $('sb-hub-account-email');
  const accountBadge = $('sb-hub-account-badge');
  const accountAvatar = $('sb-hub-account-avatar');
  const authLabel = $('sb-hub-account-auth-label');
  const authSub = $('sb-hub-account-auth-sub');

  // Profile heading and avatar use the local profile first, then a signed-in cloud account.
  if (profileName) profileName.textContent = identity.heading;
  if (profileSub) {
    if (user) {
      const plan = user.plan || 'Cloud Synced';
      profileSub.textContent = user.email ? `${plan} · ${user.email}` : plan;
    } else {
      profileSub.textContent = 'Local Only · Sign in for cloud backup';
    }
  }
  setAvatarImage(profileAvatar, identity.avatar);
  if (accountName) accountName.textContent = identity.heading;
  setAvatarImage(accountAvatar, identity.avatar);

  if (user) {
    const email = user.email || '';
    const plan = user.plan || 'Cloud Synced';
    if (accountEmail) accountEmail.textContent = email || 'Signed in';
    if (accountBadge) {
      accountBadge.textContent = plan;
      accountBadge.classList.add('is-cloud');
    }
    if (authLabel) authLabel.textContent = 'Switch Account';
    if (authSub) authSub.textContent = 'Change account or sign in again';
  } else {
    if (accountEmail) accountEmail.textContent = 'Sign in for cloud backup';
    if (accountBadge) {
      accountBadge.textContent = 'Local Only';
      accountBadge.classList.remove('is-cloud');
    }
    if (authLabel) authLabel.textContent = 'Sign In / Cloud Sync';
    if (authSub) authSub.textContent = 'Sign in with email or Google';
  }

  syncProfileSteps();

  // Log Out mirrors the profile dropdown (only offered while signed in).
  const logoutRow = $('sb-hub-account-logout');
  if (logoutRow) {
    const legacyLogout = $('btn-menu-logout');
    const legacyHidden = Boolean(legacyLogout && legacyLogout.classList.contains('hidden'));
    logoutRow.classList.toggle('hidden', legacyHidden || !user);
  }

  const vinyl = $('sb-hub-toggle-vinyl-spin');
  if (vinyl) vinyl.setAttribute('aria-checked', state.vinylSpin !== false ? 'true' : 'false');
  const screenoff = $('sb-hub-toggle-screenoff');
  if (screenoff) screenoff.setAttribute('aria-checked', state.screenOffPlayback ? 'true' : 'false');
  const keepawake = $('sb-hub-toggle-keepawake');
  if (keepawake) keepawake.setAttribute('aria-checked', state.keepScreenAwake ? 'true' : 'false');
  const autoplay = $('sb-hub-toggle-autoplay');
  if (autoplay) autoplay.setAttribute('aria-checked', state.autoplay !== false ? 'true' : 'false');

  const favs = Array.isArray(state.likedTracks) ? state.likedTracks.length : 0;
  const favsSub = $('sb-hub-row-sub-favs');
  if (favsSub) favsSub.textContent = `${favs} saved song${favs === 1 ? '' : 's'}`;

  // Install rows follow the legacy PWA install trigger.
  const installLegacy = $('dock-action-install');
  const installHidden = Boolean(installLegacy && installLegacy.classList.contains('hidden'));
  ['sb-hub-row-install', 'sb-hub-row-about-install'].forEach((id) => {
    $(id)?.classList.toggle('hidden', installHidden);
  });

  syncSettingsHubAbout();
  syncSettingsHubSleepTimer();
}

function syncSettingsHubPreviewArt() {
  const img = $('sb-hub-preview-art');
  if (!img) return;
  const track = state.currentTrack
    || (Array.isArray(state.featuredTracks) && state.featuredTracks[0])
    || (typeof HERO_SLIDES !== 'undefined' && Array.isArray(HERO_SLIDES) ? HERO_SLIDES[0] : null);
  if (track) setSafeCoverArt(img, track);
}

function syncSettingsHubPlayerControls() {
  const s = playerUiSettings;
  document.querySelectorAll('#sb-hub-cover-style [data-hub-cover-style]').forEach((btn) => {
    btn.setAttribute('aria-checked', btn.dataset.hubCoverStyle === s.coverStyle ? 'true' : 'false');
  });
  document.querySelectorAll('#sb-hub-cover-fade [data-hub-cover-fade]').forEach((btn) => {
    btn.setAttribute('aria-checked', btn.dataset.hubCoverFade === s.coverFade ? 'true' : 'false');
  });
  document.querySelectorAll('#sb-hub-mini-style [data-hub-mini-style], #sb-hub-layout-mini-style [data-hub-mini-style]').forEach((btn) => {
    btn.setAttribute('aria-checked', btn.dataset.hubMiniStyle === s.miniPlayer ? 'true' : 'false');
  });
  const whole = $('sb-hub-toggle-whole-cover');
  if (whole) whole.setAttribute('aria-checked', s.wholeCover ? 'true' : 'false');
  document.querySelectorAll('#settings-hub [data-hub-toggle="lyrics-art"]').forEach((el) => {
    el.setAttribute('aria-checked', s.albumArtBesideLyrics ? 'true' : 'false');
  });
  const auto = $('sb-hub-toggle-autohide-controls');
  if (auto) auto.setAttribute('aria-checked', s.autoHideControls ? 'true' : 'false');

  const fadeRow = $('sb-hub-fade-row');
  if (fadeRow) fadeRow.classList.toggle('is-disabled', s.coverStyle !== 'full');

  const frame = $('sb-hub-preview-frame');
  if (frame) {
    frame.classList.toggle('is-full', s.coverStyle === 'full');
    frame.classList.toggle('is-whole', s.wholeCover);
    ['short', 'medium', 'long'].forEach((fade) => {
      frame.classList.toggle(`is-fade-${fade}`, s.coverFade === fade);
    });
  }
  const desc = $('sb-hub-preview-desc');
  if (desc) {
    desc.textContent = (s.coverStyle === 'full' && s.wholeCover)
      ? PLAYER_UI_COPY.whole
      : (PLAYER_UI_COPY.cover[s.coverStyle] || PLAYER_UI_COPY.cover.card);
  }
  const coverHint = $('sb-hub-cover-hint');
  if (coverHint) coverHint.textContent = PLAYER_UI_COPY.cover[s.coverStyle] || PLAYER_UI_COPY.cover.card;
  const miniDesc = $('sb-hub-mini-desc');
  if (miniDesc) miniDesc.textContent = PLAYER_UI_COPY.mini[s.miniPlayer] || PLAYER_UI_COPY.mini.full;
  const layoutMiniDesc = $('sb-hub-layout-mini-desc');
  if (layoutMiniDesc) layoutMiniDesc.textContent = PLAYER_UI_COPY.mini[s.miniPlayer] || PLAYER_UI_COPY.mini.full;

  const miniPreview = $('sb-hub-mini-preview');
  if (miniPreview) miniPreview.classList.toggle('is-compact', s.miniPlayer === 'compact');

  const coverLabel = s.coverStyle === 'full' ? 'Full-screen' : 'Card';
  const miniLabel = s.miniPlayer === 'compact' ? 'Compact' : 'Full';
  const playerSub = `${coverLabel} cover · Fade ${s.coverFade}${s.autoHideControls ? ' · Auto-hide' : ''}`;
  const playerSubEl = $('sb-hub-card-sub-player');
  if (playerSubEl) playerSubEl.textContent = playerSub;
  const layoutLinkSub = $('sb-hub-layout-player-sub');
  if (layoutLinkSub) layoutLinkSub.textContent = playerSub;
  const layoutSub = $('sb-hub-card-sub-layout');
  if (layoutSub) {
    layoutSub.textContent = `${miniLabel} mini-player · ${s.albumArtBesideLyrics ? 'Art beside lyrics' : 'One-column lyrics'}`;
  }
}

function syncSettingsHubLyricsControls() {
  const scale = Math.max(70, Math.min(200, Number(lyricsUiSettings && lyricsUiSettings.font_scale) || 100));
  const fontValue = $('sb-hub-lyrics-font-value');
  if (fontValue) fontValue.textContent = `${scale}%`;
  const fontSlider = $('sb-hub-lyrics-font-slider');
  if (fontSlider) {
    if (document.activeElement !== fontSlider) fontSlider.value = String(scale);
    paintSliderFill(fontSlider, scale, false);
  }

  const keep = $('sb-hub-toggle-lyrics-keep-screen');
  if (keep) keep.setAttribute('aria-checked', lyricsUiSettings.keep_screen_on ? 'true' : 'false');
  const line = $('sb-hub-toggle-lyrics-line-in-player');
  if (line) line.setAttribute('aria-checked', lyricsUiSettings.line_in_player ? 'true' : 'false');
  const multi = $('sb-hub-toggle-lyrics-multi-person');
  if (multi) multi.setAttribute('aria-checked', lyricsUiSettings.multi_person ? 'true' : 'false');
  const translation = $('sb-hub-toggle-lyrics-show-translation');
  if (translation) translation.setAttribute('aria-checked', lyricsUiSettings.show_translation ? 'true' : 'false');
  const translit = $('sb-hub-toggle-lyrics-show-transliteration');
  if (translit) translit.setAttribute('aria-checked', lyricsUiSettings.show_transliteration ? 'true' : 'false');

  const bestOn = lyricsUiSettings.timing_mode !== 'provider_order';
  const best = $('sb-hub-toggle-lyrics-best-timing');
  if (best) best.setAttribute('aria-checked', bestOn ? 'true' : 'false');
  const modeDesc = $('sb-hub-lyrics-timing-mode-desc');
  if (modeDesc) {
    modeDesc.textContent = bestOn
      ? 'Best timing from any provider; may ask more of them.'
      : 'Provider order only: the first source with lyrics wins.';
  }

  const ms = clampLyricsOffset(state.lyrics && state.lyrics.offsetMs);
  const timingState = $('sb-hub-lyrics-timing-state');
  if (timingState) timingState.textContent = formatLyricsOffsetBadge(ms);
  const timingSlider = $('sb-hub-lyrics-timing-slider');
  if (timingSlider) {
    if (document.activeElement !== timingSlider) timingSlider.value = String(ms);
    paintSliderFill(timingSlider, ms, true);
  }

  const globalMs = getGlobalLyricsOffset();
  const globalValue = $('sb-hub-lyrics-global-value');
  if (globalValue) globalValue.textContent = formatLyricsOffset(globalMs);
  const globalSlider = $('sb-hub-lyrics-global-slider');
  if (globalSlider) {
    if (document.activeElement !== globalSlider) globalSlider.value = String(globalMs);
    paintSliderFill(globalSlider, globalMs, true);
  }

  const note = $('sb-hub-lyrics-timing-scope-note');
  if (note) {
    if (state.lyrics.hasTrackOffsetOverride) {
      note.textContent = 'Saved for this song. Other songs keep their own timing or the default above.';
    } else if (globalMs !== 0) {
      note.textContent = `Using the default for all songs (${formatLyricsOffset(globalMs)}). Move the slider to set timing just for this song.`;
    } else {
      note.textContent = 'Applies to the current song only. Use the default above for every song.';
    }
  }

  const sub = $('sb-hub-card-sub-lyrics');
  if (sub) {
    const parts = [`Text ${scale}%`, bestOn ? 'Best timing first' : 'Provider order'];
    if (lyricsUiSettings.line_in_player) parts.push('Line in player');
    sub.textContent = parts.join(' · ');
  }
}

function syncSettingsHubSearchScreen() {
  const recents = getRecentSearches();
  const list = $('sb-hub-recents-list');
  if (list) {
    list.innerHTML = '';
    const clockIcon = (typeof SB_ICON !== 'undefined' && SB_ICON.clock) ? SB_ICON.clock : '';
    recents.forEach((q) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'sb-hub-chip';
      chip.dataset.hubRecentQuery = q;
      chip.setAttribute('aria-label', `Search again for ${q}`);
      chip.innerHTML = `${clockIcon}<span>${escapeHTML(q)}</span>`;
      list.appendChild(chip);
    });
  }
  $('sb-hub-clear-recents')?.classList.toggle('hidden', recents.length === 0);
  $('sb-hub-recents-empty')?.classList.toggle('hidden', recents.length > 0);

  const cacheCount = Object.keys(readSearchCacheMap()).length;
  const summary = $('sb-hub-cache-summary');
  if (summary) {
    summary.textContent = cacheCount === 1 ? '1 search cached.' : `${cacheCount} searches cached.`;
  }

  const homeSub = $('sb-hub-card-sub-search');
  if (homeSub) {
    homeSub.textContent = recents.length
      ? `${recents.length} recent search${recents.length === 1 ? '' : 'es'}`
      : 'No recent searches';
  }
}

function normalizeHubLyricsTab(tab) {
  return (tab === 'sources' || tab === 'language') ? tab : 'reading';
}

function applySettingsHubLyricsTabUI() {
  const tab = normalizeHubLyricsTab(settingsHubLyricsTab);
  settingsHubLyricsTab = tab;
  document.querySelectorAll('#sb-hub-lyrics-tabs [data-hub-lyrics-tab]').forEach((btn) => {
    const active = btn.dataset.hubLyricsTab === tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
  });
  document.querySelectorAll('#settings-hub [data-hub-lyrics-panel]').forEach((panel) => {
    panel.classList.toggle('hidden', panel.dataset.hubLyricsPanel !== tab);
  });
  syncSettingsHubLyricsControls();
}

function setSettingsHubLyricsTab(tab) {
  settingsHubLyricsTab = normalizeHubLyricsTab(tab);
  applySettingsHubLyricsTabUI();
  const body = $('sb-hub-body');
  if (body) body.scrollTop = 0;
}

function ensureSettingsHubFocus() {
  const hub = $('settings-hub');
  if (!hub || hub.classList.contains('hidden')) return;
  const active = document.activeElement;
  if (active && active !== document.body && isFocusableVisible(active)) return;
  const back = $('sb-hub-back');
  const close = $('sb-hub-close');
  const target = isFocusableVisible(back) ? back : (isFocusableVisible(close) ? close : null);
  if (target) {
    try { target.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
  }
}

// Provider rows are rebuilt whenever a provider is moved or toggled, so put
// keyboard focus back on the same provider's control once the list settles.
function focusSettingsHubProviderControl(providerId, moveDir = null) {
  const hub = $('settings-hub');
  if (!hub || hub.classList.contains('hidden')) return;
  const id = String(providerId || '');
  let row = null;
  document.querySelectorAll('#sb-hub-lyrics-providers-list .lyrics-provider-row').forEach((candidate) => {
    if (!row && String(candidate.dataset.providerId || '') === id) row = candidate;
  });
  if (row) {
    const move = (dir) => row.querySelector(`[data-provider-move="${dir}"]:not(:disabled)`);
    const toggle = row.querySelector('[data-provider-toggle]');
    const candidates = [];
    const push = (el) => { if (el && !candidates.includes(el)) candidates.push(el); };
    if (moveDir === 'up' || moveDir === 'down') {
      push(move(moveDir));
      push(move(moveDir === 'up' ? 'down' : 'up'));
      push(toggle);
    } else {
      push(toggle);
      push(move('up'));
      push(move('down'));
    }
    const target = candidates.find((el) => isFocusableVisible(el));
    if (target) {
      try { target.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
      if (document.activeElement === target) return;
    }
  }
  ensureSettingsHubFocus();
}

function refreshSettingsHub() {
  syncSettingsHubDynamic();
  syncSettingsHubPlayerControls();
  syncSettingsHubPreviewArt();
  syncSettingsHubLyricsControls();
  syncSettingsHubSleepTimer();
  syncSettingsHubSearchScreen();
  syncSettingsHubAbout();
  applySettingsHubLyricsTabUI();
  if (settingsHubSearchMode) {
    const input = $('sb-hub-search-input');
    const q = input ? input.value.trim() : '';
    if (q) renderSettingsHubSearchResults(q);
  }
}

// ---- Open / close -----------------------------------------------------------
function openSettingsHub(triggerEl = null) {
  const hub = $('settings-hub');
  if (!hub) return;
  if (triggerEl) settingsHubLastTrigger = triggerEl;
  if (isSettingsHubOpen()) {
    refreshSettingsHub();
    return;
  }
  settingsHubHistory = [];
  settingsHubSearchMode = false;
  settingsHubSearchReturn = 'home';
  settingsHubLyricsTab = 'reading';
  clearSettingsHubSearchChrome();
  clearSettingsHubHighlight();
  settingsHubScreen = 'home';
  refreshSettingsHub();
  renderSettingsHubScreen();
  const body = $('sb-hub-body');
  if (body) body.scrollTop = 0;
  openAccessibleModal(hub, $('sb-hub-close'), triggerEl || settingsHubLastTrigger || null);
}

function closeSettingsHub() {
  const hub = $('settings-hub');
  if (!hub || hub.classList.contains('hidden')) return;
  clearSettingsHubHighlight();
  settingsHubSearchMode = false;
  clearSettingsHubSearchChrome();
  closeAccessibleModal(hub);
}

// ---- Toggles, sliders, resets ----------------------------------------------
function handleSettingsHubToggle(el) {
  const kind = el && el.dataset ? el.dataset.hubToggle : '';
  if (!kind) return;
  if (kind === 'vinyl-spin') {
    state.vinylSpin = !(state.vinylSpin !== false);
    localStorage.setItem('songbuddy_vinyl_spin', state.vinylSpin ? 'true' : 'false');
    syncVinylSpinPreference();
    showToastNotification(`Spinning vinyl ${state.vinylSpin ? 'on' : 'off'}`);
  } else if (kind === 'lyrics-art') {
    updatePlayerUiSettings({ albumArtBesideLyrics: !playerUiSettings.albumArtBesideLyrics });
  } else if (kind === 'whole-cover') {
    updatePlayerUiSettings({ wholeCover: !playerUiSettings.wholeCover });
  } else if (kind === 'autohide-controls') {
    updatePlayerUiSettings({ autoHideControls: !playerUiSettings.autoHideControls });
  } else if (kind === 'autoplay') {
    state.autoplay = !(state.autoplay !== false);
    localStorage.setItem('songbuddy_autoplay', state.autoplay ? 'true' : 'false');
    const sw = $('queue-autoplay-switch');
    if (sw) sw.checked = state.autoplay;
    showToastNotification(`Autoplay ${state.autoplay ? 'Enabled' : 'Disabled'}`);
    renderQueueDrawer();
  } else if (kind === 'screenoff') {
    toggleScreenOffMode();
  } else if (kind === 'keepawake') {
    state.keepScreenAwake = !state.keepScreenAwake;
    localStorage.setItem('songbuddy_keepawake', state.keepScreenAwake ? 'true' : 'false');
    if (state.keepScreenAwake) requestScreenWakeLock();
    else releaseScreenWakeLock();
    showToastNotification(`Keep screen on ${state.keepScreenAwake ? 'enabled' : 'disabled'}`);
  } else if (kind === 'lyrics-keep-screen') {
    saveLyricsSettingsPatch({ keep_screen_on: !lyricsUiSettings.keep_screen_on });
  } else if (kind === 'lyrics-line-in-player') {
    saveLyricsSettingsPatch({ line_in_player: !lyricsUiSettings.line_in_player });
  } else if (kind === 'lyrics-multi-person') {
    saveLyricsSettingsPatch({ multi_person: !lyricsUiSettings.multi_person });
  } else if (kind === 'lyrics-translation') {
    saveLyricsSettingsPatch({ show_translation: !lyricsUiSettings.show_translation });
  } else if (kind === 'lyrics-transliteration') {
    saveLyricsSettingsPatch({ show_transliteration: !lyricsUiSettings.show_transliteration });
  } else if (kind === 'lyrics-best-timing') {
    const nextMode = lyricsUiSettings.timing_mode === 'provider_order' ? 'best_timing' : 'provider_order';
    saveLyricsSettingsPatch({ timing_mode: nextMode });
  }
  syncSettingsHubDynamic();
  syncSettingsHubPlayerControls();
  syncSettingsHubLyricsControls();
}

function handleSettingsHubReset(kind) {
  if (kind === 'lyrics-font') {
    saveLyricsSettingsPatch({ font_scale: 100 }, { silent: true });
  } else if (kind === 'lyrics-timing') {
    setLyricsOffsetMs(0, { markOverride: Boolean(state.lyrics.trackKey) });
    if (state.currentTrack) persistTrackLyricsOffset(0);
  } else if (kind === 'lyrics-global') {
    saveLyricsSettingsPatch({ global_offset_ms: 0 }, { silent: true });
  }
}

// ---- Actions ----------------------------------------------------------------
function runSettingsHubTrackSearch(query) {
  const q = String(query || '').trim();
  if (!q) return;
  if (isMobileTabLayout()) {
    const top = $('search-input');
    if (top) top.value = q;
    openMobileSearch(q, { focusInput: false });
    return;
  }
  const input = $('search-input');
  if (input) input.value = q;
  handleSearch(q, true);
}

function runSettingsHubRecentSearch(query) {
  const q = String(query || '').trim();
  if (!q) return;
  closeSettingsHub();
  runSettingsHubTrackSearch(q);
}

function runSettingsHubAction(action, triggerEl = null) {
  if (!action) return;
  if (action === 'clear-recents') {
    saveRecentSearches([]);
    renderRecentSearches();
    syncSettingsHubSearchScreen();
    showToastNotification('Recent searches cleared');
    ensureSettingsHubFocus();
    return;
  }
  if (action === 'clear-search-cache') {
    try { localStorage.removeItem(SEARCH_CACHE_KEY); } catch (e) { /* ignore */ }
    syncSettingsHubSearchScreen();
    showToastNotification('Offline search cache cleared');
    ensureSettingsHubFocus();
    return;
  }
  if (action === 'profile-edit') {
    openProfileEditSheet(triggerEl || $('sb-hub-close'));
    return;
  }

  closeSettingsHub();
  const returnTrigger = (settingsHubLastTrigger && isFocusableVisible(settingsHubLastTrigger))
    ? settingsHubLastTrigger
    : ($('user-profile-pill') || null);

  switch (action) {
    case 'favs':
      if (isMobileTabLayout()) {
        showMobileExploreTab('dock-btn-home');
        switchView('library', 'favourites');
      } else {
        switchView('library');
        updateDockActive('dock-btn-music');
      }
      break;
    case 'stats':
      openStatsModal(returnTrigger);
      break;
    case 'bluetooth':
      openBluetoothModal(returnTrigger);
      break;
    case 'cinema':
      toggleCinemaAmbilight();
      break;
    case 'updates':
      openAppUpdateModal(returnTrigger);
      break;
    case 'install':
      handlePWAInstallClick();
      break;
    case 'sleep-timer':
      openSleepTimerSheet(returnTrigger);
      break;
    case 'account-sync':
      syncCloudNow();
      break;
    case 'account-auth':
      openAuthModal(returnTrigger);
      break;
    case 'account-export':
      exportLibraryBackup();
      break;
    case 'account-server':
      if (typeof window.openServerSettings === 'function') window.openServerSettings();
      break;
    case 'account-logout':
      logoutUser();
      break;
    default:
      break;
  }
}

// ---- Init -------------------------------------------------------------------
function initSettingsHub() {
  if (settingsHubBound) return;
  settingsHubBound = true;

  const hub = $('settings-hub');
  if (!hub) return;

  // Entry points
  $('dock-action-settings')?.addEventListener('click', () => {
    toggleDockUserPopover(true);
    openSettingsHub($('dock-btn-user'));
  });
  $('btn-menu-settings')?.addEventListener('click', () => {
    closeUserDropdown();
    openSettingsHub($('user-profile-pill'));
  });

  // Close / back / search chrome
  $('settings-hub-backdrop')?.addEventListener('click', () => closeSettingsHub());
  $('sb-hub-close')?.addEventListener('click', () => closeSettingsHub());
  $('sb-hub-back')?.addEventListener('click', () => settingsHubBack());
  $('sb-hub-search-toggle')?.addEventListener('click', () => openSettingsHubSearch());
  $('sb-hub-search-cancel')?.addEventListener('click', () => exitSettingsHubSearch());
  $('sb-hub-search-clear')?.addEventListener('click', () => {
    const input = $('sb-hub-search-input');
    if (!input) return;
    input.value = '';
    handleSettingsHubSearchInput();
    try { input.focus({ preventScroll: true }); } catch (e) { try { input.focus(); } catch (err) { /* ignore */ } }
  });

  const searchInput = $('sb-hub-search-input');
  searchInput?.addEventListener('input', () => handleSettingsHubSearchInput());
  searchInput?.addEventListener('search', () => handleSettingsHubSearchInput());
  searchInput?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    if (settingsHubCurrentResults.length) selectSettingsHubResult(0);
  });

  // Hub click delegation
  hub.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;

    const resultBtn = target.closest('[data-hub-result-index]');
    if (resultBtn && hub.contains(resultBtn)) {
      selectSettingsHubResult(resultBtn.dataset.hubResultIndex);
      return;
    }
    const chip = target.closest('[data-hub-recent-query]');
    if (chip && hub.contains(chip)) {
      runSettingsHubRecentSearch(chip.dataset.hubRecentQuery);
      return;
    }
    const providerMove = target.closest('#sb-hub-lyrics-providers-list [data-provider-move]');
    if (providerMove && hub.contains(providerMove)) {
      const providerId = providerMove.dataset.providerId;
      const moveDir = providerMove.dataset.providerMove;
      Promise.resolve(moveLyricsProvider(providerId, moveDir)).catch(() => {}).then(() => focusSettingsHubProviderControl(providerId, moveDir));
      focusSettingsHubProviderControl(providerId, moveDir);
      return;
    }
    const providerToggle = target.closest('#sb-hub-lyrics-providers-list [data-provider-toggle]');
    if (providerToggle && hub.contains(providerToggle)) {
      const providerId = providerToggle.dataset.providerToggle;
      Promise.resolve(toggleLyricsProvider(providerId)).catch(() => {}).then(() => focusSettingsHubProviderControl(providerId, null));
      focusSettingsHubProviderControl(providerId, null);
      return;
    }
    const go = target.closest('[data-hub-go]');
    if (go && hub.contains(go)) {
      showSettingsHubScreen(go.dataset.hubGo);
      return;
    }
    const actionEl = target.closest('[data-hub-action]');
    if (actionEl && hub.contains(actionEl)) {
      if (actionEl.dataset.hubAction === 'profile-edit') {
        openProfileEditSheet(actionEl);
        return;
      }
      runSettingsHubAction(actionEl.dataset.hubAction, actionEl);
      return;
    }
    const coverBtn = target.closest('[data-hub-cover-style]');
    if (coverBtn && hub.contains(coverBtn)) {
      updatePlayerUiSettings({ coverStyle: coverBtn.dataset.hubCoverStyle });
      return;
    }
    const fadeBtn = target.closest('[data-hub-cover-fade]');
    if (fadeBtn && hub.contains(fadeBtn)) {
      if (playerUiSettings.coverStyle === 'full') {
        updatePlayerUiSettings({ coverFade: fadeBtn.dataset.hubCoverFade });
      }
      return;
    }
    const miniBtn = target.closest('[data-hub-mini-style]');
    if (miniBtn && hub.contains(miniBtn)) {
      updatePlayerUiSettings({ miniPlayer: miniBtn.dataset.hubMiniStyle });
      return;
    }
    const toggle = target.closest('[data-hub-toggle]');
    if (toggle && hub.contains(toggle)) {
      handleSettingsHubToggle(toggle);
      return;
    }
    const tab = target.closest('[data-hub-lyrics-tab]');
    if (tab && hub.contains(tab)) {
      setSettingsHubLyricsTab(tab.dataset.hubLyricsTab);
      return;
    }
    const reset = target.closest('[data-hub-reset]');
    if (reset && hub.contains(reset)) {
      handleSettingsHubReset(reset.dataset.hubReset);
      return;
    }
  });

  // Lyrics sliders
  const fontSlider = $('sb-hub-lyrics-font-slider');
  fontSlider?.addEventListener('input', () => {
    const val = Math.max(70, Math.min(200, Math.round(Number(fontSlider.value) || 100)));
    lyricsUiSettings = normalizeLyricsSettings(Object.assign({}, lyricsUiSettings, { font_scale: val }));
    applyLyricsSettings({ font_scale: val });
  });
  fontSlider?.addEventListener('change', () => {
    const val = Math.max(70, Math.min(200, Math.round(Number(fontSlider.value) || 100)));
    saveLyricsSettingsPatch({ font_scale: val }, { silent: true });
  });

  const timingSlider = $('sb-hub-lyrics-timing-slider');
  timingSlider?.addEventListener('input', () => {
    setLyricsOffsetMs(clampLyricsOffset(Number(timingSlider.value) || 0), { markOverride: true });
  });
  timingSlider?.addEventListener('change', () => {
    const next = clampLyricsOffset(Number(timingSlider.value) || 0);
    setLyricsOffsetMs(next, { markOverride: true });
    if (state.currentTrack) persistTrackLyricsOffset(next);
  });

  const globalSlider = $('sb-hub-lyrics-global-slider');
  globalSlider?.addEventListener('input', () => {
    const val = clampLyricsOffset(Number(globalSlider.value) || 0);
    lyricsUiSettings = normalizeLyricsSettings(Object.assign({}, lyricsUiSettings, { global_offset_ms: val }));
    saveLocalLyricsSettings();
    applyLyricsSettings({ global_offset_ms: val });
  });
  globalSlider?.addEventListener('change', () => {
    saveLyricsSettingsPatch({ global_offset_ms: clampLyricsOffset(Number(globalSlider.value) || 0) }, { silent: true });
  });

  // Capture phase: Escape steps back inside the hub (search -> back -> close).
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const editSheet = $('profile-edit-sheet');
    if (editSheet && !editSheet.classList.contains('hidden')) return; // Edit profile closes itself first.
    const overlay = $('settings-hub');
    if (!overlay || overlay.classList.contains('hidden')) return;
    e.preventDefault();
    e.stopPropagation();
    if (settingsHubSearchMode) {
      exitSettingsHubSearch();
    } else if (settingsHubScreen !== 'home') {
      settingsHubBack();
    } else {
      closeSettingsHub();
    }
  }, true);

  initProfileEditSheet();
  refreshSettingsHub();
}

window.SongBuddySettings = {
  open: (trigger) => openSettingsHub(trigger || null),
  close: () => closeSettingsHub(),
  go: (screen, opts) => showSettingsHubScreen(screen, opts || {}),
  getScreen: () => settingsHubScreen,
  back: () => settingsHubBack(),
  refresh: () => refreshSettingsHub(),
  openSearch: () => openSettingsHubSearch(),
  exitSearch: () => exitSettingsHubSearch(),
  search: (query) => {
    if (!isSettingsHubOpen()) return;
    if (!settingsHubSearchMode) openSettingsHubSearch();
    const input = $('sb-hub-search-input');
    if (input) input.value = String(query || '');
    handleSettingsHubSearchInput();
  },
  getIndex: () => SETTINGS_HUB_INDEX.slice()
};


// ============================================================================
// ONBOARDING (Step E)
// First-run welcome flow shown after the native welcome screen hands off to
// MainActivity. Completion is stored locally; the native welcome is untouched.
// ============================================================================
const ONBOARDING_STORAGE_KEY = 'songbuddy_onboarding_v1';
const ONBOARDING_STEP_COUNT = 4;

let onboardingInitialized = false;
let onboardingStep = 0;
let onboardingReturnFocus = null;
let onboardingNotifyState = 'off';
let onboardingNotifyRequestId = 0;

const ONBOARDING_NOTIFY_COPY = {
  off: "Notifications are off. Turn them on to see what's playing.",
  requesting: 'Waiting for your answer…',
  granted: 'Notifications are on. Playback controls will show up on your lock screen and in the notification shade.',
  denied: 'Notifications are blocked for SongBuddy right now. You can still allow them later in your device settings.',
  unsupported: "This device can't show system notifications — playback still works inside the app."
};

function isOnboardingCompleted() {
  try {
    return localStorage.getItem(ONBOARDING_STORAGE_KEY) === 'done';
  } catch (e) {
    return false;
  }
}

function markOnboardingCompleted() {
  try {
    localStorage.setItem(ONBOARDING_STORAGE_KEY, 'done');
  } catch (e) {
    /* Storage can be unavailable in private modes; onboarding still closes. */
  }
}

function isOnboardingOpen() {
  const overlay = $('onboarding-overlay');
  return !!(overlay && !overlay.classList.contains('hidden'));
}

function setOnboardingStep(step, opts = {}) {
  const overlay = $('onboarding-overlay');
  if (!overlay) return;
  const total = ONBOARDING_STEP_COUNT;
  const next = Math.max(0, Math.min(total - 1, Number(step) || 0));
  const changed = next !== onboardingStep;
  onboardingStep = next;

  overlay.querySelectorAll('.sb-onboard-step').forEach((section) => {
    const active = (Number(section.dataset.onboardStep) || 0) === next;
    section.classList.toggle('hidden', !active);
    section.setAttribute('aria-hidden', active ? 'false' : 'true');
  });

  const title = $('sb-onboard-title-' + next);
  const desc = $('sb-onboard-desc-' + next);
  if (title) overlay.setAttribute('aria-labelledby', title.id);
  if (desc) overlay.setAttribute('aria-describedby', desc.id);

  const backBtn = $('sb-onboard-back');
  if (backBtn) {
    backBtn.classList.toggle('hidden', next === 0);
    backBtn.disabled = next === 0;
  }

  const count = $('sb-onboard-count');
  if (count) count.textContent = `${next + 1} / ${total}`;

  const dots = $('sb-onboard-dots');
  if (dots) {
    dots.setAttribute('aria-valuenow', String(next + 1));
    dots.setAttribute('aria-valuetext', `Page ${next + 1} of ${total}`);
    dots.querySelectorAll('.sb-onboard-dot').forEach((dot, i) => {
      dot.classList.toggle('is-active', i === next);
      dot.classList.toggle('is-done', i < next);
    });
  }

  const nextBtn = $('sb-onboard-next');
  const nextLabel = $('sb-onboard-next-label');
  const isLast = next === total - 1;
  if (nextLabel) nextLabel.textContent = isLast ? 'Start listening' : 'Next';
  if (nextBtn) {
    nextBtn.setAttribute('aria-label', isLast ? 'Start listening' : `Next page, ${next + 2} of ${total}`);
  }

  const live = $('sb-onboard-live');
  if (live && opts.announce !== false) {
    const heading = title ? title.textContent.trim() : '';
    live.textContent = `Page ${next + 1} of ${total}: ${heading}`;
  }

  if (changed) {
    const stage = $('sb-onboard-stage');
    if (stage) stage.scrollTop = 0;
  }
}

function getOnboardingFocusable() {
  const overlay = $('onboarding-overlay');
  if (!overlay) return [];
  return Array.from(overlay.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'))
    .filter((el) => isFocusableVisible(el));
}

function ensureOnboardingFocus() {
  const overlay = $('onboarding-overlay');
  if (!overlay || overlay.classList.contains('hidden')) return;
  const active = document.activeElement;
  if (active && overlay.contains(active) && isFocusableVisible(active)) return;
  const nextBtn = $('sb-onboard-next');
  const target = (nextBtn && isFocusableVisible(nextBtn)) ? nextBtn : getOnboardingFocusable()[0];
  if (target) {
    try { target.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
  }
}

function onboardingBack() {
  if (!isOnboardingOpen() || onboardingStep <= 0) return;
  const active = document.activeElement;
  setOnboardingStep(onboardingStep - 1, { announce: true });
  // The back button hides on page 0, so hand focus to Next when needed.
  const nextBtn = $('sb-onboard-next');
  const lostFocus = onboardingStep === 0 || !active || active === document.body || !isFocusableVisible(active) || !isOnboardingOpen();
  if (lostFocus && nextBtn) {
    try { nextBtn.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
  }
}

function handleOnboardingKeydown(e) {
  if (!isOnboardingOpen()) return;
  if (e.key === 'Escape') {
    if (e.repeat) return;
    e.preventDefault();
    e.stopPropagation();
    completeOnboarding('escape');
    return;
  }
  if (e.key !== 'Tab') return;
  const focusables = getOnboardingFocusable();
  if (!focusables.length) {
    e.preventDefault();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement;
  if (!active || !focusables.includes(active)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus({ preventScroll: true });
    return;
  }
  if (e.shiftKey && active === first) {
    e.preventDefault();
    last.focus({ preventScroll: true });
  } else if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus({ preventScroll: true });
  }
}

function openOnboarding(opts = {}) {
  const overlay = $('onboarding-overlay');
  if (!overlay) return false;
  const alreadyOpen = isOnboardingOpen();
  if (!alreadyOpen) {
    const active = document.activeElement;
    onboardingReturnFocus = (active && active !== document.body && !overlay.contains(active) && isFocusableVisible(active))
      ? active
      : null;
    // Onboarding owns the whole screen: dismiss competing popovers/sheets.
    if (typeof closeUserDropdown === 'function') closeUserDropdown();
    if (typeof isSettingsHubOpen === 'function' && isSettingsHubOpen() && typeof closeSettingsHub === 'function') {
      closeSettingsHub();
    }
    document.body.classList.remove('dock-popover-open');
    const dockPopover = $('dock-user-popover');
    if (dockPopover) dockPopover.classList.add('hidden');
    overlay.classList.remove('hidden');
    overlay.setAttribute('aria-hidden', 'false');
    document.body.classList.add('sb-onboard-open');
  }

  onboardingStep = -1;
  const requested = Number.isFinite(Number(opts.step)) ? Number(opts.step) : 0;
  setOnboardingStep(requested, { announce: false });
  const live = $('sb-onboard-live');
  if (live) {
    const heading = $('sb-onboard-title-' + onboardingStep);
    live.textContent = `Page ${onboardingStep + 1} of ${ONBOARDING_STEP_COUNT}: ${heading ? heading.textContent.trim() : ''}`;
  }

  onboardingNotifyRequestId += 1;
  onboardingNotifyState = 'off';
  syncOnboardingNotificationUI();
  refreshOnboardingNotificationState();
  ensureOnboardingFocus();
  return true;
}

function completeOnboarding(reason = 'done') {
  const overlay = $('onboarding-overlay');
  if (!overlay) return false;
  const wasOpen = isOnboardingOpen();
  markOnboardingCompleted();
  if (!wasOpen) return false;

  overlay.classList.add('hidden');
  overlay.setAttribute('aria-hidden', 'true');
  overlay.dataset.lastCloseReason = String(reason || 'done');
  document.body.classList.remove('sb-onboard-open');
  const live = $('sb-onboard-live');
  if (live) live.textContent = '';

  const prev = onboardingReturnFocus;
  onboardingReturnFocus = null;
  let target = (prev && isFocusableVisible(prev)) ? prev : null;
  if (!target) {
    const selectors = isMobileTabLayout()
      ? ['dock-btn-home', 'dock-btn-music', 'search-input']
      : ['user-profile-pill', 'search-input', 'btn-menu-settings'];
    for (const id of selectors) {
      const el = $(id);
      if (isFocusableVisible(el)) { target = el; break; }
    }
  }
  if (target) {
    try { target.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
  }
  return true;
}

function getOnboardingNotifyElements() {
  return {
    card: $('sb-onboard-perm-card'),
    status: $('sb-onboard-notify-status'),
    btn: $('sb-onboard-notify-btn'),
    btnLabel: $('sb-onboard-notify-btn-label'),
    done: $('sb-onboard-notify-done')
  };
}

function syncOnboardingNotificationUI() {
  const { card, status, btn, btnLabel, done } = getOnboardingNotifyElements();
  const state = onboardingNotifyState;
  const hadBtnFocus = !!(btn && document.activeElement === btn);

  if (card) card.dataset.notifyState = state;
  if (status) status.textContent = ONBOARDING_NOTIFY_COPY[state] || ONBOARDING_NOTIFY_COPY.off;

  if (btn) {
    const showBtn = state === 'off' || state === 'denied' || state === 'requesting';
    btn.classList.toggle('hidden', !showBtn);
    btn.disabled = state === 'requesting';
    btn.setAttribute('aria-busy', state === 'requesting' ? 'true' : 'false');
    if (hadBtnFocus && (btn.disabled || !showBtn)) {
      // Hiding or disabling the button drops focus to <body>; land keyboard users on Next.
      const nextBtn = $('sb-onboard-next');
      if (nextBtn) {
        try { nextBtn.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
      }
    }
  }
  if (btnLabel) {
    btnLabel.textContent = state === 'requesting'
      ? 'Waiting for permission…'
      : (state === 'denied' ? 'Try again' : 'Allow notifications');
  }
  if (done) {
    const showDone = state === 'granted';
    done.classList.toggle('hidden', !showDone);
    done.setAttribute('aria-hidden', showDone ? 'false' : 'true');
  }
}

function detectOnboardingNotificationState() {
  const plugin = getNativePlaybackPlugin();
  if (plugin && typeof plugin.getStatus === 'function') {
    return Promise.resolve(plugin.getStatus())
      .then((status) => (status && status.notificationPermission === true ? 'granted' : 'off'))
      .catch(() => 'off');
  }
  if (typeof Notification === 'undefined') return Promise.resolve('unsupported');
  if (Notification.permission === 'granted') return Promise.resolve('granted');
  if (Notification.permission === 'denied') return Promise.resolve('denied');
  return Promise.resolve('off');
}

function refreshOnboardingNotificationState() {
  if (onboardingNotifyState === 'requesting') return Promise.resolve(onboardingNotifyState);
  const reqId = ++onboardingNotifyRequestId;
  return detectOnboardingNotificationState().then((state) => {
    if (reqId !== onboardingNotifyRequestId) return onboardingNotifyState;
    if (onboardingNotifyState === 'requesting') return onboardingNotifyState;
    onboardingNotifyState = state;
    syncOnboardingNotificationUI();
    return state;
  });
}

function requestOnboardingNotifications() {
  if (onboardingNotifyState === 'requesting' || onboardingNotifyState === 'granted') {
    return Promise.resolve(onboardingNotifyState);
  }

  const plugin = getNativePlaybackPlugin();
  if (plugin && typeof plugin.requestNotificationPermission === 'function') {
    onboardingNotifyState = 'requesting';
    syncOnboardingNotificationUI();
    // Onboarding asked explicitly, so playback should not prompt a second time.
    nativePlaybackPermissionRequested = true;
    const reqId = ++onboardingNotifyRequestId;
    return Promise.resolve(plugin.requestNotificationPermission()).then((res) => {
      const granted = !!(res && res.granted);
      if (reqId === onboardingNotifyRequestId && onboardingNotifyState === 'requesting') {
        onboardingNotifyState = granted ? 'granted' : 'denied';
        syncOnboardingNotificationUI();
        if (granted) refreshNativeNotificationIfGranted();
      }
      return onboardingNotifyState;
    }).catch(() => {
      if (reqId === onboardingNotifyRequestId && onboardingNotifyState === 'requesting') {
        onboardingNotifyState = 'denied';
        syncOnboardingNotificationUI();
      }
      return onboardingNotifyState;
    });
  }

  if (typeof Notification === 'undefined') {
    onboardingNotifyState = 'unsupported';
    syncOnboardingNotificationUI();
    return Promise.resolve(onboardingNotifyState);
  }
  if (Notification.permission === 'granted') {
    onboardingNotifyState = 'granted';
    syncOnboardingNotificationUI();
    return Promise.resolve(onboardingNotifyState);
  }
  if (Notification.permission === 'denied') {
    onboardingNotifyState = 'denied';
    syncOnboardingNotificationUI();
    return Promise.resolve(onboardingNotifyState);
  }

  onboardingNotifyState = 'requesting';
  syncOnboardingNotificationUI();
  const reqId = ++onboardingNotifyRequestId;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (permission) => {
      if (settled) return;
      settled = true;
      if (reqId === onboardingNotifyRequestId && onboardingNotifyState === 'requesting') {
        onboardingNotifyState = permission === 'granted'
          ? 'granted'
          : (permission === 'denied' ? 'denied' : 'off');
        syncOnboardingNotificationUI();
      }
      resolve(onboardingNotifyState);
    };
    try {
      const maybePromise = Notification.requestPermission(finish);
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(finish).catch(() => finish(Notification.permission));
      }
    } catch (e) {
      finish(Notification.permission);
    }
  });
}

function initOnboarding() {
  if (onboardingInitialized) return;
  const overlay = $('onboarding-overlay');
  if (!overlay) return;
  onboardingInitialized = true;

  $('sb-onboard-next')?.addEventListener('click', () => {
    if (onboardingStep >= ONBOARDING_STEP_COUNT - 1) {
      completeOnboarding('finish');
    } else {
      setOnboardingStep(onboardingStep + 1, { announce: true });
    }
  });
  $('sb-onboard-back')?.addEventListener('click', onboardingBack);
  $('sb-onboard-skip')?.addEventListener('click', () => completeOnboarding('skip'));
  $('sb-onboard-notify-btn')?.addEventListener('click', () => {
    requestOnboardingNotifications();
  });

  document.addEventListener('keydown', handleOnboardingKeydown, true);
  window.addEventListener('focus', () => {
    if (isOnboardingOpen() && onboardingNotifyState !== 'requesting') {
      refreshOnboardingNotificationState();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && isOnboardingOpen() && onboardingNotifyState !== 'requesting') {
      refreshOnboardingNotificationState();
    }
  });

  // Auto-open on first run unless the native welcome already routed to sign-in.
  const authOverlay = $('auth-overlay');
  const authOpen = !!(authOverlay && !authOverlay.classList.contains('hidden'));
  if (!isOnboardingCompleted() && !authOpen) {
    openOnboarding({ auto: true });
  }
}

window.SongBuddyOnboarding = {
  open: (opts) => openOnboarding(opts || {}),
  close: (reason) => completeOnboarding(reason || 'api'),
  next: () => {
    if (!isOnboardingOpen()) return false;
    if (onboardingStep >= ONBOARDING_STEP_COUNT - 1) return completeOnboarding('finish');
    setOnboardingStep(onboardingStep + 1, { announce: true });
    return true;
  },
  back: () => {
    onboardingBack();
    return isOnboardingOpen();
  },
  skip: () => completeOnboarding('skip'),
  goTo: (step) => setOnboardingStep(step, { announce: true }),
  getStep: () => onboardingStep,
  getStepCount: () => ONBOARDING_STEP_COUNT,
  isOpen: () => isOnboardingOpen(),
  isCompleted: () => isOnboardingCompleted(),
  reset: () => {
    try { localStorage.removeItem(ONBOARDING_STORAGE_KEY); } catch (e) { /* ignore */ }
  },
  refreshNotificationState: () => refreshOnboardingNotificationState(),
  requestNotifications: () => requestOnboardingNotifications(),
  getNotificationState: () => onboardingNotifyState
};

// Start application when DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initApp);
} else {
  initApp();
}
