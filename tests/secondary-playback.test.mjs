// Unit tests for public/secondary-playback.js — no network access.
// Run with: node --test tests/secondary-playback.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const MODULE_PATH = require.resolve('../public/secondary-playback.js');
const originalFetch = globalThis.fetch;

function loadFresh() {
  delete require.cache[MODULE_PATH];
  return require(MODULE_PATH);
}

function makeStorage() {
  const map = new Map();
  return {
    get length() { return map.size; },
    key(i) { return Array.from(map.keys())[i] ?? null; },
    getItem(k) { return map.has(String(k)) ? map.get(String(k)) : null; },
    setItem(k, v) { map.set(String(k), String(v)); },
    removeItem(k) { map.delete(String(k)); },
    clear() { map.clear(); }
  };
}

function cleanupGlobals() {
  delete globalThis.Capacitor;
  delete globalThis.localStorage;
  delete globalThis.songBuddyApi;
  delete globalThis.apiUrl;
  if (originalFetch === undefined) delete globalThis.fetch;
  else globalThis.fetch = originalFetch;
}

const VIDEO_ID = '4NRXx6U8ABQ';
const OTHER_ID = 'fJ9rUzIMcZQ';
const nowSec = () => Math.floor(Date.now() / 1000);

function googlevideoUrl(itag, expire, id = VIDEO_ID) {
  return `https://rr1---sn-test.googlevideo.com/videoplayback?id=${id}&itag=${itag}&expire=${expire}&mime=audio%2Fwebm&source=youtube`;
}

function sampleFormats({ expire = nowSec() + 3600, id = VIDEO_ID } = {}) {
  return [
    {
      itag: 140,
      mimeType: 'audio/mp4; codecs="mp4a.40.2"',
      bitrate: 129000,
      contentLength: '3000000',
      url: googlevideoUrl(140, expire, id)
    },
    {
      itag: 251,
      mimeType: 'audio/webm; codecs="opus"',
      bitrate: 141000,
      contentLength: '3347570',
      url: googlevideoUrl(251, expire, id)
    }
  ];
}

function samplePlayerData({ expire, status = 'OK', formats, title = 'Test Song', author = 'Test Artist', lengthSeconds = '201' } = {}) {
  const adaptiveFormats = status === 'OK' ? (formats || sampleFormats({ expire })) : [];
  const payload = {
    playabilityStatus: { status },
    videoDetails: { title, author, lengthSeconds }
  };
  if (status === 'OK') payload.streamingData = { adaptiveFormats, formats: [] };
  return payload;
}

function sampleStreamResult(overrides = {}) {
  const expire = nowSec() + 3600;
  return {
    stream_url: googlevideoUrl(251, expire),
    title: 'Backend Song',
    artist: 'Backend Artist',
    duration: 180,
    ext: 'webm',
    acodec: 'opus',
    abr: 141,
    itag: 251,
    content_length: 3347570,
    expires_at: expire,
    source: 'secondary_innertube_visionos',
    ...overrides
  };
}

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data
  };
}

function installFetchMock(handler) {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    calls.push({ url: u, options });
    return handler(u, options, calls);
  };
  return calls;
}

function installNativeMock(handlers = {}) {
  const calls = { watch: 0, player: 0, requests: [], playersByClient: {} };
  const playerBodies = [];
  const playerHeaders = [];
  const http = {
    async request(options) {
      calls.requests.push(options);
      if (String(options.url).startsWith('https://www.youtube.com/watch')) {
        calls.watch += 1;
        if (handlers.watch) return handlers.watch(options, calls.watch, calls);
        return {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Set-Cookie': `VISITOR_INFO1_LIVE=vc${calls.watch}; Path=/; Domain=.youtube.com; Secure, YSC=ysc; Path=/`
          },
          data: `<html><script>var x = {"VISITOR_DATA":"VISITOR_${calls.watch}","visitorData":"VISITOR_${calls.watch}"};</script></html>`
        };
      }
      if (String(options.url).startsWith('https://www.youtube.com/youtubei/v1/player')) {
        calls.player += 1;
        const body = JSON.parse(options.data || '{}');
        const clientName = body?.context?.client?.clientName || '';
        calls.playersByClient[clientName] = (calls.playersByClient[clientName] || 0) + 1;
        playerBodies.push(body);
        playerHeaders.push(options.headers);
        if (handlers.player) return handlers.player(options, calls.player, body, calls.watch, calls);
        return { status: 200, headers: { 'Content-Type': 'application/json' }, data: JSON.stringify(samplePlayerData()) };
      }
      return { status: 404, headers: {}, data: '' };
    }
  };
  globalThis.Capacitor = {
    isNativePlatform: () => (handlers.isNative ? handlers.isNative() : true),
    Plugins: { CapacitorHttp: http }
  };
  globalThis.localStorage = handlers.storage || makeStorage();
  return { calls, playerBodies, playerHeaders, http };
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test('normalizeQuality, isAllowedVideoId, and urlCacheKey', () => {
  const api = loadFresh();
  assert.equal(api.normalizeQuality('high'), 'high');
  assert.equal(api.normalizeQuality('HIGH'), 'high');
  assert.equal(api.normalizeQuality('low'), 'low');
  assert.equal(api.normalizeQuality('auto'), 'auto');
  assert.equal(api.normalizeQuality('medium'), 'auto');
  assert.equal(api.normalizeQuality('med'), 'auto');
  assert.equal(api.normalizeQuality(''), 'high');
  assert.equal(api.normalizeQuality(null), 'high');
  assert.equal(api.normalizeQuality('ultra'), 'high');

  assert.equal(api.isAllowedVideoId(VIDEO_ID), true);
  assert.equal(api.isAllowedVideoId('abc_DEF-123'), true);
  for (const bad of ['', null, 123, 'short', '4NRXx6U8ABQX', '4NRXx6U8AB!', '4NRXx6U8ABQ ']) {
    assert.equal(api.isAllowedVideoId(bad), false);
  }

  assert.equal(api.urlCacheKey(VIDEO_ID, 'high'), `sb_secondary_v1:${VIDEO_ID}:high`);
  assert.equal(api.urlCacheKey(VIDEO_ID, 'LOW'), `sb_secondary_v1:${VIDEO_ID}:low`);
  assert.equal(api.urlCacheKey(VIDEO_ID, undefined), `sb_secondary_v1:${VIDEO_ID}:high`);
});

