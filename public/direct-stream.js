/**
 * SongBuddy Direct Stream — on-device YouTube resolution for native shells.
 *
 * Loaded as a plain (non-module) script before app.js. On the Capacitor Android
 * shell it resolves a full-range googlevideo audio URL straight from the
 * VISIONOS InnerTube endpoint through the native HTTP plugin (CapacitorHttp),
 * so audio playback never round-trips through /api/stream.
 *
 * On the web (or whenever resolution fails) every entry point fails open:
 * `resolve()` returns null and the caller falls back to the backend flow.
 *
 * Public API (window.SBDirectStream):
 *   isNative()                     -> boolean
 *   resolve(videoId, quality)      -> Promise<result|null>  (native only, never throws)
 *   prefetch(videoId, quality)     -> Promise<result|null>  (fire-and-forget friendly)
 *   invalidate(videoId, quality?)  -> boolean               (drops URL + visitor identity)
 *   cached(videoId, quality)       -> result|null           (fresh cached URL only)
 *
 * Pure helpers (visitor/cookie parsing, format selection, cache keys/expiry)
 * are exported too and unit-tested under Node via `node --test`.
 */
(function (root, factory) {
  var api = factory(root || {});
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.SBDirectStream = api;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function (root) {
  'use strict';

  var VISIONOS_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 '
    + '(KHTML, like Gecko) Version/26.0 Safari/605.1.15';
  var DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
    + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  var WATCH_URL = 'https://www.youtube.com/watch?v=kTJczUoc26U&hl=en';
  var PLAYER_URL = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';

  // Visitor + watch cookies are recycled every 10 minutes: googlevideo silently
  // caps VISIONOS URLs minted from an aged visitor session (later ranges 403).
  var VISITOR_TTL_MS = 10 * 60 * 1000;
  var VISITOR_STORAGE_KEY = 'sb_direct_visitor_v1';

  // Direct URL cache: sb_direct_v1:<videoId>:<quality>
  var URL_CACHE_PREFIX = 'sb_direct_v1:';
  var URL_CACHE_INDEX_KEY = 'sb_direct_url_index_v1';
  var URL_CACHE_MARGIN_MS = 60 * 1000;
  var URL_CACHE_MAX = 100;

  // Time budget. A cold resolve must fail open to the backend within ~8 s even
  // when the visitor watch page is slow (observed 2-19 s on some networks).
  var TOTAL_BUDGET_MS = 8000;
  var WATCH_TIMEOUT_MS = 4500;
  var PLAYER_TIMEOUT_MS = 6000;
  var CONNECT_TIMEOUT_MS = 4000;
  var MIN_REQUEST_MS = 300;
  var MIN_RETRY_BUDGET_MS = 1500;

  var COOKIE_ATTRIBUTES = {
    'expires': 1, 'max-age': 1, 'path': 1, 'domain': 1, 'secure': 1, 'httponly': 1,
    'samesite': 1, 'priority': 1, 'partitioned': 1, 'version': 1, 'comment': 1
  };

  // ---------------------------------------------------------------------------
  // Pure helpers
  // ---------------------------------------------------------------------------

  function isAllowedVideoId(videoId) {
    return typeof videoId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(videoId);
  }

  function normalizeQuality(quality) {
    var q = String(quality == null ? '' : quality).trim().toLowerCase();
    if (q === 'low' || q === 'high' || q === 'auto') return q;
    if (q === 'medium' || q === 'med') return 'auto';
    return 'high';
  }

  function extractVisitorData(html) {
    if (typeof html !== 'string' || !html) return null;
    var m = html.match(/"VISITOR_DATA":\s*"([^"]+)"/) || html.match(/"visitorData":\s*"([^"]+)"/);
    return m ? m[1] : null;
  }

  /**
   * Turns one or more Set-Cookie header values into a Cookie request header.
   * Handles both real arrays and OkHttp/HttpURLConnection headers folded into a
   * single comma-joined string (CapacitorHttp joins repeated headers with ", ").
   */
  function parseSetCookieHeader(raw) {
    if (!raw) return '';
    var list = Array.isArray(raw) ? raw : [String(raw)];
    var pairs = [];
    var seen = Object.create(null);
    for (var i = 0; i < list.length; i++) {
      var chunk = String(list[i] == null ? '' : list[i]);
      if (!chunk) continue;
      // Split folded headers only where the next segment starts a new name=value
      // pair; "Expires=Wed, 01 Jan 2027 ..." must stay in one piece.
      var parts = chunk.split(/,(?=\s*[^\s=;,]+=)/);
      for (var j = 0; j < parts.length; j++) {
        var seg = parts[j];
        var semi = seg.indexOf(';');
        var first = (semi >= 0 ? seg.slice(0, semi) : seg).trim();
        var eq = first.indexOf('=');
        if (eq <= 0) continue;
        var name = first.slice(0, eq).trim();
        var value = first.slice(eq + 1).trim();
        if (!name || COOKIE_ATTRIBUTES[name.toLowerCase()]) continue;
        if (seen[name]) continue;
        seen[name] = 1;
        pairs.push(name + '=' + value);
      }
    }
    return pairs.join('; ');
  }

  function extractCookiesFromHeaders(headers) {
    if (!headers || typeof headers !== 'object') return '';
    var raw = [];
    for (var key in headers) {
      if (!Object.prototype.hasOwnProperty.call(headers, key)) continue;
      if (String(key).toLowerCase() !== 'set-cookie') continue;
      var value = headers[key];
      if (Array.isArray(value)) {
        for (var i = 0; i < value.length; i++) raw.push(value[i]);
      } else if (value != null) {
        raw.push(String(value));
      }
    }
    return raw.length ? parseSetCookieHeader(raw) : '';
  }

  function parseExpireEpoch(url) {
    if (typeof url !== 'string' || !url) return null;
    var m = /[?&]expire=(\d+)(?:&|#|$)/.exec(url);
    if (!m) return null;
    var n = parseInt(m[1], 10);
    return isFinite(n) && n > 0 ? n : null;
  }

  function formatBitrate(fmt) {
    var n = parseInt(fmt && fmt.bitrate, 10);
    return isFinite(n) && n > 0 ? n : 0;
  }

  function isOpusWebmFormat(fmt) {
    var mime = String((fmt && fmt.mimeType) || '').toLowerCase();
    return mime.indexOf('webm') !== -1 || mime.indexOf('opus') !== -1
      || String(fmt && fmt.itag) === '251';
  }

  /** Port of server.py `_select_innertube_audio_format`. */
  function selectAudioFormat(formats, quality) {
    var q = normalizeQuality(quality);
    var audio = [];
    if (Array.isArray(formats)) {
      for (var i = 0; i < formats.length; i++) {
        var fmt = formats[i];
        if (!fmt || typeof fmt !== 'object') continue;
        var mime = String(fmt.mimeType || '').toLowerCase();
        var url = fmt.url;
        if (mime.indexOf('audio/') !== 0) continue;
        if (typeof url !== 'string' || !url) continue;
        if (fmt.type === 'FORMAT_STREAM_TYPE_OTF') continue;
        audio.push(fmt);
      }
    }
    if (!audio.length) return null;
    if (q === 'low') {
      // Prefer ~64 kbps WebM/Opus (itag 250) or lower; keep bandwidth small.
      audio.sort(function (a, b) {
        var oa = isOpusWebmFormat(a) ? 0 : 1;
        var ob = isOpusWebmFormat(b) ? 0 : 1;
        if (oa !== ob) return oa - ob;
        var da = Math.abs(formatBitrate(a) - 64000);
        var db = Math.abs(formatBitrate(b) - 64000);
        if (da !== db) return da - db;
        return formatBitrate(a) - formatBitrate(b);
      });
      return audio[0];
    }
    if (q === 'high') {
      // Prefer WebM/Opus (itag 251 ~138 kbps) over AAC; highest bitrate within family.
      audio.sort(function (a, b) {
        var oa = isOpusWebmFormat(a) ? 0 : 1;
        var ob = isOpusWebmFormat(b) ? 0 : 1;
        if (oa !== ob) return oa - ob;
        return formatBitrate(b) - formatBitrate(a);
      });
      return audio[0];
    }
    // auto: highest bitrate available, WebM/Opus first on ties
    audio.sort(function (a, b) {
      var diff = formatBitrate(b) - formatBitrate(a);
      if (diff !== 0) return diff;
      var oa = isOpusWebmFormat(a) ? 0 : 1;
      var ob = isOpusWebmFormat(b) ? 0 : 1;
      return oa - ob;
    });
    return audio[0];
  }

  function playerStatus(data) {
    if (!data || typeof data !== 'object') return '';
    var playability = data.playabilityStatus;
    if (!playability || typeof playability !== 'object') return '';
    return String(playability.status || '');
  }

  /** Maps an InnerTube player response to the SongBuddy direct-stream result. */
  function extractResultFromPlayerData(data, quality) {
    if (!data || typeof data !== 'object') return null;
    var status = playerStatus(data);
    if (status && status !== 'OK' && status !== 'LIVE_STREAM_OFFLINE') return null;
    var streaming = data.streamingData;
    if (!streaming || typeof streaming !== 'object') return null;
    var formats = [];
    if (Array.isArray(streaming.adaptiveFormats)) formats = formats.concat(streaming.adaptiveFormats);
    if (Array.isArray(streaming.formats)) formats = formats.concat(streaming.formats);
    var best = selectAudioFormat(formats, quality);
    if (!best) return null;

    var mime = String(best.mimeType || '').toLowerCase();
    var ext = mime.indexOf('webm') !== -1 ? 'webm' : 'm4a';
    var acodec = (mime.indexOf('opus') !== -1 || mime.indexOf('webm') !== -1) ? 'opus' : 'aac';
    var abr = Math.round(formatBitrate(best) / 1000);
    if (!isFinite(abr) || abr <= 0) abr = 128;
    var contentLength = parseInt(best.contentLength, 10);
    if (!isFinite(contentLength) || contentLength <= 0) contentLength = null;

    var details = (data.videoDetails && typeof data.videoDetails === 'object') ? data.videoDetails : {};
    var duration = parseInt(details.lengthSeconds, 10);
    if (!isFinite(duration) || duration <= 0) duration = null;

    return {
      stream_url: best.url,
      title: details.title || 'Unknown Track',
      artist: details.author || 'Unknown Artist',
      duration: duration,
      ext: ext,
      acodec: acodec,
      abr: abr,
      itag: best.itag != null ? best.itag : null,
      content_length: contentLength,
      expires_at: parseExpireEpoch(best.url),
      source: 'innertube_visionos'
    };
  }

  /**
   * Whether a failed/empty player response should be retried with a brand-new
   * visitor identity (LOGIN_REQUIRED / ERROR, transport failure, or no audio).
   */
  function shouldRotateVisitorAfter(data, quality) {
    if (!data || typeof data !== 'object') return true;
    var status = playerStatus(data);
    if (status && status !== 'OK' && status !== 'LIVE_STREAM_OFFLINE') {
      return status === 'LOGIN_REQUIRED' || status === 'ERROR';
    }
    return !extractResultFromPlayerData(data, quality);
  }

  function buildPlayerPayload(videoId, visitorData) {
    var client = {
      clientName: 'VISIONOS',
      clientVersion: '1.02',
      userAgent: VISIONOS_UA,
      hl: 'en',
      gl: 'US',
      deviceMake: 'Apple',
      deviceModel: 'RealityDevice17,1',
      osName: 'visionOS',
      osVersion: '26.5.23O471'
    };
    if (visitorData) client.visitorData = visitorData;
    return {
      context: { client: client },
      videoId: videoId,
      contentCheckOk: true,
      racyCheckOk: true
    };
  }

  function buildPlayerHeaders(videoId, session) {
    var headers = {
      'Content-Type': 'application/json',
      'User-Agent': VISIONOS_UA,
      'X-YouTube-Client-Name': '101',
      'X-YouTube-Client-Version': '1.02',
      'Accept-Language': 'en-US,en;q=0.9',
      'Origin': 'https://www.youtube.com',
      'Referer': 'https://www.youtube.com/watch?v=' + videoId
    };
    if (session && session.visitor) headers['X-Goog-Visitor-Id'] = session.visitor;
    if (session && session.cookie) headers['Cookie'] = session.cookie;
    return headers;
  }

  function urlCacheKey(videoId, quality) {
    return URL_CACHE_PREFIX + String(videoId == null ? '' : videoId) + ':' + normalizeQuality(quality);
  }

  /**
   * A cached URL is usable only when it expires at least ~60 s in the future.
   * `now` is milliseconds since epoch (Date.now() by default); `expires_at` is
   * the googlevideo `expire` query param in epoch seconds.
   */
  function isUrlEntryFresh(entry, now) {
    if (!entry || typeof entry !== 'object') return false;
    if (typeof entry.stream_url !== 'string' || !entry.stream_url) return false;
    if (!/^https?:\/\//i.test(entry.stream_url)) return false;
    var exp = Number(entry.expires_at);
    if (!isFinite(exp) || exp <= 0) return false;
    var nowMs = typeof now === 'number' && isFinite(now) ? now : Date.now();
    return (exp * 1000) - nowMs >= URL_CACHE_MARGIN_MS;
  }

  function isFreshVisitorSession(session, now, ttlMs) {
    if (!session || typeof session !== 'object') return false;
    if (typeof session.visitor !== 'string' || !session.visitor) return false;
    var ts = Number(session.ts);
    if (!isFinite(ts) || ts <= 0) return false;
    var nowMs = typeof now === 'number' && isFinite(now) ? now : Date.now();
    var ttl = typeof ttlMs === 'number' && isFinite(ttlMs) ? ttlMs : VISITOR_TTL_MS;
    var age = nowMs - ts;
    return age >= -60000 && age < ttl;
  }

  // ---------------------------------------------------------------------------
  // Runtime state (memory caches + storage)
  // ---------------------------------------------------------------------------

  var memUrls = new Map();          // key -> entry
  var memVisitor = null;            // {visitor, cookie, ts}
  var visitorInflight = null;       // Promise<session|null>
  var visitorGen = 0;               // bumps whenever the visitor cache is cleared
  var inflight = new Map();         // key -> Promise<result|null>

  function getStorage() {
    try {
      var store = root && root.localStorage;
      return store && typeof store.getItem === 'function' ? store : null;
    } catch (e) {
      return null;
    }
  }

  function storageGet(key) {
    var store = getStorage();
    if (!store) return null;
    try { return store.getItem(key); } catch (e) { return null; }
  }

  function storageSet(key, value) {
    var store = getStorage();
    if (!store) return false;
    try { store.setItem(key, value); return true; } catch (e) { return false; }
  }

  function storageRemove(key) {
    var store = getStorage();
    if (!store) return;
    try { store.removeItem(key); } catch (e) { /* ignore */ }
  }

  function readJson(raw) {
    if (typeof raw !== 'string' || !raw) return null;
    try {
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (e) {
      return null;
    }
  }

  function readUrlIndex() {
    var parsed = readJson(storageGet(URL_CACHE_INDEX_KEY));
    if (Array.isArray(parsed)) {
      return parsed.filter(function (k) { return typeof k === 'string' && k.indexOf(URL_CACHE_PREFIX) === 0; });
    }
    return [];
  }

  function writeUrlIndex(keys) {
    // Oldest entries are dropped first; the index stays bounded to the cache cap.
    var trimmed = keys.length > URL_CACHE_MAX ? keys.slice(keys.length - URL_CACHE_MAX) : keys;
    storageSet(URL_CACHE_INDEX_KEY, JSON.stringify(trimmed));
  }

  function trimMemoryUrls() {
    while (memUrls.size > URL_CACHE_MAX) {
      var oldest = memUrls.keys().next();
      if (oldest.done) break;
      memUrls.delete(oldest.value);
    }
  }

  function removeStoredUrlKey(key) {
    memUrls.delete(key);
    var hadStored = false;
    var store = getStorage();
    if (store) {
      try {
        if (store.getItem(key) != null) {
          store.removeItem(key);
          hadStored = true;
        }
      } catch (e) { /* ignore */ }
    }
    var index = readUrlIndex();
    var filtered = index.filter(function (k) { return k !== key; });
    if (filtered.length !== index.length) writeUrlIndex(filtered);
    return hadStored;
  }

  function readCachedEntry(key) {
    var now = Date.now();
    var mem = memUrls.get(key);
    if (mem) {
      if (isUrlEntryFresh(mem, now)) return mem;
      removeStoredUrlKey(key);
    }
    var raw = storageGet(key);
    if (raw == null) return null;
    var entry = readJson(raw);
    if (entry && isUrlEntryFresh(entry, now)) {
      memUrls.set(key, entry);
      trimMemoryUrls();
      return entry;
    }
    removeStoredUrlKey(key);
    return null;
  }

  function saveCachedEntry(key, result) {
    if (!result || typeof result !== 'object') return result;
    var entry = {};
    for (var k in result) {
      if (Object.prototype.hasOwnProperty.call(result, k)) entry[k] = result[k];
    }
    entry.cached_at = Date.now();
    // URLs about to expire are returned to the caller but never persisted.
    if (!isUrlEntryFresh(entry, entry.cached_at)) return result;
    memUrls.set(key, entry);
    trimMemoryUrls();
    if (storageSet(key, JSON.stringify(entry))) {
      var index = readUrlIndex().filter(function (k) { return k !== key; });
      index.push(key);
      while (index.length > URL_CACHE_MAX) {
        var evicted = index.shift();
        if (evicted && evicted !== key) {
          try {
            var store = getStorage();
            if (store) store.removeItem(evicted);
          } catch (e) { /* ignore */ }
        }
      }
      writeUrlIndex(index);
    }
    return entry;
  }

  function loadStoredVisitor(now) {
    var stored = readJson(storageGet(VISITOR_STORAGE_KEY));
    if (!stored) return null;
    var session = {
      visitor: typeof stored.visitor === 'string' ? stored.visitor : (typeof stored.v === 'string' ? stored.v : ''),
      cookie: typeof stored.cookie === 'string' ? stored.cookie : (typeof stored.c === 'string' ? stored.c : ''),
      ts: Number(stored.ts)
    };
    if (isFreshVisitorSession(session, now)) return session;
    storageRemove(VISITOR_STORAGE_KEY);
    return null;
  }

  function loadVisitorSession(now) {
    var t = typeof now === 'number' ? now : Date.now();
    if (isFreshVisitorSession(memVisitor, t)) return memVisitor;
    if (memVisitor) memVisitor = null;
    var stored = loadStoredVisitor(t);
    if (stored) {
      memVisitor = stored;
      return stored;
    }
    return null;
  }

  function saveVisitorSession(session) {
    memVisitor = session;
    storageSet(VISITOR_STORAGE_KEY, JSON.stringify({
      visitor: session.visitor,
      cookie: session.cookie || '',
      ts: session.ts
    }));
  }

  function clearVisitorCache() {
    visitorGen += 1;
    memVisitor = null;
    visitorInflight = null;
    storageRemove(VISITOR_STORAGE_KEY);
  }

  // ---------------------------------------------------------------------------
  // Native HTTP bridge (CapacitorHttp)
  // ---------------------------------------------------------------------------

  function isNative() {
    try {
      var cap = root && root.Capacitor;
      return !!(cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform());
    } catch (e) {
      return false;
    }
  }

  /**
   * Resolves the native HTTP plugin. CapacitorHttp is a core Capacitor plugin
   * (registered by the Android bridge), so `Capacitor.Plugins.CapacitorHttp`
   * exists in plain scripts without enabling global fetch/XHR patching.
   */
  function getNativeHttp() {
    try {
      var cap = root && root.Capacitor;
      if (!cap) return null;
      var http = cap.Plugins && cap.Plugins.CapacitorHttp;
      if (!http && typeof cap.registerPlugin === 'function') {
        http = cap.registerPlugin('CapacitorHttp');
      }
      if (!http) return null;
      if (typeof http.request === 'function') return http;
      if (typeof http.post === 'function' || typeof http.get === 'function') return http;
      return null;
    } catch (e) {
      return null;
    }
  }

  function callNativeHttp(http, options) {
    try {
      if (typeof http.request === 'function') return Promise.resolve(http.request(options));
      if (options.method === 'POST' && typeof http.post === 'function') return Promise.resolve(http.post(options));
      if (typeof http.get === 'function') return Promise.resolve(http.get(options));
      return Promise.resolve(null);
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  /** Runs one native request with a hard wall-clock cap; resolves null on timeout/error. */
  function nativeRequest(http, options, timeoutMs) {
    return new Promise(function (resolve) {
      var settled = false;
      var timer = null;
      function finish(value) {
        if (settled) return;
        settled = true;
        if (timer) { clearTimeout(timer); timer = null; }
        resolve(value);
      }
      try {
        if (timeoutMs && timeoutMs > 0 && timeoutMs < 1e9) {
          timer = setTimeout(function () { finish(null); }, timeoutMs + 150);
          if (timer && typeof timer.unref === 'function') timer.unref();
        }
        callNativeHttp(http, options).then(finish, function () { finish(null); });
      } catch (e) {
        finish(null);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // VISIONOS resolution flow
  // ---------------------------------------------------------------------------

  function clampTimeout(wanted, remaining) {
    var maxMs = Math.max(0, remaining);
    return Math.max(MIN_REQUEST_MS, Math.min(wanted, maxMs));
  }

  function fetchVisitorSession(force, deadline) {
    if (!force) {
      var cached = loadVisitorSession(Date.now());
      if (cached && cached.visitor) return Promise.resolve(cached);
    }
    if (force) clearVisitorCache();
    if (visitorInflight) return visitorInflight;

    var remaining = deadline - Date.now();
    if (remaining < MIN_REQUEST_MS) return Promise.resolve(null);
    var http = getNativeHttp();
    if (!http) return Promise.resolve(null);

    var gen = visitorGen;
    var timeoutMs = clampTimeout(WATCH_TIMEOUT_MS, remaining);
    var options = {
      url: WATCH_URL,
      method: 'GET',
      headers: {
        'User-Agent': DESKTOP_UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9'
      },
      connectTimeout: clampTimeout(CONNECT_TIMEOUT_MS, remaining),
      readTimeout: timeoutMs,
      responseType: 'text'
    };

    var request = nativeRequest(http, options, timeoutMs).then(function (resp) {
      if (!resp || resp.status !== 200) return null;
      var html = typeof resp.data === 'string' ? resp.data
        : (resp.data == null ? '' : String(resp.data));
      var visitor = extractVisitorData(html);
      if (!visitor) return null;
      var session = {
        visitor: visitor,
        cookie: extractCookiesFromHeaders(resp.headers),
        ts: Date.now()
      };
      // Drop a stale response that belongs to a visitor cache generation that
      // was rotated while this watch page was still loading.
      if (gen !== visitorGen) return null;
      saveVisitorSession(session);
      return session;
    });

    // Share non-forced fetches between concurrent resolves; never share a
    // forced rotation with a stale request.
    if (!force) {
      visitorInflight = request;
      var clear = function () {
        if (visitorInflight === request) visitorInflight = null;
      };
      request.then(clear, clear);
    }
    return request;
  }

  function playerRequest(http, videoId, session, deadline) {
    var remaining = deadline - Date.now();
    if (remaining < MIN_REQUEST_MS) return Promise.resolve(null);
    var timeoutMs = clampTimeout(PLAYER_TIMEOUT_MS, remaining);
    var options = {
      url: PLAYER_URL,
      method: 'POST',
      headers: buildPlayerHeaders(videoId, session),
      data: JSON.stringify(buildPlayerPayload(videoId, session && session.visitor)),
      connectTimeout: clampTimeout(CONNECT_TIMEOUT_MS, remaining),
      readTimeout: timeoutMs,
      responseType: 'text'
    };
    return nativeRequest(http, options, timeoutMs).then(function (resp) {
      if (!resp || resp.status !== 200) return null;
      var data = resp.data;
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch (e) { return null; }
      }
      return data && typeof data === 'object' ? data : null;
    });
  }

  function runResolve(videoId, quality, deadline, isCurrent) {
    var http = getNativeHttp();
    if (!http) return Promise.resolve(null);
    var current = typeof isCurrent === 'function' ? isCurrent : function () { return true; };
    return fetchVisitorSession(false, deadline).then(function (session) {
      // invalidate() may have dropped this in-flight resolve; stop before
      // spending more budget or rotating the visitor for a cancelled caller.
      if (!current()) return null;
      return playerRequest(http, videoId, session, deadline).then(function (data) {
        if (!current()) return null;
        if (data) {
          var result = extractResultFromPlayerData(data, quality);
          if (result) return result;
        }
        if (!shouldRotateVisitorAfter(data, quality)) return null;
        if (deadline - Date.now() < MIN_RETRY_BUDGET_MS) return null;
        if (!current()) return null;
        // Single rotation retry: discard the cached visitor + watch cookies and
        // mint a brand-new identity before asking the player endpoint again.
        return fetchVisitorSession(true, deadline).then(function (fresh) {
          if (!current()) return null;
          return playerRequest(http, videoId, fresh, deadline);
        }).then(function (retryData) {
          if (!current()) return null;
          return retryData ? extractResultFromPlayerData(retryData, quality) : null;
        });
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  function resolve(videoId, quality) {
    try {
      if (!isNative()) return Promise.resolve(null);
      if (!isAllowedVideoId(videoId)) return Promise.resolve(null);
      var q = normalizeQuality(quality);
      var key = urlCacheKey(videoId, q);
      var hit = readCachedEntry(key);
      if (hit) return Promise.resolve(hit);
      var existing = inflight.get(key);
      if (existing) return existing;

      var deadline = Date.now() + TOTAL_BUDGET_MS;
      var task;
      // A resolve stays "current" only while its own promise owns the in-flight
      // slot; invalidate() (or a newer resolve) removes/replaces it.
      var isCurrent = function () { return inflight.get(key) === task; };
      task = runResolve(videoId, q, deadline, isCurrent).then(function (result) {
        if (!result) return null;
        // A late result from an invalidated resolve must never be returned or
        // written back to the URL cache.
        if (!isCurrent()) return null;
        return saveCachedEntry(key, result);
      }, function () {
        return null;
      });
      inflight.set(key, task);
      var cleanup = function () {
        if (inflight.get(key) === task) inflight.delete(key);
      };
      task.then(cleanup, cleanup);
      return task;
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  function prefetch(videoId, quality) {
    try {
      if (!isNative() || !isAllowedVideoId(videoId)) return Promise.resolve(null);
      return resolve(videoId, quality).then(function (r) { return r || null; }, function () { return null; });
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  function invalidate(videoId, quality) {
    try {
      var id = String(videoId == null ? '' : videoId);
      if (!id) return false;
      var removed = false;
      var keys = [];
      if (quality == null) {
        var prefix = URL_CACHE_PREFIX + id + ':';
        memUrls.forEach(function (_value, key) {
          if (key.indexOf(prefix) === 0) keys.push(key);
        });
        var indexed = readUrlIndex();
        for (var i = 0; i < indexed.length; i++) {
          if (indexed[i].indexOf(prefix) === 0 && keys.indexOf(indexed[i]) === -1) keys.push(indexed[i]);
        }
        // Qualities are fixed; check them even if the persisted index was lost.
        var qualities = ['high', 'low', 'auto'];
        for (var j = 0; j < qualities.length; j++) {
          var qk = urlCacheKey(id, qualities[j]);
          if (keys.indexOf(qk) === -1) keys.push(qk);
        }
      } else {
        keys.push(urlCacheKey(id, quality));
      }
      for (var k = 0; k < keys.length; k++) {
        var key = keys[k];
        // Drop any in-flight resolve too so the caller's retry starts fresh.
        if (inflight.has(key)) {
          inflight.delete(key);
          removed = true;
        }
        if (removeStoredUrlKey(key)) removed = true;
      }
      // A 403/expired URL often means the visitor identity was capped: always
      // rotate it so the next resolve mints a fresh full-range URL.
      clearVisitorCache();
      return removed;
    } catch (e) {
      return false;
    }
  }

  function cached(videoId, quality) {
    try {
      if (!isAllowedVideoId(videoId)) return null;
      return readCachedEntry(urlCacheKey(videoId, quality));
    } catch (e) {
      return null;
    }
  }

  return {
    version: 1,
    isNative: isNative,
    resolve: resolve,
    prefetch: prefetch,
    invalidate: invalidate,
    cached: cached,

    // Pure helpers (unit-tested under Node).
    isAllowedVideoId: isAllowedVideoId,
    normalizeQuality: normalizeQuality,
    extractVisitorData: extractVisitorData,
    parseSetCookieHeader: parseSetCookieHeader,
    extractCookiesFromHeaders: extractCookiesFromHeaders,
    parseExpireEpoch: parseExpireEpoch,
    selectAudioFormat: selectAudioFormat,
    extractResultFromPlayerData: extractResultFromPlayerData,
    shouldRotateVisitorAfter: shouldRotateVisitorAfter,
    buildPlayerPayload: buildPlayerPayload,
    buildPlayerHeaders: buildPlayerHeaders,
    urlCacheKey: urlCacheKey,
    isUrlEntryFresh: isUrlEntryFresh,
    isFreshVisitorSession: isFreshVisitorSession,

    constants: {
      VISIONOS_UA: VISIONOS_UA,
      DESKTOP_UA: DESKTOP_UA,
      WATCH_URL: WATCH_URL,
      PLAYER_URL: PLAYER_URL,
      VISITOR_TTL_MS: VISITOR_TTL_MS,
      VISITOR_STORAGE_KEY: VISITOR_STORAGE_KEY,
      URL_CACHE_PREFIX: URL_CACHE_PREFIX,
      URL_CACHE_INDEX_KEY: URL_CACHE_INDEX_KEY,
      URL_CACHE_MARGIN_MS: URL_CACHE_MARGIN_MS,
      URL_CACHE_MAX: URL_CACHE_MAX,
      TOTAL_BUDGET_MS: TOTAL_BUDGET_MS,
      WATCH_TIMEOUT_MS: WATCH_TIMEOUT_MS,
      PLAYER_TIMEOUT_MS: PLAYER_TIMEOUT_MS
    }
  };
});
