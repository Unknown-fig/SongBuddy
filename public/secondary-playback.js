/**
 * SongBuddy Secondary Playback — opt-in fallback YouTube resolver.
 *
 * This is a clean-room implementation of an unofficial, multi-client YouTube
 * InnerTube audio resolver. It is only consulted after SongBuddy's primary
 * transports (the existing /api/stream backend and the direct on-device
 * VISIONOS path) have already failed. YouTube's InnerTube endpoints are
 * unofficial and subject to YouTube's Terms of Service; enable the feature
 * explicitly with ENABLE_SECONDARY_PLAYBACK and disable it if that risk is not
 * acceptable.
 *
 * Loaded as a plain (non-module) script before app.js. Native shells resolve
 * against the multi-client player endpoint through CapacitorHttp so the CDN
 * URL never round-trips through SongBuddy; when that fails (or on the web)
 * the module falls back to the backend JSON resolver and proxy stream.
 *
 * Public API (window.SBSecondaryPlayback):
 *   isNative()                       -> boolean
 *   isEnabled() / isEnabledCached()  -> Promise<boolean> / boolean|null
 *   resolve(videoId, quality)        -> Promise<result|null>   (never throws)
 *   resolveViaBackend(videoId, q)    -> Promise<result|null>
 *   prefetch(videoId, quality)       -> Promise<result|null>
 *   invalidate(videoId, quality?)    -> boolean
 *   cached(videoId, quality)         -> result|null
 *   buildProxyUrl(videoId, quality, attempt?) -> string
 *   shouldTriggerFallback(info)      -> boolean
 *
 * Pure helpers are exported for Node tests.
 */