test('extractVisitorData / parseSetCookieHeader / extractCookiesFromHeaders', () => {
  const api = loadFresh();
  assert.equal(api.extractVisitorData('foo "VISITOR_DATA":"Cg0KC2FiYw" bar'), 'Cg0KC2FiYw');
  assert.equal(api.extractVisitorData('{"visitorData":"Cg0KC2RlZg=="}'), 'Cg0KC2RlZg==');
  assert.equal(api.extractVisitorData('<html>nothing</html>'), null);
  assert.equal(api.extractVisitorData(''), null);
  assert.equal(api.extractVisitorData(null), null);

  assert.equal(
    api.parseSetCookieHeader(['A=1; Path=/; Secure', 'B=2; Domain=.youtube.com; HttpOnly']),
    'A=1; B=2'
  );
  const folded = 'VISITOR_INFO1_LIVE=abc; Domain=.youtube.com; Path=/; Expires=Wed, 01-Jan-2027 00:00:00 GMT; Secure, '
    + 'YSC=xyz; Path=/; SameSite=None';
  assert.equal(api.parseSetCookieHeader(folded), 'VISITOR_INFO1_LIVE=abc; YSC=xyz');
  assert.equal(api.parseSetCookieHeader('A=1; A=2; Path=/'), 'A=1');
  assert.equal(api.parseSetCookieHeader('Path=/; Secure'), '');
  assert.equal(api.parseSetCookieHeader(''), '');

  assert.equal(
    api.extractCookiesFromHeaders({ 'content-type': 'text/html', 'SET-COOKIE': 'A=1; Path=/, B=2; Path=/' }),
    'A=1; B=2'
  );
  assert.equal(
    api.extractCookiesFromHeaders({ 'Set-Cookie': ['A=1; Path=/', 'B=2; Secure'] }),
    'A=1; B=2'
  );
  assert.equal(api.extractCookiesFromHeaders({ 'Content-Type': 'text/html' }), '');
  assert.equal(api.extractCookiesFromHeaders(null), '');
});

test('parseExpireEpoch only reads positive expire params', () => {
  const api = loadFresh();
  assert.equal(api.parseExpireEpoch('https://rr1.googlevideo.com/videoplayback?expire=1893456000&id=x'), 1893456000);
  assert.equal(api.parseExpireEpoch('https://rr1.googlevideo.com/videoplayback?id=x&expire=1893456000#frag'), 1893456000);
  assert.equal(api.parseExpireEpoch('https://rr1.googlevideo.com/videoplayback?expire=0'), null);
  assert.equal(api.parseExpireEpoch('https://rr1.googlevideo.com/videoplayback?notexpire=1893456000'), null);
  assert.equal(api.parseExpireEpoch('https://rr1.googlevideo.com/videoplayback?expire=abc'), null);
  assert.equal(api.parseExpireEpoch(null), null);
});

test('parseCipher decodes url-encoded ciphers and remove/replace helpers preserve other params', () => {
  const api = loadFresh();
  const raw = 's=ABC%3D&sp=sig&url=' + encodeURIComponent('https://rr1.googlevideo.com/videoplayback?id=abc&expire=1893456000&n=xyz');
  const parsed = api.parseCipher(raw);
  assert.equal(parsed.s, 'ABC=');
  assert.equal(parsed.sp, 'sig');
  assert.equal(parsed.url, 'https://rr1.googlevideo.com/videoplayback?id=abc&expire=1893456000&n=xyz');
  assert.equal(api.parseCipher(''), null);
  assert.equal(api.parseCipher('not-a-cipher'), null);
  assert.equal(api.parseCipher('s=ABC'), null);

  assert.equal(
    api.removeQueryParam('https://x.test/v?expire=1&sig=old&id=2', 'sig'),
    'https://x.test/v?expire=1&id=2'
  );
  assert.equal(
    api.removeQueryParam('https://x.test/v?expire=1&signature=old&id=2', 'signature'),
    'https://x.test/v?expire=1&id=2'
  );
  assert.equal(api.removeQueryParam('https://x.test/v?id=2', 'sig'), 'https://x.test/v?id=2');
  assert.equal(
    api.replaceOrAppendQueryParam('https://x.test/v?id=2&sig=old', 'sig', 'a+b/c='),
    'https://x.test/v?id=2&sig=a%2Bb%2Fc%3D'
  );
  assert.equal(
    api.replaceOrAppendQueryParam('https://x.test/v?id=2', 'sig', 'new'),
    'https://x.test/v?id=2&sig=new'
  );
});

test('applyCipher handles direct URLs, signature decoders, nsig transforms, and skips undecodable formats', () => {
  const api = loadFresh();
  const direct = api.applyCipher({ url: 'https://rr1.googlevideo.com/videoplayback?id=1&expire=1893456000' });
  assert.equal(direct.url, 'https://rr1.googlevideo.com/videoplayback?id=1&expire=1893456000');
  assert.equal(direct.cipher_used, false);
  assert.equal(direct.signature_applied, false);
  assert.equal(direct.nsig_present, false);

  const cipher = 's=' + encodeURIComponent('ABC==') + '&sp=signature&url='
    + encodeURIComponent('https://rr1.googlevideo.com/videoplayback?id=1&sig=old&expire=1893456000');
  assert.equal(api.applyCipher({ signatureCipher: cipher }), null, 'signed formats without decoder are skipped');
  assert.equal(api.applyCipher({ signatureCipher: cipher }, { signature: () => null }), null);
  const signed = api.applyCipher({ signatureCipher: cipher }, { signature: (v) => `${v.toLowerCase()}-ok` });
  assert.ok(signed);
  assert.equal(signed.cipher_used, true);
  assert.equal(signed.signature_applied, true);
  assert.ok(signed.url.includes('signature=abc%3D%3D-ok'));
  assert.ok(!/[?&]sig=old/.test(signed.url), 'stale sig parameter must be removed');

  const nsigFmt = { url: 'https://rr1.googlevideo.com/videoplayback?id=1&n=old+token&expire=1893456000' };
  const transformed = api.applyCipher(nsigFmt, { nsig: (v) => `${v}-new` });
  assert.equal(transformed.nsig_present, true);
  assert.equal(transformed.nsig_applied, true);
  assert.ok(transformed.url.includes('n=old%20token-new'), 'decoded n token is replaced and encoded');
  assert.ok(transformed.url.includes('expire=1893456000'));

  const untouched = api.applyCipher(nsigFmt);
  assert.equal(untouched.url, nsigFmt.url);
  assert.equal(untouched.nsig_present, true);
  assert.equal(untouched.nsig_applied, false);
  const failed = api.applyCipher(nsigFmt, { nsig: () => { throw new Error('no decoder'); } });
  assert.equal(failed.url, nsigFmt.url, 'nsig failure keeps the direct URL usable');
});

test('rankAudioFormats / selectAudioFormat: 251 first, AAC 140/139 fallback, then remaining audio', () => {
  const api = loadFresh();
  const formats = [
    { itag: 249, mimeType: 'audio/webm; codecs="opus"', bitrate: 50000, url: 'u249' },
    { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130000, url: 'u140' },
    { itag: 251, mimeType: 'audio/webm; codecs="opus"', bitrate: 140000, url: 'u251' },
    { itag: 139, mimeType: 'audio/mp4; codecs="mp4a.40.5"', bitrate: 48000, url: 'u139' },
    { itag: 137, mimeType: 'video/mp4; codecs="avc1"', bitrate: 3000000, url: 'video' }
  ];
  assert.deepEqual(api.rankAudioFormats(formats, 'high').map((f) => f.itag), [251, 140, 139, 249]);
  assert.equal(api.selectAudioFormat(formats, 'high').itag, 251);
  assert.equal(api.selectAudioFormat(formats.filter((f) => f.itag !== 251), 'high').itag, 140);
  assert.equal(api.selectAudioFormat(formats.filter((f) => f.itag !== 251 && f.itag !== 140), 'high').itag, 139);

  assert.equal(api.selectAudioFormat(formats, 'low').itag, 249);
  assert.equal(api.selectAudioFormat(formats, 'auto').itag, 251, 'auto takes the highest bitrate (251 at 140k)');

  const filtered = api.selectAudioFormat([
    null, 'junk',
    { mimeType: 'video/mp4', bitrate: 900000, url: 'video' },
    { mimeType: 'audio/webm', bitrate: 999000, url: 'otf', type: 'FORMAT_STREAM_TYPE_OTF' },
    { mimeType: 'audio/webm', bitrate: 999000 },
    { mimeType: 'audio/webm', bitrate: 999000, url: '' },
    { itag: 250, mimeType: 'audio/webm; codecs="opus"', bitrate: '70000', url: 'the-one' }
  ], 'high');
  assert.equal(filtered.url, 'the-one');
  assert.equal(api.selectAudioFormat([], 'high'), null);
  assert.equal(api.selectAudioFormat(null, 'high'), null);
});

test('buildPlayerPayload / buildPlayerHeaders follow the multi-client InnerTube contract', () => {
  const api = loadFresh();
  const profile = api.constants.CLIENT_PROFILES.find((p) => p.name === 'ANDROID_VR');
  const payload = api.buildPlayerPayload(VIDEO_ID, profile, 'VISITOR_1');
  assert.equal(payload.videoId, VIDEO_ID);
  assert.equal(payload.context.client.clientName, 'ANDROID_VR');
  assert.equal(payload.context.client.clientVersion, profile.version);
  assert.equal(payload.context.client.androidSdkVersion, 32);
  assert.equal(payload.context.client.visitorData, 'VISITOR_1');
  assert.equal(payload.contentCheckOk, true);
  assert.equal(payload.racyCheckOk, true);

  const headers = api.buildPlayerHeaders(VIDEO_ID, profile, { visitor: 'VISITOR_1', cookie: 'A=1; B=2' });
  assert.equal(headers['X-YouTube-Client-Name'], '28');
  assert.equal(headers['X-YouTube-Client-Version'], profile.version);
  assert.equal(headers['User-Agent'], profile.userAgent);
  assert.equal(headers['X-Goog-Visitor-Id'], 'VISITOR_1');
  assert.equal(headers['Cookie'], 'A=1; B=2');
  assert.equal(headers.Referer, `https://www.youtube.com/watch?v=${VIDEO_ID}`);

  const noSession = api.buildPlayerHeaders(VIDEO_ID, profile, null);
  assert.equal(noSession['X-Goog-Visitor-Id'], undefined);
  assert.equal(noSession.Cookie, undefined);

  assert.equal(api.playerStatus(samplePlayerData()), 'OK');
  assert.equal(api.playerStatus(samplePlayerData({ status: 'LOGIN_REQUIRED' })), 'LOGIN_REQUIRED');
  assert.equal(api.playerStatus({}), '');
  assert.equal(api.playerStatus(null), '');
});

test('extractResultFromPlayerData maps stream fields, prefers 251, and accepts AAC fallback', () => {
  const api = loadFresh();
  const expire = nowSec() + 3600;
  const webProfile = api.constants.CLIENT_PROFILES.find((p) => p.name === 'WEB_REMIX');
  const visionProfile = api.constants.CLIENT_PROFILES.find((p) => p.name === 'VISIONOS');
  const data = samplePlayerData({ expire });

  const result = api.extractResultFromPlayerData(data, webProfile, VIDEO_ID, 'high');
  assert.ok(result);
  assert.equal(result.itag, 251);
  assert.equal(result.ext, 'webm');
  assert.equal(result.acodec, 'opus');
  assert.equal(result.abr, 141);
  assert.equal(result.content_length, 3347570);
  assert.equal(result.title, 'Test Song');
  assert.equal(result.artist, 'Test Artist');
  assert.equal(result.duration, 201);
  assert.equal(result.expires_at, expire);
  assert.equal(result.source, 'secondary_innertube_web_remix');
  assert.equal(result.video_id, VIDEO_ID);
  assert.equal(result.range_capable, false);
  assert.ok(result.stream_url.includes('itag=251'));

  const vision = api.extractResultFromPlayerData(data, visionProfile, VIDEO_ID, 'high');
  assert.equal(vision.range_capable, true);
  assert.equal(vision.source, 'secondary_innertube_visionos');

  // Rejections
  assert.equal(api.extractResultFromPlayerData(samplePlayerData({ status: 'LOGIN_REQUIRED' }), webProfile, VIDEO_ID), null);
  assert.equal(api.extractResultFromPlayerData({ playabilityStatus: { status: 'OK' } }, webProfile, VIDEO_ID), null);
  assert.equal(api.extractResultFromPlayerData(samplePlayerData({ formats: [] }), webProfile, VIDEO_ID), null);
  assert.equal(api.extractResultFromPlayerData(null, webProfile, VIDEO_ID), null);

  // Signed 251 without decoder is skipped and AAC 140 is selected.
  const cipher = 's=TOKEN&sp=sig&url=' + encodeURIComponent(googlevideoUrl(251, expire).replace('https://', 'https://'));
  const formats = [
    { itag: 251, mimeType: 'audio/webm; codecs="opus"', bitrate: 141000, signatureCipher: cipher },
    { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 129000, url: googlevideoUrl(140, expire) }
  ];
  const fallback = api.extractResultFromPlayerData(samplePlayerData({ formats }), webProfile, VIDEO_ID, 'high');
  assert.equal(fallback.itag, 140);
  assert.equal(fallback.ext, 'm4a');
  assert.equal(fallback.acodec, 'aac');

  const decoded = api.extractResultFromPlayerData(
    samplePlayerData({ formats }), webProfile, VIDEO_ID, 'high', { signature: (v) => v.toLowerCase() }
  );
  assert.equal(decoded.itag, 251);
  assert.equal(decoded.signature_applied, true);
  assert.ok(decoded.stream_url.includes('sig=token'));

  // Audio delivered through streamingData.formats is also considered.
  const muxed = {
    playabilityStatus: { status: 'OK' },
    streamingData: {
      formats: [{ itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 129000, url: googlevideoUrl(140, expire) }]
    }
  };
  assert.equal(api.extractResultFromPlayerData(muxed, webProfile, VIDEO_ID, 'high').itag, 140);
});