(function (root, factory) {
  var api = factory(root || {});
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.SBSecondaryPlayback = api;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function (root) {
  'use strict';

  var VERSION = 1;
  var DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
    + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  var VR_UA = 'com.google.android.apps.youtube.vr.oculus/1.62.27 '
    + '(Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip';
  var TV_UA = 'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0) AppleWebKit/537.36 '
    + '(KHTML, like Gecko) 76.0.3809.146/6.0 TV Safari/537.36';
  var VISIONOS_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 '
    + '(KHTML, like Gecko) Version/26.0 Safari/605.1.15';
  var IOS_UA = 'com.google.ios.youtube/21.26.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)';
  var WATCH_URL = 'https://www.youtube.com/watch?v=kTJczUoc26U&hl=en';
  var PLAYER_URL = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';

  // Client order mirrors the server-side clean-room resolver: mainstream
  // Metrolist-style clients first, then SongBuddy's VISIONOS fallback last.
  var CLIENT_PROFILES = [
    {
      name: 'WEB_REMIX', version: '1.20250219.01.00', clientId: '67',
      userAgent: DESKTOP_UA, extra: {}, needsVisitor: false
    },
    {
      name: 'ANDROID_VR', version: '1.62.27', clientId: '28', userAgent: VR_UA,
      extra: {
        androidSdkVersion: 32, osName: 'Android', osVersion: '12L',
        deviceMake: 'Oculus', deviceModel: 'Quest 3'
      },
      needsVisitor: false
    },
    {
      name: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER', version: '2.0', clientId: '85',
      userAgent: TV_UA, extra: {}, needsVisitor: false
    },
    {
      name: 'TVHTML5', version: '7.20250219.16.00', clientId: '7',
      userAgent: TV_UA, extra: {}, needsVisitor: false
    },
    {
      name: 'WEB_CREATOR', version: '1.20250219.04.00', clientId: '62',
      userAgent: DESKTOP_UA, extra: {}, needsVisitor: false
    },
    {
      name: 'VISIONOS', version: '1.02', clientId: '101', userAgent: VISIONOS_UA,
      extra: {
        deviceMake: 'Apple', deviceModel: 'RealityDevice17,1',
        osName: 'visionOS', osVersion: '26.5.23O471'
      },
      needsVisitor: true
    },
    {
      name: 'IOS', version: '21.26.4', clientId: '5', userAgent: IOS_UA,
      extra: {
        deviceMake: 'Apple', deviceModel: 'iPhone16,2',
        osName: 'iPhone', osVersion: '18.3.2.22D82'
      },
      needsVisitor: false
    }
  ];

  // Storage/cache policy. The cached URL is only used while at least
  // URL_MARGIN_MS remain before googlevideo's expire timestamp.
  var URL_CACHE_PREFIX = 'sb_secondary_v1:';
  var URL_CACHE_INDEX_KEY = 'sb_secondary_url_index_v1';
  var URL_CACHE_MARGIN_MS = 60 * 1000;
  var URL_CACHE_MAX = 80;
  var VISITOR_STORAGE_KEY = 'sb_secondary_visitor_v1';
  var VISITOR_TTL_MS = 10 * 60 * 1000;
  var TOTAL_BUDGET_MS = 9000;
  var WATCH_TIMEOUT_MS = 4500;
  var PLAYER_TIMEOUT_MS = 5500;
  var CONNECT_TIMEOUT_MS = 3500;
  var MIN_REQUEST_MS = 250;
  var MIN_RETRY_BUDGET_MS = 1200;
  var STATUS_CACHE_MS = 2 * 60 * 1000;
  var BACKEND_TIMEOUT_MS = 12000;
  var COOKIE_ATTRIBUTES = {
    expires: 1, 'max-age': 1, path: 1, domain: 1, secure: 1, httponly: 1,
    samesite: 1, priority: 1, partitioned: 1, version: 1, comment: 1
  };

  // -------------------------------------------------------------------------
  // Pure helpers
  // -------------------------------------------------------------------------

  function normalizeQuality(quality) {
    var q = String(quality == null ? '' : quality).trim().toLowerCase();
    if (q === 'low' || q === 'high' || q === 'auto') return q;
    if (q === 'medium' || q === 'med') return 'auto';
    return 'high';
  }

  function isAllowedVideoId(videoId) {
    return typeof videoId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(videoId);
  }

  function extractVisitorData(html) {
    if (typeof html !== 'string' || !html) return null;
    var m = html.match(/"VISITOR_DATA":\s*"([^"]+)"/) || html.match(/"visitorData":\s*"([^"]+)"/);
    return m ? m[1] : null;
  }

  function parseSetCookieHeader(raw) {
    if (!raw) return '';
    var list = Array.isArray(raw) ? raw : [String(raw)];
    var pairs = [];
    var seen = Object.create(null);
    for (var i = 0; i < list.length; i++) {
      var chunk = String(list[i] == null ? '' : list[i]);
      if (!chunk) continue;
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
    var m = /[?&]expire=(\d+)(?:[&#]|$)/.exec(url);
    if (!m) return null;
    var n = parseInt(m[1], 10);
    return isFinite(n) && n > 0 ? n : null;
  }

  function decodeQueryPart(value) {
    try {
      return decodeURIComponent(String(value == null ? '' : value).replace(/\+/g, ' '));
    } catch (e) {
      return String(value == null ? '' : value);
    }
  }

  function parseCipher(cipherText) {
    if (typeof cipherText !== 'string' || !cipherText.trim()) return null;
    var text = cipherText.trim().replace(/^\?/, '');
    var parsed = {};
    var pairs = text.split('&');
    for (var i = 0; i < pairs.length; i++) {
      var pair = pairs[i];
      var eq = pair.indexOf('=');
      if (eq <= 0) continue;
      var key = pair.slice(0, eq);
      if (key !== 'url' && key !== 's' && key !== 'sp' && key !== 'n') continue;
      parsed[key] = decodeQueryPart(pair.slice(eq + 1));
    }
    return parsed.url ? parsed : null;
  }

  function removeQueryParam(url, name) {
    var escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    var pattern = new RegExp('([?&])' + escaped + '=[^&#]*', 'g');
    if (!pattern.test(url)) return url;
    pattern.lastIndex = 0;
    var cleaned = url.replace(pattern, function (_m, sep) { return sep === '?' ? '?' : ''; });
    cleaned = cleaned.replace(/\?&/g, '?').replace(/&&/g, '&').replace(/[?&]+$/, '');
    return cleaned;
  }

  function replaceOrAppendQueryParam(url, name, value) {
    var escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    var pattern = new RegExp('([?&])' + escaped + '=[^&#]*');
    var encoded = encodeURIComponent(String(value));
    if (pattern.test(url)) {
      return url.replace(pattern, function (_m, sep) { return sep + name + '=' + encoded; });
    }
    return url + (url.indexOf('?') !== -1 ? '&' : '?') + name + '=' + encoded;
  }

  /**
   * Returns the playable URL for an InnerTube format. Formats that require a
   * signature transform are skipped unless a decoder is supplied; a missing
   * nsig transform leaves the URL intact (it is a throttling hint only).
   */
  function applyCipher(fmt, decoders) {
    if (!fmt || typeof fmt !== 'object') return null;
    var dec = decoders && typeof decoders === 'object' ? decoders : {};
    var rawUrl = fmt.url;
    var parsed = null;
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      parsed = parseCipher(fmt.signatureCipher || fmt.cipher);
      if (!parsed || !parsed.url) return null;
      rawUrl = parsed.url;
    }
    rawUrl = String(rawUrl).trim();
    if (!/^https?:\/\//i.test(rawUrl)) return null;

    var signatureApplied = false;
    if (parsed && parsed.s) {
      if (typeof dec.signature !== 'function') return null;
      var decodedSig = null;
      try { decodedSig = dec.signature(parsed.s); } catch (e) { decodedSig = null; }
      if (typeof decodedSig !== 'string' || !decodedSig) return null;
      var paramName = parsed.sp || 'sig';
      rawUrl = removeQueryParam(rawUrl, 'sig');
      rawUrl = removeQueryParam(rawUrl, 'signature');
      rawUrl = removeQueryParam(rawUrl, paramName);
      rawUrl = replaceOrAppendQueryParam(rawUrl, paramName, decodedSig);
      signatureApplied = true;
    }

    var nsigPresent = false;
    var nsigApplied = false;
    var nMatch = /[?&]n=([^&#]*)/.exec(rawUrl);
    if (nMatch) {
      nsigPresent = true;
      if (typeof dec.nsig === 'function') {
        var rawN = decodeQueryPart(nMatch[1]);
        var decodedN = null;
        try { decodedN = dec.nsig(rawN); } catch (e2) { decodedN = null; }
        if (typeof decodedN === 'string' && decodedN) {
          rawUrl = replaceOrAppendQueryParam(rawUrl, 'n', decodedN);
          nsigApplied = true;
        }
      }
    }

    return {
      url: rawUrl,
      cipher_used: !!parsed,
      signature_applied: signatureApplied,
      nsig_present: nsigPresent,
      nsig_applied: nsigApplied
    };
  }

  function formatBitrate(fmt) {
    var n = parseInt(fmt && (fmt.bitrate || fmt.averageBitrate), 10);
    return isFinite(n) && n > 0 ? n : 0;
  }

  function formatItag(fmt) {
    var n = parseInt(fmt && fmt.itag, 10);
    return isFinite(n) ? n : 0;
  }

  function isOpusWebmFormat(fmt) {
    var mime = String((fmt && fmt.mimeType) || '').toLowerCase();
    return mime.indexOf('webm') !== -1 || mime.indexOf('opus') !== -1
      || formatItag(fmt) === 251 || formatItag(fmt) === 249 || formatItag(fmt) === 250;
  }

  function hasFormatSource(fmt) {
    if (!fmt || typeof fmt !== 'object') return false;
    if (typeof fmt.url === 'string' && fmt.url.trim()) return true;
    return typeof (fmt.signatureCipher || fmt.cipher) === 'string'
      && !!(fmt.signatureCipher || fmt.cipher).trim();
  }

  /** Audio-only ranking: itag 251 first, AAC 140/139 fallback, then rest. */
  function rankAudioFormats(formats, quality) {
    var q = normalizeQuality(quality);
    var audio = [];
    if (Array.isArray(formats)) {
      for (var i = 0; i < formats.length; i++) {
        var fmt = formats[i];
        if (!fmt || typeof fmt !== 'object') continue;
        if (!hasFormatSource(fmt)) continue;
        var mime = String(fmt.mimeType || '').toLowerCase();
        if (mime.indexOf('audio/') !== 0) continue;
        if (fmt.type === 'FORMAT_STREAM_TYPE_OTF') continue;
        audio.push(fmt);
      }
    }
    if (!audio.length) return [];

    function highKey(fmt) {
      var itag = formatItag(fmt);
      var mime = String(fmt.mimeType || '').toLowerCase();
      var family;
      if (itag === 251) family = 0;
      else if (itag === 140) family = 1;
      else if (itag === 139 || itag === 141 || mime.indexOf('mp4') !== -1 || mime.indexOf('aac') !== -1) family = 2;
      else if (isOpusWebmFormat(fmt)) family = 3;
      else family = 4;
      return [family, -formatBitrate(fmt), itag];
    }

    function compareTuples(a, b) {
      for (var k = 0; k < a.length; k++) {
        if (a[k] !== b[k]) return a[k] - b[k];
      }
      return 0;
    }

    if (q === 'low') {
      return audio.slice().sort(function (a, b) {
        var oa = isOpusWebmFormat(a) ? 0 : 1;
        var ob = isOpusWebmFormat(b) ? 0 : 1;
        if (oa !== ob) return oa - ob;
        var da = Math.abs(formatBitrate(a) - 64000);
        var db = Math.abs(formatBitrate(b) - 64000);
        if (da !== db) return da - db;
        if (formatBitrate(a) !== formatBitrate(b)) return formatBitrate(a) - formatBitrate(b);
        return formatItag(a) - formatItag(b);
      });
    }
    if (q === 'high') {
      return audio.slice().sort(function (a, b) {
        return compareTuples(highKey(a), highKey(b));
      });
    }
    return audio.slice().sort(function (a, b) {
      var diff = formatBitrate(b) - formatBitrate(a);
      if (diff !== 0) return diff;
      var oa = isOpusWebmFormat(a) ? 0 : 1;
      var ob = isOpusWebmFormat(b) ? 0 : 1;
      return oa - ob;
    });
  }

  function selectAudioFormat(formats, quality) {
    var ranked = rankAudioFormats(formats, quality);
    return ranked.length ? ranked[0] : null;
  }

  function playerStatus(data) {
    if (!data || typeof data !== 'object') return '';
    var playability = data.playabilityStatus;
    if (!playability || typeof playability !== 'object') return '';
    return String(playability.status || '');
  }

  function buildPlayerPayload(videoId, profile, visitorData) {
    var client = {
      clientName: profile.name,
      clientVersion: profile.version,
      userAgent: profile.userAgent,
      hl: 'en',
      gl: 'US'
    };
    for (var key in (profile.extra || {})) {
      if (Object.prototype.hasOwnProperty.call(profile.extra, key)) {
        client[key] = profile.extra[key];
      }
    }
    if (visitorData) client.visitorData = visitorData;
    return {
      context: { client: client },
      videoId: videoId,
      contentCheckOk: true,
      racyCheckOk: true
    };
  }

  function buildPlayerHeaders(videoId, profile, session) {
    var headers = {
      'Content-Type': 'application/json',
      'User-Agent': profile.userAgent,
      'X-YouTube-Client-Name': profile.clientId,
      'X-YouTube-Client-Version': profile.version,
      'Accept-Language': 'en-US,en;q=0.9',
      'Origin': 'https://www.youtube.com',
      'Referer': 'https://www.youtube.com/watch?v=' + videoId
    };
    if (session && session.visitor) headers['X-Goog-Visitor-Id'] = session.visitor;
    if (session && session.cookie) headers['Cookie'] = session.cookie;
    return headers;
  }

  /** Maps a player response to SongBuddy's stream-info shape (or null). */
  function extractResultFromPlayerData(data, profile, videoId, quality, decoders) {
    if (!data || typeof data !== 'object') return null;
    var status = playerStatus(data);
    if (status && status !== 'OK' && status !== 'LIVE_STREAM_OFFLINE') return null;
    var streaming = data.streamingData;
    if (!streaming || typeof streaming !== 'object') return null;
    var formats = [];
    if (Array.isArray(streaming.adaptiveFormats)) formats = formats.concat(streaming.adaptiveFormats);
    if (Array.isArray(streaming.formats)) formats = formats.concat(streaming.formats);
    var ranked = rankAudioFormats(formats, quality);
    var selected = null;
    for (var i = 0; i < ranked.length; i++) {
      var urlInfo = applyCipher(ranked[i], decoders);
      if (urlInfo) { selected = { fmt: ranked[i], urlInfo: urlInfo }; break; }
    }
    if (!selected) return null;
    var best = selected.fmt;
    var resolved = selected.urlInfo;
    var mime = String(best.mimeType || '').toLowerCase();
    var ext = (mime.indexOf('webm') !== -1 || mime.indexOf('opus') !== -1) ? 'webm' : 'm4a';
    var acodec = ext === 'webm' ? 'opus' : 'aac';
    var abr = Math.round(formatBitrate(best) / 1000);
    if (!isFinite(abr) || abr <= 0) abr = 128;
    var contentLength = parseInt(best.contentLength, 10);
    if (!isFinite(contentLength) || contentLength <= 0) contentLength = null;
    var details = (data.videoDetails && typeof data.videoDetails === 'object') ? data.videoDetails : {};
    var duration = parseInt(details.lengthSeconds, 10);
    if (!isFinite(duration) || duration <= 0) duration = null;
    var profileName = profile && profile.name ? profile.name : 'UNKNOWN';

    return {
      stream_url: resolved.url,
      title: details.title || 'Unknown Track',
      artist: details.author || 'Unknown Artist',
      duration: duration,
      ext: ext,
      acodec: acodec,
      abr: abr,
      itag: best.itag != null ? best.itag : null,
      content_length: contentLength,
      expires_at: parseExpireEpoch(resolved.url),
      source: 'secondary_innertube_' + profileName.toLowerCase(),
      client: profileName,
      video_id: videoId,
      signature_applied: resolved.signature_applied,
      nsig_present: resolved.nsig_present,
      nsig_applied: resolved.nsig_applied,
      range_capable: profileName === 'VISIONOS'
    };
  }

  function isUrlEntryFresh(entry, nowMs) {
    if (!entry || typeof entry !== 'object') return false;
    if (typeof entry.stream_url !== 'string' || !entry.stream_url) return false;
    if (!/^https?:\/\//i.test(entry.stream_url)) return false;
    var exp = Number(entry.expires_at);
    if (!isFinite(exp) || exp <= 0) return false;
    var now = (typeof nowMs === 'number' && isFinite(nowMs)) ? nowMs : Date.now();
    return (exp * 1000) - now >= URL_CACHE_MARGIN_MS;
  }

  function isFreshVisitorSession(session, nowMs, ttlMs) {
    if (!session || typeof session !== 'object') return false;
    if (typeof session.visitor !== 'string' || !session.visitor) return false;
    var ts = Number(session.ts);
    if (!isFinite(ts) || ts <= 0) return false;
    var now = (typeof nowMs === 'number' && isFinite(nowMs)) ? nowMs : Date.now();
    var ttl = (typeof ttlMs === 'number' && isFinite(ttlMs)) ? ttlMs : VISITOR_TTL_MS;
    var age = now - ts;
    return age >= -60000 && age < ttl;
  }

  /**
   * Classifies failures that justify trying the secondary transport: HTTP 502
   * (plus 503/504 upstream errors), timeouts, ORB/blocked responses, and media
   * format errors. Autoplay/user-abort errors intentionally return false.
   */
  function shouldTriggerFallback(input, legacyError, legacyReason) {
    var info;
    if (typeof input === 'string') {
      info = { status: null, error: input, reason: legacyReason };
    } else if (input && typeof input === 'object' && arguments.length < 2 && (
      Object.prototype.hasOwnProperty.call(input, 'status') ||
      Object.prototype.hasOwnProperty.call(input, 'statusCode') ||
      Object.prototype.hasOwnProperty.call(input, 'error') ||
      Object.prototype.hasOwnProperty.call(input, 'reason') ||
      Object.prototype.hasOwnProperty.call(input, 'mediaErrorCode') ||
      Object.prototype.hasOwnProperty.call(input, 'code') ||
      Object.prototype.hasOwnProperty.call(input, 'name') ||
      Object.prototype.hasOwnProperty.call(input, 'message')
    )) {
      info = input;
    } else if (input && typeof input === 'object' && legacyReason === undefined && legacyError === undefined
      && !(input instanceof Error) && !(input.name && input.message)) {
      info = input;
    } else {
      info = { status: (typeof input === 'object' && input !== null) ? null : input, error: legacyError, reason: legacyReason };
    }

    var statusCode = NaN;
    var rawStatus = info.status != null ? info.status : info.statusCode;
    if (rawStatus != null) {
      statusCode = Number(rawStatus);
      if (!isFinite(statusCode)) statusCode = NaN;
    }
    var error = info.error != null ? info.error : info.message;
    var mediaCode = info.mediaErrorCode != null ? Number(info.mediaErrorCode) : NaN;
    if (!isFinite(mediaCode) && info.code != null) mediaCode = Number(info.code);
    if (!isFinite(mediaCode) && error && typeof error === 'object' && error.code != null) mediaCode = Number(error.code);

    var parts = [];
    if (info.name) parts.push(String(info.name));
    if (info.reason) parts.push(String(info.reason));
    if (typeof error === 'string') parts.push(error);
    else if (error && typeof error === 'object') {
      if (error.name) parts.push(String(error.name));
      if (error.message) parts.push(String(error.message));
      if (error.code != null && typeof error.code !== 'number') parts.push(String(error.code));
    }
    var text = parts.join(' ').toLowerCase();

    if (text.indexOf('notallowederror') !== -1) return false;
    if (statusCode === 502 || statusCode === 503 || statusCode === 504) return true;
    if (/\b(?:502|503|504)\b/.test(text) && text.indexOf('aborterror') === -1) return true;
    if (text.indexOf('aborterror') !== -1 && !/timeout|timed out|timedout|watchdog/.test(text)) return false;
    if (mediaCode === 4) return true;
    if (/timeout|timed out|timedout|etimedout|watchdog_stall/.test(text)) return true;
    if (/\borb\b/.test(text) || text.indexOf('blocked_by_orb') !== -1
      || text.indexOf('blocked_by_response') !== -1) return true;
    return /format error|media_element_error|media_err_src_not_supported|notsupportederror|src_not_supported|no supported source/.test(text);
  }

  // -------------------------------------------------------------------------
  // Runtime state, cache, capability gating, and HTTP transports
  // -------------------------------------------------------------------------

  var memUrls = new Map();
  var memVisitor = null;
  var visitorInflight = null;
  var visitorGen = 0;
  var inflight = new Map();
  var capability = { value: null, ts: 0, ttl: STATUS_CACHE_MS };
  var forcedEnabled = null;
  var statusCheckInflight = null;
  var decoders = {};
  var lastAttempts = [];

  function resolveApiUrl(path) {
    try {
      if (root.songBuddyApi && typeof root.songBuddyApi.url === 'function') {
        return root.songBuddyApi.url(path);
      }
      if (typeof root.apiUrl === 'function') return root.apiUrl(path);
    } catch (e) { /* ignore */ }
    return path;
  }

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

  function urlCacheKey(videoId, quality) {
    return URL_CACHE_PREFIX + String(videoId == null ? '' : videoId) + ':' + normalizeQuality(quality);
  }

  function readUrlIndex() {
    var parsed = readJson(storageGet(URL_CACHE_INDEX_KEY));
    if (Array.isArray(parsed)) {
      return parsed.filter(function (k) {
        return typeof k === 'string' && k.indexOf(URL_CACHE_PREFIX) === 0;
      });
    }
    return [];
  }

  function writeUrlIndex(keys) {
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

  function clearVisitorCache() {
    visitorGen += 1;
    memVisitor = null;
    visitorInflight = null;
    storageRemove(VISITOR_STORAGE_KEY);
  }

  function loadStoredVisitor(now) {
    var stored = readJson(storageGet(VISITOR_STORAGE_KEY));
    if (!stored) return null;
    var session = {
      visitor: typeof stored.visitor === 'string' ? stored.visitor : '',
      cookie: typeof stored.cookie === 'string' ? stored.cookie : '',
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

  function isNative() {
    try {
      var cap = root && root.Capacitor;
      return !!(cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform());
    } catch (e) {
      return false;
    }
  }

  function getNativeHttp() {
    try {
      var cap = root && root.Capacitor;
      if (!cap) return null;
      var http = cap.Plugins && cap.Plugins.CapacitorHttp;
      if (!http && typeof cap.registerPlugin === 'function') {
        http = cap.registerPlugin('CapacitorHttp');
      }
      if (!http) return null;
      if (typeof http.request === 'function' || typeof http.post === 'function' || typeof http.get === 'function') {
        return http;
      }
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

  /** One native request with a hard wall-clock cap; resolves null on timeout/error. */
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

  function fetchWithTimeout(url, options, timeoutMs) {
    var fetchFn = root && typeof root.fetch === 'function' ? root.fetch : null;
    if (!fetchFn) return Promise.resolve(null);
    var controller = null;
    var timer = null;
    try {
      if (typeof root.AbortController === 'function') controller = new root.AbortController();
    } catch (e) { controller = null; }
    return new Promise(function (resolve) {
      var settled = false;
      function finish(value) {
        if (settled) return;
        settled = true;
        if (timer) { clearTimeout(timer); timer = null; }
        resolve(value);
      }
      try {
        if (timeoutMs && timeoutMs > 0 && timeoutMs < 1e9) {
          timer = setTimeout(function () {
            try { if (controller) controller.abort(); } catch (e) { /* ignore */ }
            finish(null);
          }, timeoutMs);
          if (timer && typeof timer.unref === 'function') timer.unref();
        }
        var opts = {};
        for (var k in (options || {})) {
          if (Object.prototype.hasOwnProperty.call(options, k)) opts[k] = options[k];
        }
        if (controller) opts.signal = controller.signal;
        Promise.resolve(fetchFn(url, opts)).then(finish, function () { finish(null); });
      } catch (e) {
        finish(null);
      }
    });
  }

  function fetchJson(path, timeoutMs) {
    return fetchWithTimeout(resolveApiUrl(path), { method: 'GET', headers: { 'Accept': 'application/json' } }, timeoutMs || BACKEND_TIMEOUT_MS)
      .then(function (resp) {
        if (!resp) return { ok: false, status: 0, data: null };
        var status = Number(resp.status) || 0;
        if (typeof resp.json === 'function') {
          return Promise.resolve(resp.json()).then(function (data) {
            return { ok: !!resp.ok && status >= 200 && status < 300, status: status, data: data };
          }, function () {
            return { ok: false, status: status, data: null };
          });
        }
        var data = resp.data;
        if (typeof data === 'string') {
          try { data = JSON.parse(data); } catch (e) { data = null; }
        }
        return { ok: !!resp.ok || status === 200, status: status, data: data || null };
      }, function () {
        return { ok: false, status: 0, data: null };
      });
  }

  function setCapability(value, ttlMs) {
    capability = {
      value: value === true,
      ts: Date.now(),
      ttl: typeof ttlMs === 'number' && ttlMs > 0 ? ttlMs : STATUS_CACHE_MS
    };
  }

  function isEnabled(force) {
    if (forcedEnabled !== null) return Promise.resolve(forcedEnabled);
    var now = Date.now();
    if (!force && capability.ts && (now - capability.ts) < capability.ttl) {
      return Promise.resolve(capability.value === true);
    }
    if (statusCheckInflight) return statusCheckInflight;
    statusCheckInflight = fetchJson('/api/secondary/status', 4500).then(function (res) {
      var enabled = !!(res && res.ok && res.data && res.data.enabled === true);
      if (res && res.status === 404) {
        // Feature namespace disabled server-side: remember longer to fail open quietly.
        setCapability(false, STATUS_CACHE_MS * 4);
      } else if (res && res.ok) {
        setCapability(enabled, STATUS_CACHE_MS);
      } else {
        // Transient failure: stay off briefly, then probe again on a later track.
        setCapability(false, 30000);
      }
      statusCheckInflight = null;
      return enabled;
    }, function () {
      setCapability(false, 30000);
      statusCheckInflight = null;
      return false;
    });
    return statusCheckInflight;
  }

  function isEnabledCached() {
    if (forcedEnabled !== null) return forcedEnabled;
    if (!capability.ts) return null;
    var now = Date.now();
    if ((now - capability.ts) >= capability.ttl) return null;
    return capability.value === true;
  }

  // -------------------------------------------------------------------------
  // Native on-device multi-client resolution (CapacitorHttp)
  // -------------------------------------------------------------------------

  function clampTimeout(wanted, remaining) {
    return Math.max(MIN_REQUEST_MS, Math.min(wanted, Math.max(0, remaining)));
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
      // Ignore a watch response whose visitor generation was rotated while
      // the request was still in flight.
      if (gen !== visitorGen) return null;
      saveVisitorSession(session);
      return session;
    });

    // Share non-forced fetches between concurrent resolves; never share a
    // forced rotation with a stale visitor request.
    if (!force) {
      visitorInflight = request;
      var clear = function () {
        if (visitorInflight === request) visitorInflight = null;
      };
      request.then(clear, clear);
    }
    return request;
  }

  function nativePlayerRequest(http, profile, videoId, session, deadline) {
    var remaining = deadline - Date.now();
    if (remaining < MIN_REQUEST_MS) return Promise.resolve(null);
    var timeoutMs = clampTimeout(PLAYER_TIMEOUT_MS, remaining);
    var options = {
      url: PLAYER_URL,
      method: 'POST',
      headers: buildPlayerHeaders(videoId, profile, session),
      data: JSON.stringify(buildPlayerPayload(videoId, profile, session && session.visitor)),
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

  function statusLabel(data) {
    var status = playerStatus(data);
    return status || 'no_audio';
  }

  /** Runs one client profile, rotating a visitor-backed identity once on failure. */
  function tryNativeProfile(http, profile, videoId, quality, deadline, isCurrent) {
    var attempts = [];
    var needsVisitor = !!profile.needsVisitor;
    var sessionPromise = needsVisitor ? fetchVisitorSession(false, deadline) : Promise.resolve(null);

    return sessionPromise.then(function (session) {
      if (!isCurrent()) return null;
      if (needsVisitor && (!session || !session.visitor)) {
        attempts.push(profile.name + ':no_visitor');
        return { result: null, attempts: attempts };
      }
      return nativePlayerRequest(http, profile, videoId, session, deadline).then(function (data) {
        if (!isCurrent()) return null;
        if (data) {
          var result = extractResultFromPlayerData(data, profile, videoId, quality, decoders);
          if (result) {
            attempts.push(profile.name + ':ok');
            return { result: result, attempts: attempts };
          }
          attempts.push(profile.name + ':' + statusLabel(data));
        } else {
          attempts.push(profile.name + ':no_data');
        }
        if (!needsVisitor) return { result: null, attempts: attempts };
        if (deadline - Date.now() < MIN_RETRY_BUDGET_MS) return { result: null, attempts: attempts };
        if (!isCurrent()) return null;
        // A challenged visitor identity (usually VISIONOS LOGIN_REQUIRED) gets
        // exactly one fresh watch-page session before moving on.
        return fetchVisitorSession(true, deadline).then(function (fresh) {
          if (!isCurrent()) return null;
          if (!fresh || !fresh.visitor) {
            attempts.push(profile.name + ':no_visitor');
            return { result: null, attempts: attempts };
          }
          return nativePlayerRequest(http, profile, videoId, fresh, deadline).then(function (retryData) {
            if (!isCurrent()) return null;
            if (retryData) {
              var retryResult = extractResultFromPlayerData(retryData, profile, videoId, quality, decoders);
              if (retryResult) {
                attempts.push(profile.name + ':ok');
                return { result: retryResult, attempts: attempts };
              }
              attempts.push(profile.name + ':' + statusLabel(retryData));
            } else {
              attempts.push(profile.name + ':no_data');
            }
            return { result: null, attempts: attempts };
          });
        });
      });
    }, function () {
      return { result: null, attempts: attempts };
    });
  }

  function runNativeResolve(videoId, quality, deadline, isCurrent) {
    var http = getNativeHttp();
    if (!http) return Promise.resolve(null);
    var attempts = [];
    var index = 0;

    function next() {
      if (!isCurrent()) return Promise.resolve(null);
      if (index >= CLIENT_PROFILES.length) return Promise.resolve(null);
      var remaining = deadline - Date.now();
      if (remaining < MIN_REQUEST_MS) {
        attempts.push(CLIENT_PROFILES[index].name + ':budget_exhausted');
        return Promise.resolve(null);
      }
      var profile = CLIENT_PROFILES[index++];
      return tryNativeProfile(http, profile, videoId, quality, deadline, isCurrent)
        .then(function (outcome) {
          if (!isCurrent()) return null;
          if (!outcome) return null;
          for (var i = 0; i < outcome.attempts.length; i++) attempts.push(outcome.attempts[i]);
          if (outcome.result) {
            var result = {};
            for (var k in outcome.result) {
              if (Object.prototype.hasOwnProperty.call(outcome.result, k)) result[k] = outcome.result[k];
            }
            result.clients_tried = attempts.slice();
            result.transport = 'native';
            lastAttempts = attempts.slice();
            return result;
          }
          return next();
        });
    }

    return next().then(function (result) {
      if (!result) lastAttempts = attempts.slice();
      return result;
    }, function () {
      lastAttempts = attempts.slice();
      return null;
    });
  }

  // -------------------------------------------------------------------------
  // Backend resolution and resolution orchestration
  // -------------------------------------------------------------------------

  function buildResolvePath(videoId, quality) {
    return '/api/secondary/resolve?id=' + encodeURIComponent(videoId)
      + '&quality=' + encodeURIComponent(normalizeQuality(quality));
  }

  function validBackendResult(data) {
    if (!data || typeof data !== 'object') return null;
    if (typeof data.stream_url !== 'string' || !/^https?:\/\//i.test(data.stream_url)) return null;
    return data;
  }

  function resolveViaBackendRaw(videoId, quality, timeoutMs) {
    if (!isAllowedVideoId(videoId)) return Promise.resolve({ result: null, disabled: false });
    var q = normalizeQuality(quality);
    var timeout = (typeof timeoutMs === 'number' && timeoutMs > 0) ? timeoutMs : BACKEND_TIMEOUT_MS;
    return fetchJson(buildResolvePath(videoId, q), timeout).then(function (res) {
      if (!res || !res.status) return { result: null, disabled: false };
      if (res.status === 404) {
        // The server has the feature disabled (or an older build without the
        // route): remember that and fail open to existing playback.
        setCapability(false, STATUS_CACHE_MS * 4);
        return { result: null, disabled: true };
      }
      if (!res.ok) {
        var err = res.data && typeof res.data === 'object' ? res.data.error : null;
        if (res.status === 502 || res.status === 503 || res.status === 504) {
          // Capability stays enabled; this track just could not be resolved.
          return { result: null, disabled: false, status: res.status, error: err || null };
        }
        return { result: null, disabled: false, status: res.status, error: err || null };
      }
      var data = validBackendResult(res.data);
      if (!data) return { result: null, disabled: false };
      var result = {};
      for (var k in data) {
        if (Object.prototype.hasOwnProperty.call(data, k)) result[k] = data[k];
      }
      result.transport = 'backend';
      return { result: result, disabled: false };
    }, function () {
      return { result: null, disabled: false };
    });
  }

  function resolveViaBackend(videoId, quality, timeoutMs) {
    try {
      return resolveViaBackendRaw(videoId, quality, timeoutMs)
        .then(function (out) { return out && out.result ? out.result : null; }, function () { return null; });
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  /**
   * Resolves a playable stream: native on-device InnerTube first, then the
   * backend JSON resolver. Never resolves a proxy stream URL and never throws.
   */
  function runResolve(videoId, quality, deadline, isCurrent) {
    var nativePromise = Promise.resolve(null);
    if (isNative() && getNativeHttp()) {
      nativePromise = runNativeResolve(videoId, quality, deadline, isCurrent);
    }
    return nativePromise.then(function (nativeResult) {
      if (!isCurrent()) return null;
      if (nativeResult) return nativeResult;
      return resolveViaBackendRaw(videoId, quality, BACKEND_TIMEOUT_MS).then(function (out) {
        if (!isCurrent()) return null;
        return out && out.result ? out.result : null;
      });
    }, function () {
      if (!isCurrent()) return null;
      return resolveViaBackend(videoId, quality);
    });
  }

  function resolve(videoId, quality) {
    try {
      if (!isAllowedVideoId(videoId)) return Promise.resolve(null);
      var q = normalizeQuality(quality);
      var key = urlCacheKey(videoId, q);
      return isEnabled().then(function (enabled) {
        if (!enabled) return null;
        var hit = readCachedEntry(key);
        if (hit) return hit;
        var existing = inflight.get(key);
        if (existing) return existing;

        var deadline = Date.now() + TOTAL_BUDGET_MS;
        var task;
        var isCurrent = function () { return inflight.get(key) === task; };
        task = runResolve(videoId, q, deadline, isCurrent).then(function (result) {
          if (!result) return null;
          // Results from a resolve that was invalidated/superseded mid-flight
          // must not be returned or written back into the URL cache.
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
      }).then(function (result) {
        return result || null;
      }, function () {
        return null;
      });
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  /** Warms the URL cache ahead of the next track; resolution only, never proxying. */
  function prefetch(videoId, quality) {
    try {
      if (!isAllowedVideoId(videoId)) return Promise.resolve(null);
      var q = normalizeQuality(quality);
      var hit = readCachedEntry(urlCacheKey(videoId, q));
      if (hit) return Promise.resolve(hit);
      if (isEnabledCached() === false) return Promise.resolve(null);
      return resolve(videoId, q).then(function (result) {
        return result || null;
      }, function () {
        return null;
      });
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  function invalidate(videoId, quality) {
    try {
      if (!isAllowedVideoId(videoId)) return false;
      var keys = [];
      if (quality === undefined || quality === null || quality === '') {
        var prefix = URL_CACHE_PREFIX + videoId + ':';
        memUrls.forEach(function (_value, key) {
          if (key.indexOf(prefix) === 0) keys.push(key);
        });
        var indexed = readUrlIndex();
        for (var i = 0; i < indexed.length; i++) {
          if (indexed[i].indexOf(prefix) === 0 && keys.indexOf(indexed[i]) === -1) keys.push(indexed[i]);
        }
        var qualities = ['high', 'low', 'auto'];
        for (var j = 0; j < qualities.length; j++) {
          var qk = urlCacheKey(videoId, qualities[j]);
          if (keys.indexOf(qk) === -1) keys.push(qk);
        }
      } else {
        keys.push(urlCacheKey(videoId, quality));
      }
      var removed = false;
      for (var k = 0; k < keys.length; k++) {
        var key = keys[k];
        if (inflight.has(key)) {
          inflight.delete(key);
          removed = true;
        }
        if (removeStoredUrlKey(key)) removed = true;
      }
      // An expired/403 media URL often means the shared visitor identity was
      // capped; rotate it so the next resolve starts with a fresh session.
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

  function buildProxyUrl(videoId, quality, attempt) {
    if (!isAllowedVideoId(videoId)) return '';
    var path = '/api/secondary/stream?id=' + encodeURIComponent(videoId)
      + '&quality=' + encodeURIComponent(normalizeQuality(quality));
    var attemptNum = Number(attempt);
    if (isFinite(attemptNum) && attemptNum > 0) path += '&attempt=' + Math.floor(attemptNum);
    return resolveApiUrl(path);
  }

  function setDecoders(next) {
    decoders = {};
    if (next && typeof next === 'object') {
      if (typeof next.signature === 'function') decoders.signature = next.signature;
      if (typeof next.nsig === 'function') decoders.nsig = next.nsig;
    }
    return {
      signature: typeof decoders.signature === 'function',
      nsig: typeof decoders.nsig === 'function'
    };
  }

  function getLastAttempts() {
    return lastAttempts.slice();
  }

  /**
   * Clears caches and in-memory state. Pass true/false to force the feature
   * gate on/off (primarily for tests and local diagnostics); omit to clear.
   */
  function resetForTests(enabledOverride) {
    memUrls.clear();
    inflight.clear();
    visitorGen += 1;
    memVisitor = null;
    visitorInflight = null;
    if (root) {
      try {
        var store = getStorage();
        if (store) {
          var keys = readUrlIndex().concat([URL_CACHE_INDEX_KEY, VISITOR_STORAGE_KEY]);
          for (var i = 0; i < keys.length; i++) store.removeItem(keys[i]);
        }
      } catch (e) { /* ignore */ }
    }
    capability = { value: null, ts: 0, ttl: STATUS_CACHE_MS };
    statusCheckInflight = null;
    decoders = {};
    lastAttempts = [];
    forcedEnabled = (enabledOverride === true || enabledOverride === false) ? enabledOverride : null;
  }

  return {
    version: VERSION,

    // Capability and resolution API used by app.js.
    isNative: isNative,
    isEnabled: isEnabled,
    isEnabledCached: isEnabledCached,
    resolve: resolve,
    resolveViaBackend: resolveViaBackend,
    prefetch: prefetch,
    invalidate: invalidate,
    cached: cached,
    buildProxyUrl: buildProxyUrl,
    shouldTriggerFallback: shouldTriggerFallback,
    setDecoders: setDecoders,
    getLastAttempts: getLastAttempts,
    resetForTests: resetForTests,

    // Pure helpers (unit-tested under Node).
    normalizeQuality: normalizeQuality,
    isAllowedVideoId: isAllowedVideoId,
    extractVisitorData: extractVisitorData,
    parseSetCookieHeader: parseSetCookieHeader,
    extractCookiesFromHeaders: extractCookiesFromHeaders,
    parseExpireEpoch: parseExpireEpoch,
    parseCipher: parseCipher,
    removeQueryParam: removeQueryParam,
    replaceOrAppendQueryParam: replaceOrAppendQueryParam,
    applyCipher: applyCipher,
    formatBitrate: formatBitrate,
    formatItag: formatItag,
    isOpusWebmFormat: isOpusWebmFormat,
    hasFormatSource: hasFormatSource,
    rankAudioFormats: rankAudioFormats,
    selectAudioFormat: selectAudioFormat,
    playerStatus: playerStatus,
    buildPlayerPayload: buildPlayerPayload,
    buildPlayerHeaders: buildPlayerHeaders,
    extractResultFromPlayerData: extractResultFromPlayerData,
    isUrlEntryFresh: isUrlEntryFresh,
    isFreshVisitorSession: isFreshVisitorSession,
    urlCacheKey: urlCacheKey,

    constants: {
      DESKTOP_UA: DESKTOP_UA,
      VR_UA: VR_UA,
      TV_UA: TV_UA,
      VISIONOS_UA: VISIONOS_UA,
      IOS_UA: IOS_UA,
      WATCH_URL: WATCH_URL,
      PLAYER_URL: PLAYER_URL,
      CLIENT_PROFILES: CLIENT_PROFILES,
      URL_CACHE_PREFIX: URL_CACHE_PREFIX,
      URL_CACHE_INDEX_KEY: URL_CACHE_INDEX_KEY,
      URL_CACHE_MARGIN_MS: URL_CACHE_MARGIN_MS,
      URL_CACHE_MAX: URL_CACHE_MAX,
      VISITOR_STORAGE_KEY: VISITOR_STORAGE_KEY,
      VISITOR_TTL_MS: VISITOR_TTL_MS,
      TOTAL_BUDGET_MS: TOTAL_BUDGET_MS,
      WATCH_TIMEOUT_MS: WATCH_TIMEOUT_MS,
      PLAYER_TIMEOUT_MS: PLAYER_TIMEOUT_MS,
      BACKEND_TIMEOUT_MS: BACKEND_TIMEOUT_MS,
      STATUS_CACHE_MS: STATUS_CACHE_MS
    }
  };
});