test('isUrlEntryFresh enforces the 60s safety margin and numeric expiry', () => {
  const api = loadFresh();
  const expire = 1893456000;
  const entry = { stream_url: 'https://rr1.googlevideo.com/videoplayback?expire=' + expire, expires_at: expire };
  assert.equal(api.isUrlEntryFresh(entry, (expire - 61) * 1000), true);
  assert.equal(api.isUrlEntryFresh(entry, (expire - 60) * 1000), true);
  assert.equal(api.isUrlEntryFresh(entry, (expire - 59) * 1000), false);
  assert.equal(api.isUrlEntryFresh({ ...entry, stream_url: 'ftp://x' }, 0), false);
  assert.equal(api.isUrlEntryFresh({ ...entry, expires_at: 0 }, 0), false);
  assert.equal(api.isUrlEntryFresh(null, 0), false);
});

test('isFreshVisitorSession enforces the TTL and tolerates small clock skew', () => {
  const api = loadFresh();
  const ts = 1_000_000;
  const session = { visitor: 'V', cookie: 'A=1', ts };
  assert.equal(api.isFreshVisitorSession(session, ts + 1000), true);
  assert.equal(api.isFreshVisitorSession(session, ts + api.constants.VISITOR_TTL_MS - 1), true);
  assert.equal(api.isFreshVisitorSession(session, ts + api.constants.VISITOR_TTL_MS), false);
  assert.equal(api.isFreshVisitorSession(session, ts - 30000), true);
  assert.equal(api.isFreshVisitorSession(session, ts - 61000), false);
  assert.equal(api.isFreshVisitorSession({ visitor: '', ts }, ts), false);
  assert.equal(api.isFreshVisitorSession(null, ts), false);
});

test('shouldTriggerFallback classifies 502, timeouts, ORB, and media format errors only', () => {
  const api = loadFresh();

  assert.equal(api.shouldTriggerFallback({ status: 502 }), true);
  assert.equal(api.shouldTriggerFallback({ statusCode: 503 }), true);
  assert.equal(api.shouldTriggerFallback({ status: 504 }), true);
  assert.equal(api.shouldTriggerFallback({ status: 500 }), false);
  assert.equal(api.shouldTriggerFallback({ status: 404 }), false);
  assert.equal(api.shouldTriggerFallback(502), true);
  assert.equal(api.shouldTriggerFallback(502, null, null), true);
  assert.equal(api.shouldTriggerFallback(404, null, null), false);

  assert.equal(api.shouldTriggerFallback({ error: 'The operation timed out' }), true);
  assert.equal(api.shouldTriggerFallback({ name: 'TimeoutError', message: 'request timed out' }), true);
  assert.equal(api.shouldTriggerFallback(null, new Error('ETIMEDOUT'), null), true);
  assert.equal(api.shouldTriggerFallback({ reason: 'watchdog_stall' }), true);
  assert.equal(api.shouldTriggerFallback({ error: 'watchdog_stall' }), true);

  assert.equal(api.shouldTriggerFallback({ reason: 'MEDIA_ELEMENT_ERROR: Format error' }), true);
  assert.equal(api.shouldTriggerFallback({ reason: 'MEDIA_ELEMENT_ERROR: Format error', mediaErrorCode: 4 }), true);
  assert.equal(api.shouldTriggerFallback({ code: 4 }), true);
  assert.equal(api.shouldTriggerFallback({ mediaErrorCode: 3 }), false);
  assert.equal(api.shouldTriggerFallback({ error: 'NotSupportedError: no supported source' }), true);
  assert.equal(api.shouldTriggerFallback({ error: 'MEDIA_ERR_SRC_NOT_SUPPORTED' }), true);

  assert.equal(api.shouldTriggerFallback({ reason: 'ERR_BLOCKED_BY_ORB' }), true);
  assert.equal(api.shouldTriggerFallback({ error: 'net::ERR_BLOCKED_BY_RESPONSE' }), true);
  assert.equal(api.shouldTriggerFallback({ error: 'Response blocked by ORB' }), true);

  // User-gesture and abort errors are not secondary-playback triggers.
  assert.equal(api.shouldTriggerFallback({ name: 'NotAllowedError', message: 'play() failed' }), false);
  assert.equal(api.shouldTriggerFallback({ error: 'NotAllowedError: play() failed because the user did not interact' }), false);
  assert.equal(api.shouldTriggerFallback({ error: 'AbortError: The play() request was interrupted by a new load request' }), false);
  assert.equal(api.shouldTriggerFallback({ name: 'AbortError', message: 'The operation was aborted.' }), false);
  assert.equal(api.shouldTriggerFallback({ reason: 'MEDIA_ELEMENT_ERROR: Empty src attribute' }), true,
    'matches the server resolver broad MEDIA_ELEMENT_ERROR trigger');
  assert.equal(api.shouldTriggerFallback({ reason: 'MEDIA_ERR_DECODE' }), false);
  assert.equal(api.shouldTriggerFallback({ status: 200 }), false);
  assert.equal(api.shouldTriggerFallback({}), false);
  assert.equal(api.shouldTriggerFallback('MEDIA_ELEMENT_ERROR: Format error'), true);
  assert.equal(api.shouldTriggerFallback('AbortError'), false);
});

// ---------------------------------------------------------------------------
// Runtime: backend resolution, capability gating, cache, prefetch, proxy URL
// ---------------------------------------------------------------------------

test('web resolve probes status, calls the backend JSON resolver, and caches the URL', async () => {
  globalThis.localStorage = makeStorage();
  const stream = sampleStreamResult();
  const calls = installFetchMock((u) => {
    if (u.endsWith('/api/secondary/status')) return jsonResponse({ enabled: true, version: 1 });
    if (u.includes('/api/secondary/resolve')) return jsonResponse(stream);
    return jsonResponse({ error: 'unexpected' }, 500);
  });
  const api = loadFresh();
  try {
    assert.equal(api.isEnabledCached(), null);
    const result = await api.resolve(VIDEO_ID, 'HIGH');
    assert.ok(result);
    assert.equal(result.stream_url, stream.stream_url);
    assert.equal(result.transport, 'backend');
    assert.equal(api.isEnabledCached(), true);
    assert.equal(calls.length, 2);
    assert.ok(calls[0].url.endsWith('/api/secondary/status'));
    assert.equal(calls[1].url, `/api/secondary/resolve?id=${VIDEO_ID}&quality=high`);
    assert.ok(!calls.some((c) => c.url.includes('/api/secondary/stream')));
    assert.ok(api.cached(VIDEO_ID, 'high'));
    assert.ok(globalThis.localStorage.getItem(`sb_secondary_v1:${VIDEO_ID}:high`));
    assert.deepEqual(
      JSON.parse(globalThis.localStorage.getItem(api.constants.URL_CACHE_INDEX_KEY)),
      [`sb_secondary_v1:${VIDEO_ID}:high`]
    );

    const again = await api.resolve(VIDEO_ID, 'high');
    assert.equal(again.stream_url, stream.stream_url);
    assert.equal(calls.length, 2, 'cached URL and cached capability need no network');

    assert.equal(api.invalidate(VIDEO_ID, 'high'), true);
    assert.equal(api.cached(VIDEO_ID, 'high'), null);
    assert.equal(globalThis.localStorage.getItem(`sb_secondary_v1:${VIDEO_ID}:high`), null);
    assert.equal(api.invalidate(VIDEO_ID, 'high'), false);
    const fresh = await api.resolve(VIDEO_ID, 'high');
    assert.ok(fresh);
    assert.equal(calls.length, 3);
  } finally {
    cleanupGlobals();
  }
});

test('prefetch warms the URL cache via resolution only; invalidate(videoId) clears all qualities', async () => {
  globalThis.localStorage = makeStorage();
  const calls = installFetchMock((u) => {
    if (u.endsWith('/api/secondary/status')) return jsonResponse({ enabled: true, version: 1 });
    if (u.includes('/api/secondary/resolve')) {
      const quality = new URL(u, 'https://x.test').searchParams.get('quality');
      return jsonResponse(sampleStreamResult({
        stream_url: googlevideoUrl(quality === 'low' ? 249 : 251, nowSec() + 3600)
      }));
    }
    throw new Error('unexpected ' + u);
  });
  const api = loadFresh();
  try {
    const low = await api.prefetch(OTHER_ID, 'low');
    assert.ok(low);
    assert.ok(api.cached(OTHER_ID, 'low'));
    assert.ok(!calls.some((c) => c.url.includes('/api/secondary/stream')), 'prefetch must never use the proxy stream');
    assert.equal(calls.length, 2);

    const lowAgain = await api.prefetch(OTHER_ID, 'low');
    assert.equal(lowAgain.stream_url, low.stream_url);
    assert.equal(calls.length, 2, 'cached prefetch is free');

    const high = await api.prefetch(OTHER_ID, 'high');
    assert.ok(high);
    assert.equal(calls.length, 3);
    assert.equal(api.prefetch(OTHER_ID, 'high') instanceof Promise, true);
    assert.equal((await api.prefetch(OTHER_ID, 'high')).stream_url, high.stream_url);
    assert.equal(calls.length, 3);

    assert.equal(api.invalidate(OTHER_ID, 'low'), true);
    assert.equal(api.cached(OTHER_ID, 'low'), null);
    assert.ok(api.cached(OTHER_ID, 'high'));
    assert.equal((await api.prefetch(OTHER_ID, 'high')).stream_url, high.stream_url);

    assert.equal(api.invalidate(OTHER_ID), true);
    assert.equal(api.cached(OTHER_ID, 'high'), null);
    assert.equal(api.cached(OTHER_ID, 'low'), null);
    assert.equal(api.invalidate(OTHER_ID), false);

    api.resetForTests(false);
    assert.equal(await api.prefetch(OTHER_ID, 'high'), null, 'disabled prefetch is a quiet no-op');
  } finally {
    cleanupGlobals();
  }
});

test('feature disabled (404 status) fails open and is remembered without calling resolve', async () => {
  globalThis.localStorage = makeStorage();
  const calls = installFetchMock((u) => jsonResponse({ error: 'Not found' }, 404));
  const api = loadFresh();
  try {
    assert.equal(await api.resolve(VIDEO_ID, 'high'), null);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/secondary/status');
    assert.equal(api.isEnabledCached(), false);
    assert.equal(await api.resolve(VIDEO_ID, 'high'), null);
    assert.equal(calls.length, 1, 'disabled capability is cached');
    assert.equal(await api.prefetch(VIDEO_ID, 'high'), null);
    assert.equal(calls.length, 1);
    assert.equal(await api.isEnabled(true), false);
    assert.equal(calls.length, 2, 'forced recheck probes status again');
    assert.ok(!calls.some((c) => c.url.includes('/api/secondary/resolve')));
  } finally {
    cleanupGlobals();
  }
});

test('status payload enabled:false disables resolution without touching the resolve endpoint', async () => {
  globalThis.localStorage = makeStorage();
  const calls = installFetchMock((u) => {
    if (u.endsWith('/api/secondary/status')) return jsonResponse({ enabled: false, version: 1 });
    throw new Error('unexpected ' + u);
  });
  const api = loadFresh();
  try {
    assert.equal(await api.resolve(VIDEO_ID, 'high'), null);
    assert.equal(await api.prefetch(VIDEO_ID, 'high'), null);
    assert.equal(await api.resolve(OTHER_ID, 'low'), null);
    assert.equal(api.isEnabledCached(), false);
    assert.equal(calls.length, 1);
  } finally {
    cleanupGlobals();
  }
});

test('status probe and resolve failures never throw and fail open', async () => {
  globalThis.localStorage = makeStorage();
  let mode = 'throw';
  const calls = installFetchMock((u) => {
    if (mode === 'throw') throw new Error('offline');
    if (u.endsWith('/api/secondary/status')) return jsonResponse({ enabled: true, version: 1 });
    if (u.includes('/api/secondary/resolve')) return jsonResponse({ nope: true });
    throw new Error('unexpected ' + u);
  });
  const api = loadFresh();
  try {
    assert.equal(await api.resolve(VIDEO_ID), null);
    assert.equal(calls.length, 1);
    assert.equal(api.isEnabledCached(), false);
    assert.equal(await api.resolve(VIDEO_ID), null);
    assert.equal(calls.length, 1, 'transient failure stays cached briefly');

    mode = 'ok';
    assert.equal(await api.isEnabled(true), true);
    assert.equal(calls.length, 2);
    assert.equal(await api.resolve(VIDEO_ID, 'high'), null, 'malformed resolve payload yields null');
    assert.equal(calls.length, 3);
    assert.equal(api.cached(VIDEO_ID, 'high'), null);
  } finally {
    cleanupGlobals();
  }
});

test('backend resolve 502 returns null without throwing and keeps the feature enabled', async () => {
  globalThis.localStorage = makeStorage();
  const calls = installFetchMock((u) => {
    if (u.endsWith('/api/secondary/status')) return jsonResponse({ enabled: true, version: 1 });
    if (u.includes('/api/secondary/resolve')) {
      return jsonResponse({ error: 'Audio stream extraction failed.' }, 502);
    }
    throw new Error('unexpected ' + u);
  });
  const api = loadFresh();
  try {
    assert.equal(await api.resolve(VIDEO_ID, 'high'), null);
    assert.equal(calls.length, 2);
    assert.equal(api.isEnabledCached(), true);
    assert.equal(api.cached(VIDEO_ID, 'high'), null);
  } finally {
    cleanupGlobals();
  }
});

test('concurrent resolve calls share one backend request and one status probe', async () => {
  globalThis.localStorage = makeStorage();
  const stream = sampleStreamResult();
  let release;
  const gate = new Promise((r) => { release = r; });
  let resolveCalls = 0;
  const calls = installFetchMock(async (u) => {
    if (u.endsWith('/api/secondary/status')) return jsonResponse({ enabled: true, version: 1 });
    if (u.includes('/api/secondary/resolve')) {
      resolveCalls += 1;
      await gate;
      return jsonResponse(stream);
    }
    throw new Error('unexpected ' + u);
  });
  const api = loadFresh();
  try {
    const p1 = api.resolve(VIDEO_ID, 'high');
    const p2 = api.resolve(VIDEO_ID, 'high');
    const p3 = api.prefetch(VIDEO_ID, 'high');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.filter((c) => c.url.endsWith('/api/secondary/status')).length, 1);
    assert.equal(resolveCalls, 1);
    release();
    const [a, b, c] = await Promise.all([p1, p2, p3]);
    assert.ok(a && b && c);
    assert.equal(a.stream_url, stream.stream_url);
    assert.equal(b.stream_url, stream.stream_url);
    assert.equal(c.stream_url, stream.stream_url);
    assert.equal(resolveCalls, 1);
  } finally {
    release();
    cleanupGlobals();
  }
});

test('invalidate() cancels an in-flight backend resolve so stale results are not cached', async () => {
  globalThis.localStorage = makeStorage();
  let releaseFirst;
  const gate = new Promise((r) => { releaseFirst = r; });
  let resolveCalls = 0;
  const fresh = sampleStreamResult({ stream_url: googlevideoUrl(251, nowSec() + 3600) + '&fresh=1' });
  const stale = sampleStreamResult({ stream_url: googlevideoUrl(251, nowSec() + 3600) + '&stale=1' });
  installFetchMock(async (u) => {
    if (u.endsWith('/api/secondary/status')) return jsonResponse({ enabled: true, version: 1 });
    if (u.includes('/api/secondary/resolve')) {
      resolveCalls += 1;
      if (resolveCalls === 1) {
        await gate;
        return jsonResponse(stale);
      }
      return jsonResponse(fresh);
    }
    throw new Error('unexpected ' + u);
  });
  const api = loadFresh();
  try {
    const first = api.resolve(VIDEO_ID, 'high');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(resolveCalls, 1);
    assert.equal(api.invalidate(VIDEO_ID, 'high'), true);

    const second = await api.resolve(VIDEO_ID, 'high');
    assert.ok(second.stream_url.includes('fresh=1'));
    releaseFirst();
    assert.equal(await first, null, 'superseded resolve fails open instead of returning a stale URL');
    const stored = api.cached(VIDEO_ID, 'high');
    assert.ok(stored);
    assert.ok(stored.stream_url.includes('fresh=1'));
    assert.equal(resolveCalls, 2);
  } finally {
    releaseFirst();
    cleanupGlobals();
  }
});

test('buildProxyUrl targets the secondary stream endpoint and honors a custom API base', () => {
  const api = loadFresh();
  assert.equal(api.buildProxyUrl(VIDEO_ID, 'high'), `/api/secondary/stream?id=${VIDEO_ID}&quality=high`);
  assert.equal(api.buildProxyUrl(VIDEO_ID, 'LOW', 2), `/api/secondary/stream?id=${VIDEO_ID}&quality=low&attempt=2`);
  assert.equal(api.buildProxyUrl(VIDEO_ID, 'auto', 0), `/api/secondary/stream?id=${VIDEO_ID}&quality=auto`);
  assert.equal(api.buildProxyUrl(VIDEO_ID, 'bogus', '3'), `/api/secondary/stream?id=${VIDEO_ID}&quality=high&attempt=3`);
  assert.equal(api.buildProxyUrl('bad id', 'high'), '');
  assert.equal(api.buildProxyUrl(null, 'high'), '');

  globalThis.songBuddyApi = { url: (p) => 'https://songbuddy.example' + p };
  assert.equal(
    api.buildProxyUrl(VIDEO_ID, 'high'),
    `https://songbuddy.example/api/secondary/stream?id=${VIDEO_ID}&quality=high`
  );
});

// ---------------------------------------------------------------------------
// Runtime: native on-device multi-client resolution
// ---------------------------------------------------------------------------

test('native resolves via WEB_REMIX first without fetching watch page or backend', async () => {
  const { calls } = installNativeMock();
  const fetchCalls = installFetchMock(() => {
    throw new Error('backend should not be called');
  });
  const api = loadFresh();
  api.resetForTests(true);
  try {
    const result = await api.resolve(VIDEO_ID);
    assert.ok(result);
    assert.equal(result.client, 'WEB_REMIX');
    assert.equal(result.transport, 'native');
    assert.equal(result.itag, 251, '251 preferred over the 140 listed first');
    assert.ok(result.stream_url.includes('itag=251'));
    assert.equal(result.range_capable, false);
    assert.equal(calls.player, 1);
    assert.equal(calls.watch, 0);
    assert.equal(fetchCalls.length, 0, 'a native success never calls the backend');
    assert.equal(calls.requests[0].method, 'POST');
    assert.equal(calls.requests[0].url, api.constants.PLAYER_URL);
    assert.equal(calls.requests[0].headers['X-YouTube-Client-Name'], '67');
    assert.equal(calls.requests[0].headers['X-Goog-Visitor-Id'], undefined);
    assert.equal(calls.requests[0].responseType, 'text');
    assert.equal(JSON.parse(calls.requests[0].data).videoId, VIDEO_ID);
    assert.ok(api.cached(VIDEO_ID, 'high'));

    const again = await api.resolve(VIDEO_ID, 'high');
    assert.equal(again.stream_url, result.stream_url);
    assert.equal(calls.requests.length, 1, 'cached URL is served without more native requests');
  } finally {
    cleanupGlobals();
  }
});

test('native multi-client ladder walks profiles in order, rotates the VISIONOS visitor once, and caches the URL', async () => {
  const { calls, playerBodies, playerHeaders } = installNativeMock({
    player(options, n, body) {
      const client = body.context.client.clientName;
      if (client === 'WEB_REMIX') {
        return { status: 200, headers: {}, data: JSON.stringify(samplePlayerData({ status: 'UNPLAYABLE' })) };
      }
      if (client === 'ANDROID_VR') {
        return { status: 200, headers: {}, data: JSON.stringify(samplePlayerData({ status: 'LOGIN_REQUIRED' })) };
      }
      if (client === 'TVHTML5_SIMPLY_EMBEDDED_PLAYER') throw new Error('connection reset');
      if (client === 'TVHTML5') return { status: 403, headers: {}, data: 'forbidden' };
      if (client === 'WEB_CREATOR') {
        return { status: 200, headers: {}, data: JSON.stringify(samplePlayerData({ status: 'LOGIN_REQUIRED' })) };
      }
      if (client === 'VISIONOS') {
        if (body.context.client.visitorData === 'VISITOR_1') {
          return { status: 200, headers: {}, data: JSON.stringify(samplePlayerData({ status: 'LOGIN_REQUIRED' })) };
        }
        return { status: 200, headers: {}, data: JSON.stringify(samplePlayerData({ expire: nowSec() + 3600 })) };
      }
      throw new Error('unexpected client ' + client);
    }
  });
  const api = loadFresh();
  api.resetForTests(true);
  try {
    const result = await api.resolve(VIDEO_ID, 'high');
    assert.ok(result);
    assert.equal(result.client, 'VISIONOS');
    assert.equal(result.transport, 'native');
    assert.equal(result.itag, 251);
    assert.equal(result.ext, 'webm');
    assert.equal(result.source, 'secondary_innertube_visionos');
    assert.equal(result.range_capable, true);
    assert.equal(calls.watch, 2);
    assert.deepEqual(calls.playersByClient, {
      WEB_REMIX: 1,
      ANDROID_VR: 1,
      TVHTML5_SIMPLY_EMBEDDED_PLAYER: 1,
      TVHTML5: 1,
      WEB_CREATOR: 1,
      VISIONOS: 2
    });
    assert.equal(calls.playersByClient.IOS, undefined);
    assert.deepEqual(api.getLastAttempts(), [
      'WEB_REMIX:UNPLAYABLE',
      'ANDROID_VR:LOGIN_REQUIRED',
      'TVHTML5_SIMPLY_EMBEDDED_PLAYER:no_data',
      'TVHTML5:no_data',
      'WEB_CREATOR:LOGIN_REQUIRED',
      'VISIONOS:LOGIN_REQUIRED',
      'VISIONOS:ok'
    ]);
    assert.equal(result.clients_tried.length, 7);

    const visionIndices = playerBodies
      .map((b, i) => (b.context.client.clientName === 'VISIONOS' ? i : -1))
      .filter((i) => i >= 0);
    assert.equal(visionIndices.length, 2);
    assert.equal(playerBodies[visionIndices[0]].context.client.visitorData, 'VISITOR_1');
    assert.equal(playerHeaders[visionIndices[0]]['X-Goog-Visitor-Id'], 'VISITOR_1');
    assert.ok(playerHeaders[visionIndices[0]].Cookie.includes('VISITOR_INFO1_LIVE=vc1'));
    assert.equal(playerBodies[visionIndices[1]].context.client.visitorData, 'VISITOR_2');
    assert.ok(playerHeaders[visionIndices[1]].Cookie.includes('VISITOR_INFO1_LIVE=vc2'));

    const stored = JSON.parse(globalThis.localStorage.getItem(`sb_secondary_v1:${VIDEO_ID}:high`));
    assert.equal(stored.client, 'VISIONOS');
    assert.equal(stored.itag, 251);
    const before = calls.requests.length;
    const cached = await api.resolve(VIDEO_ID, 'high');
    assert.equal(cached.stream_url, result.stream_url);
    assert.equal(calls.requests.length, before);
  } finally {
    cleanupGlobals();
  }
});

test('native skips visitor-backed profiles without a watch visitor, then falls back to backend resolve', async () => {
  const { calls } = installNativeMock({
    watch: () => ({ status: 200, headers: {}, data: '<html>no visitor here</html>' }),
    player: () => ({ status: 200, headers: {}, data: JSON.stringify(samplePlayerData({ status: 'LOGIN_REQUIRED' })) })
  });
  const backend = sampleStreamResult();
  const fetchCalls = installFetchMock((u) => {
    if (u.includes('/api/secondary/resolve')) return jsonResponse(backend);
    throw new Error('unexpected fetch ' + u);
  });
  const api = loadFresh();
  api.resetForTests(true);
  try {
    const result = await api.resolve(VIDEO_ID, 'high');
    assert.ok(result);
    assert.equal(result.transport, 'backend');
    assert.equal(result.stream_url, backend.stream_url);
    assert.equal(calls.watch, 1, 'watch page fetched once for VISIONOS');
    assert.equal(calls.playersByClient.VISIONOS, undefined, 'no VISIONOS player call without a visitor');
    assert.equal(calls.playersByClient.IOS, 1, 'profiles after VISIONOS still run');
    assert.ok(api.getLastAttempts().includes('VISIONOS:no_visitor'));
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, `/api/secondary/resolve?id=${VIDEO_ID}&quality=high`);
    assert.ok(api.cached(VIDEO_ID, 'high'));
  } finally {
    cleanupGlobals();
  }
});

test('native fallback fails open when backend resolve returns 502', async () => {
  const { calls } = installNativeMock({
    player: () => ({ status: 200, headers: {}, data: JSON.stringify(samplePlayerData({ status: 'LOGIN_REQUIRED' })) })
  });
  const fetchCalls = installFetchMock((u) => {
    if (u.includes('/api/secondary/resolve')) {
      return jsonResponse({ error: 'Audio stream extraction failed.' }, 502);
    }
    throw new Error('unexpected fetch ' + u);
  });
  const api = loadFresh();
  api.resetForTests(true);
  try {
    const result = await api.resolve(VIDEO_ID, 'high');
    assert.equal(result, null);
    assert.equal(calls.playersByClient.ANDROID_VR, 1);
    assert.equal(calls.playersByClient.VISIONOS, 2, 'visitor rotation retried once');
    assert.equal(calls.watch, 2);
    assert.equal(calls.playersByClient.IOS, 1);
    assert.equal(fetchCalls.length, 1);
    assert.equal(api.cached(VIDEO_ID, 'high'), null);
    assert.equal(api.isEnabledCached(), true, 'a per-track 502 does not disable the feature');
  } finally {
    cleanupGlobals();
  }
});

test('disabled feature never calls CapacitorHttp and invalid inputs fail open', async () => {
  const { calls } = installNativeMock();
  const fetchCalls = installFetchMock(() => jsonResponse({ error: 'Not found' }, 404));
  const api = loadFresh();
  try {
    assert.equal(await api.resolve('bad id', 'high'), null);
    assert.equal(calls.requests.length, 0);
    assert.equal(fetchCalls.length, 0, 'invalid ids do not probe the status endpoint');

    assert.equal(await api.resolve(VIDEO_ID, 'high'), null);
    assert.equal(calls.requests.length, 0);
    assert.equal(calls.watch, 0);
    assert.equal(calls.player, 0);
    assert.equal(fetchCalls.length, 1);
    assert.equal(await api.resolve(VIDEO_ID, 'high'), null);
    assert.equal(calls.requests.length, 0);
    assert.equal(fetchCalls.length, 1);

    api.resetForTests(false);
    assert.equal(await api.resolve(VIDEO_ID, 'high'), null);
    assert.equal(calls.requests.length, 0);
    assert.equal(api.buildProxyUrl('bad', 'high'), '');
    assert.equal(await api.resolveViaBackend('bad', 'high'), null);
  } finally {
    cleanupGlobals();
  }
});

test('native platform without CapacitorHttp falls back to the backend resolver', async () => {
  globalThis.Capacitor = { isNativePlatform: () => true, Plugins: {} };
  globalThis.localStorage = makeStorage();
  const backend = sampleStreamResult();
  const calls = installFetchMock((u) => {
    if (u.endsWith('/api/secondary/status')) return jsonResponse({ enabled: true, version: 1 });
    if (u.includes('/api/secondary/resolve')) return jsonResponse(backend);
    throw new Error('unexpected ' + u);
  });
  const api = loadFresh();
  try {
    const result = await api.resolve(VIDEO_ID, 'high');
    assert.ok(result);
    assert.equal(result.transport, 'backend');
    assert.equal(result.stream_url, backend.stream_url);
    assert.equal(calls.length, 2);
  } finally {
    cleanupGlobals();
  }
});

test('native requests still honor the backend capability gate', async () => {
  const { calls } = installNativeMock();
  const fetchCalls = installFetchMock((u) => {
    if (u.endsWith('/api/secondary/status')) return jsonResponse({ enabled: false, version: 1 });
    throw new Error('unexpected ' + u);
  });
  const api = loadFresh();
  try {
    assert.equal(await api.resolve(VIDEO_ID, 'high'), null);
    assert.equal(calls.requests.length, 0, 'disabled status blocks native resolution too');
    assert.equal(fetchCalls.length, 1);
  } finally {
    cleanupGlobals();
  }
});

test('concurrent native resolves share one in-flight resolve', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { calls } = installNativeMock({
    async player() {
      await gate;
      return { status: 200, headers: {}, data: JSON.stringify(samplePlayerData()) };
    }
  });
  const fetchCalls = installFetchMock(() => {
    throw new Error('backend should not be called');
  });
  const api = loadFresh();
  api.resetForTests(true);
  try {
    const p1 = api.resolve(VIDEO_ID, 'high');
    const p2 = api.resolve(VIDEO_ID, 'high');
    const p3 = api.prefetch(VIDEO_ID, 'high');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.player, 1);
    release();
    const [a, b, c] = await Promise.all([p1, p2, p3]);
    assert.ok(a && b && c);
    assert.equal(a.stream_url, b.stream_url);
    assert.equal(c.stream_url, a.stream_url);
    assert.equal(calls.player, 1);
    assert.equal(fetchCalls.length, 0);
  } finally {
    release();
    cleanupGlobals();
  }
});

test('resetForTests clears caches, visitor state, decoders, and releases the forced flag', async () => {
  const { calls } = installNativeMock();
  const api = loadFresh();
  api.resetForTests(true);
  try {
    assert.ok(await api.resolve(VIDEO_ID, 'high'));
    assert.equal(calls.player, 1);
    assert.ok(api.cached(VIDEO_ID, 'high'));
    api.resetForTests();
    assert.equal(api.cached(VIDEO_ID, 'high'), null);
    assert.equal(api.isEnabledCached(), null);
    assert.deepEqual(api.getLastAttempts(), []);
    assert.equal(globalThis.localStorage.getItem(`sb_secondary_v1:${VIDEO_ID}:high`), null);
    assert.deepEqual(api.setDecoders({ signature: () => 'x' }), { signature: true, nsig: false });
    api.resetForTests();
    assert.deepEqual(api.setDecoders(null), { signature: false, nsig: false });
  } finally {
    cleanupGlobals();
  }
});

test('browser script exposes window.SBSecondaryPlayback without CommonJS', async () => {
  const vm = await import('node:vm');
  const fs = await import('node:fs');
  const source = fs.readFileSync(MODULE_PATH, 'utf8');
  const sandbox = { window: {} };
  vm.runInNewContext(source, sandbox, { filename: 'secondary-playback.js' });
  const api = sandbox.window.SBSecondaryPlayback;
  assert.ok(api, 'window.SBSecondaryPlayback must be populated');
  assert.equal(api.version, 1);
  for (const name of [
    'isNative', 'isEnabled', 'isEnabledCached', 'resolve', 'resolveViaBackend',
    'prefetch', 'invalidate', 'cached', 'buildProxyUrl', 'shouldTriggerFallback',
    'isAllowedVideoId', 'setDecoders', 'getLastAttempts', 'resetForTests'
  ]) {
    assert.equal(typeof api[name], 'function', name);
  }
});
