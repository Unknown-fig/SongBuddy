// Unit tests for public/direct-stream.js — no network access.
// Run with: node --test tests/direct-stream.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const MODULE_PATH = require.resolve('../public/direct-stream.js');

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
    clear() { map.clear(); },
    _dump() { return Object.fromEntries(map); }
  };
}

function googlevideoUrl(itag, expire, id = '4NRXx6U8ABQ') {
  return `https://rr1---sn-test.googlevideo.com/videoplayback?id=${id}&itag=${itag}&expire=${expire}&mime=audio%2Fwebm&source=youtube`;
}

const VIDEO_ID = '4NRXx6U8ABQ';
const nowSec = () => Math.floor(Date.now() / 1000);

function samplePlayerData({ expire = nowSec() + 3600, status = 'OK', withAudio = true } = {}) {
  const adaptiveFormats = withAudio ? [
    {
      itag: 140,
      mimeType: 'audio/mp4; codecs="mp4a.40.2"',
      bitrate: 129000,
      contentLength: '3000000',
      url: googlevideoUrl(140, expire)
    },
    {
      itag: 251,
      mimeType: 'audio/webm; codecs="opus"',
      bitrate: 141000,
      contentLength: '3347570',
      url: googlevideoUrl(251, expire)
    }
  ] : [];
  return {
    playabilityStatus: { status },
    streamingData: withAudio ? { adaptiveFormats, formats: [] } : {},
    videoDetails: { title: 'Test Song', author: 'Test Artist', lengthSeconds: '201' }
  };
}

function installNativeMock(handlers = {}) {
  const calls = { watch: 0, player: 0, requests: [] };
  const playerBodies = [];
  const playerHeaders = [];
  const http = {
    async request(options) {
      calls.requests.push(options);
      if (options.url.startsWith('https://www.youtube.com/watch')) {
        calls.watch += 1;
        if (handlers.watch) return handlers.watch(options, calls.watch);
        return {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Set-Cookie': 'VISITOR_INFO1_LIVE=visitor-cookie; Path=/; Domain=.youtube.com; Secure; SameSite=None, '
              + 'YSC=ysc-cookie; Path=/; Expires=Wed, 01-Jan-2027 00:00:00 GMT'
          },
          data: '<html><script>var x = {"VISITOR_DATA":"VISITOR_ABC","visitorData":"VISITOR_ABC"};</script></html>'
        };
      }
      if (options.url.startsWith('https://www.youtube.com/youtubei/v1/player')) {
        calls.player += 1;
        playerBodies.push(JSON.parse(options.data));
        playerHeaders.push(options.headers);
        if (handlers.player) return handlers.player(options, calls.player, playerBodies.length);
        return { status: 200, headers: { 'Content-Type': 'application/json' }, data: JSON.stringify(samplePlayerData()) };
      }
      throw new Error(`unexpected url ${options.url}`);
    }
  };
  globalThis.Capacitor = {
    isNativePlatform: () => (handlers.isNative ? handlers.isNative() : true),
    Plugins: { CapacitorHttp: http }
  };
  globalThis.localStorage = handlers.storage || makeStorage();
  return { calls, playerBodies, playerHeaders, http };
}

function cleanupGlobals() {
  delete globalThis.Capacitor;
  delete globalThis.localStorage;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test('extractVisitorData reads VISITOR_DATA and visitorData, rejects junk', () => {
  const api = loadFresh();
  assert.equal(api.extractVisitorData('foo "VISITOR_DATA":"Cg0KC2FiYw" bar'), 'Cg0KC2FiYw');
  assert.equal(api.extractVisitorData('{"visitorData":"Cg0KC2RlZg=="}'), 'Cg0KC2RlZg==');
  assert.equal(api.extractVisitorData('<html>nothing</html>'), null);
  assert.equal(api.extractVisitorData(''), null);
  assert.equal(api.extractVisitorData(null), null);
  assert.equal(api.extractVisitorData({}), null);
});

test('parseSetCookieHeader handles arrays, folded headers, Expires commas and attributes', () => {
  const api = loadFresh();
  assert.equal(
    api.parseSetCookieHeader(['A=1; Path=/; Secure', 'B=2; Domain=.youtube.com; HttpOnly']),
    'A=1; B=2'
  );
  const folded = 'VISITOR_INFO1_LIVE=abc; Domain=.youtube.com; Path=/; Expires=Wed, 01-Jan-2027 00:00:00 GMT; Secure, '
    + 'YSC=xyz; Path=/; SameSite=None';
  assert.equal(api.parseSetCookieHeader(folded), 'VISITOR_INFO1_LIVE=abc; YSC=xyz');
  assert.equal(api.parseSetCookieHeader('PREF=f6=400; Path=/'), 'PREF=f6=400');
  assert.equal(api.parseSetCookieHeader('A=1; A=2; Path=/'), 'A=1');
  assert.equal(api.parseSetCookieHeader(''), '');
  assert.equal(api.parseSetCookieHeader(null), '');
  assert.equal(api.parseSetCookieHeader('Path=/; Secure'), '');
});

test('extractCookiesFromHeaders is case-insensitive and ignores other headers', () => {
  const api = loadFresh();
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

test('parseExpireEpoch extracts the googlevideo expire parameter only', () => {
  const api = loadFresh();
  assert.equal(api.parseExpireEpoch('https://rr1---sn-x.googlevideo.com/videoplayback?expire=1893456000&itag=251'), 1893456000);
  assert.equal(api.parseExpireEpoch('https://x.example/a?foo=1&expire=42'), 42);
  assert.equal(api.parseExpireEpoch('https://x.example/a?expires=42'), null);
  assert.equal(api.parseExpireEpoch('https://x.example/a?expire=abc'), null);
  assert.equal(api.parseExpireEpoch('https://x.example/a?expire=-5'), null);
  assert.equal(api.parseExpireEpoch('not a url'), null);
  assert.equal(api.parseExpireEpoch(null), null);
});

test('normalizeQuality / isAllowedVideoId / urlCacheKey', () => {
  const api = loadFresh();
  assert.equal(api.normalizeQuality('LOW'), 'low');
  assert.equal(api.normalizeQuality('High'), 'high');
  assert.equal(api.normalizeQuality('auto'), 'auto');
  assert.equal(api.normalizeQuality('medium'), 'auto');
  assert.equal(api.normalizeQuality('bogus'), 'high');
  assert.equal(api.normalizeQuality(undefined), 'high');
  assert.equal(api.normalizeQuality(null), 'high');

  assert.equal(api.isAllowedVideoId('4NRXx6U8ABQ'), true);
  assert.equal(api.isAllowedVideoId('abc_DEF-123'), true);
  assert.equal(api.isAllowedVideoId('short'), false);
  assert.equal(api.isAllowedVideoId('4NRXx6U8ABQX'), false);
  assert.equal(api.isAllowedVideoId('../etc/passwd'), false);
  assert.equal(api.isAllowedVideoId(null), false);

  assert.equal(api.urlCacheKey('4NRXx6U8ABQ', 'high'), 'sb_direct_v1:4NRXx6U8ABQ:high');
  assert.equal(api.urlCacheKey('4NRXx6U8ABQ', 'LOW'), 'sb_direct_v1:4NRXx6U8ABQ:low');
  assert.equal(api.urlCacheKey('4NRXx6U8ABQ', undefined), 'sb_direct_v1:4NRXx6U8ABQ:high');
});

test('selectAudioFormat mirrors server.py quality selection', () => {
  const api = loadFresh();
  const formats = [
    { itag: 249, mimeType: 'audio/webm; codecs="opus"', bitrate: 50000, url: 'u249' },
    { itag: 250, mimeType: 'audio/webm; codecs="opus"', bitrate: 68000, url: 'u250' },
    { itag: 251, mimeType: 'audio/webm; codecs="opus"', bitrate: 141000, url: 'u251' },
    { itag: 139, mimeType: 'audio/mp4; codecs="mp4a.40.5"', bitrate: 48000, url: 'u139' },
    { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 129000, url: 'u140' },
    { itag: 141, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 256000, url: 'u141' }
  ];
  assert.equal(api.selectAudioFormat(formats, 'high').itag, 251);
  assert.equal(api.selectAudioFormat(formats, 'low').itag, 250);
  assert.equal(api.selectAudioFormat(formats, 'auto').itag, 141);

  // Filters: non-audio, OTF, missing url, non-objects.
  const filtered = api.selectAudioFormat([
    null,
    'junk',
    { mimeType: 'video/mp4', bitrate: 900000, url: 'video' },
    { mimeType: 'audio/webm', bitrate: 999000, url: 'otf', type: 'FORMAT_STREAM_TYPE_OTF' },
    { mimeType: 'audio/webm', bitrate: 999000 },
    { mimeType: 'audio/webm', bitrate: 999000, url: '' },
    { itag: 250, mimeType: 'audio/webm; codecs="opus"', bitrate: '70000', url: 'the-one' }
  ], 'high');
  assert.equal(filtered.url, 'the-one');
  assert.equal(api.selectAudioFormat([], 'high'), null);
  assert.equal(api.selectAudioFormat(null, 'high'), null);

  // high prefers webm/opus even when AAC has the higher bitrate; auto takes highest.
  const aacOnlyHigher = [
    { itag: 140, mimeType: 'audio/mp4', bitrate: 129000, url: 'aac' },
    { itag: 251, mimeType: 'audio/webm', bitrate: 130000, url: 'opus' }
  ];
  assert.equal(api.selectAudioFormat(aacOnlyHigher, 'high').url, 'opus');
  assert.equal(api.selectAudioFormat(aacOnlyHigher, 'auto').url, 'opus');
  const aacMuchHigher = [
    { itag: 140, mimeType: 'audio/mp4', bitrate: 129000, url: 'aac' },
    { itag: 250, mimeType: 'audio/webm', bitrate: 68000, url: 'opus' }
  ];
  assert.equal(api.selectAudioFormat(aacMuchHigher, 'high').url, 'opus');
  assert.equal(api.selectAudioFormat(aacMuchHigher, 'auto').url, 'aac');
});

test('extractResultFromPlayerData maps fields and rejects non-OK payloads', () => {
  const api = loadFresh();
  const expire = nowSec() + 3600;
  const result = api.extractResultFromPlayerData(samplePlayerData({ expire }), 'high');
  assert.deepEqual(result, {
    stream_url: googlevideoUrl(251, expire),
    title: 'Test Song',
    artist: 'Test Artist',
    duration: 201,
    ext: 'webm',
    acodec: 'opus',
    abr: 141,
    itag: 251,
    content_length: 3347570,
    expires_at: expire,
    source: 'innertube_visionos'
  });

  const low = api.extractResultFromPlayerData(samplePlayerData({ expire }), 'low');
  assert.equal(low.itag, 251);
  const auto = api.extractResultFromPlayerData(samplePlayerData({ expire }), 'auto');
  assert.equal(auto.itag, 251);

  // AAC/MP4 format maps to m4a/aac.
  const m4aOnly = {
    playabilityStatus: { status: 'OK' },
    streamingData: {
      adaptiveFormats: [{
        itag: 140,
        mimeType: 'audio/mp4; codecs="mp4a.40.2"',
        bitrate: 129000,
        url: `https://rr1.googlevideo.com/videoplayback?itag=140&expire=${expire}`
      }]
    },
    videoDetails: { title: 'T', author: 'A' }
  };
  const m4a = api.extractResultFromPlayerData(m4aOnly, 'high');
  assert.equal(m4a.ext, 'm4a');
  assert.equal(m4a.acodec, 'aac');
  assert.equal(m4a.abr, 129);
  assert.equal(m4a.content_length, null);
  assert.equal(m4a.duration, null);

  assert.equal(api.extractResultFromPlayerData(samplePlayerData({ status: 'LOGIN_REQUIRED' }), 'high'), null);
  assert.equal(api.extractResultFromPlayerData(samplePlayerData({ status: 'UNPLAYABLE' }), 'high'), null);
  assert.equal(api.extractResultFromPlayerData(samplePlayerData({ withAudio: false }), 'high'), null);
  assert.equal(api.extractResultFromPlayerData(null, 'high'), null);

  // A payload without expires_at is still returned, just never cached as fresh.
  const noExpire = api.extractResultFromPlayerData({
    playabilityStatus: { status: 'OK' },
    streamingData: { adaptiveFormats: [{ itag: 251, mimeType: 'audio/webm', bitrate: 140000, url: 'https://rr1.googlevideo.com/videoplayback?itag=251' }] }
  }, 'high');
  assert.equal(noExpire.expires_at, null);
  assert.equal(api.isUrlEntryFresh(noExpire, Date.now()), false);
});

test('shouldRotateVisitorAfter rotates on LOGIN_REQUIRED, ERROR, no formats/transport failure', () => {
  const api = loadFresh();
  assert.equal(api.shouldRotateVisitorAfter(null, 'high'), true);
  assert.equal(api.shouldRotateVisitorAfter(samplePlayerData({ status: 'LOGIN_REQUIRED' }), 'high'), true);
  assert.equal(api.shouldRotateVisitorAfter(samplePlayerData({ status: 'ERROR' }), 'high'), true);
  assert.equal(api.shouldRotateVisitorAfter(samplePlayerData({ withAudio: false }), 'high'), true);
  assert.equal(api.shouldRotateVisitorAfter(samplePlayerData({ status: 'OK' }), 'high'), false);
  assert.equal(api.shouldRotateVisitorAfter(samplePlayerData({ status: 'UNPLAYABLE' }), 'high'), false);
  assert.equal(api.shouldRotateVisitorAfter(samplePlayerData({ status: 'AGE_CHECK_REQUIRED' }), 'high'), false);
});

test('buildPlayerPayload / buildPlayerHeaders match the VISIONOS InnerTube contract', () => {
  const api = loadFresh();
  const payload = api.buildPlayerPayload(VIDEO_ID, 'VISITOR_ABC');
  assert.deepEqual(payload, {
    context: {
      client: {
        clientName: 'VISIONOS',
        clientVersion: '1.02',
        userAgent: api.constants.VISIONOS_UA,
        hl: 'en',
        gl: 'US',
        deviceMake: 'Apple',
        deviceModel: 'RealityDevice17,1',
        osName: 'visionOS',
        osVersion: '26.5.23O471',
        visitorData: 'VISITOR_ABC'
      }
    },
    videoId: VIDEO_ID,
    contentCheckOk: true,
    racyCheckOk: true
  });
  assert.equal('visitorData' in api.buildPlayerPayload(VIDEO_ID, null).context.client, false);
  assert.match(api.constants.VISIONOS_UA, /Version\/26\.0 Safari/);
  assert.match(api.constants.DESKTOP_UA, /Chrome\/131/);

  const headers = api.buildPlayerHeaders(VIDEO_ID, { visitor: 'VISITOR_ABC', cookie: 'A=1; B=2' });
  assert.equal(headers['Content-Type'], 'application/json');
  assert.equal(headers['User-Agent'], api.constants.VISIONOS_UA);
  assert.equal(headers['X-YouTube-Client-Name'], '101');
  assert.equal(headers['X-YouTube-Client-Version'], '1.02');
  assert.equal(headers['Accept-Language'], 'en-US,en;q=0.9');
  assert.equal(headers['Origin'], 'https://www.youtube.com');
  assert.equal(headers['Referer'], `https://www.youtube.com/watch?v=${VIDEO_ID}`);
  assert.equal(headers['X-Goog-Visitor-Id'], 'VISITOR_ABC');
  assert.equal(headers['Cookie'], 'A=1; B=2');

  const bare = api.buildPlayerHeaders(VIDEO_ID, null);
  assert.equal('X-Goog-Visitor-Id' in bare, false);
  assert.equal('Cookie' in bare, false);
});

test('isUrlEntryFresh enforces the 60s safety margin and numeric expiry', () => {
  const api = loadFresh();
  const now = 1_800_000_000_000; // ms
  const base = { stream_url: 'https://rr1.googlevideo.com/videoplayback?expire=1', expires_at: now / 1000 + 60 };
  assert.equal(api.isUrlEntryFresh(base, now), true);
  assert.equal(api.isUrlEntryFresh({ ...base, expires_at: now / 1000 + 59 }, now), false);
  assert.equal(api.isUrlEntryFresh({ ...base, expires_at: now / 1000 + 3600 }, now), true);
  assert.equal(api.isUrlEntryFresh({ ...base, expires_at: null }, now), false);
  assert.equal(api.isUrlEntryFresh({ ...base, expires_at: 'nope' }, now), false);
  assert.equal(api.isUrlEntryFresh({ ...base, stream_url: '' }, now), false);
  assert.equal(api.isUrlEntryFresh({ ...base, stream_url: 'javascript:alert(1)' }, now), false);
  assert.equal(api.isUrlEntryFresh(null, now), false);
});

test('isFreshVisitorSession enforces the ~10 minute TTL', () => {
  const api = loadFresh();
  const now = 1_800_000_000_000;
  const s = { visitor: 'V', cookie: 'A=1', ts: now - 5 * 60 * 1000 };
  assert.equal(api.isFreshVisitorSession(s, now), true);
  assert.equal(api.isFreshVisitorSession({ ...s, ts: now - 10 * 60 * 1000 }, now), false);
  assert.equal(api.isFreshVisitorSession({ ...s, visitor: '' }, now), false);
  assert.equal(api.isFreshVisitorSession(null, now), false);
});

// ---------------------------------------------------------------------------
// Runtime flows with a mocked CapacitorHttp bridge
// ---------------------------------------------------------------------------

test('resolve() is a no-op off native platforms', async () => {
  const { calls } = installNativeMock({ isNative: () => false });
  const api = loadFresh();
  try {
    assert.equal(api.isNative(), false);
    assert.equal(await api.resolve(VIDEO_ID, 'high'), null);
    assert.equal(await api.prefetch(VIDEO_ID, 'high'), null);
    assert.equal(calls.watch, 0);
    assert.equal(calls.player, 0);
    assert.equal(api.cached(VIDEO_ID, 'high'), null);
  } finally {
    cleanupGlobals();
  }
});

test('native resolve fetches visitor once, caches URL, and repeats from cache', async () => {
  const { calls, playerBodies, playerHeaders } = installNativeMock();
  const api = loadFresh();
  try {
    assert.equal(api.isNative(), true);
    const first = await api.resolve(VIDEO_ID, 'high');
    assert.ok(first);
    assert.match(first.stream_url, /^https:\/\/rr1---sn-test\.googlevideo\.com\/videoplayback\?/);
    assert.equal(first.itag, 251);
    assert.equal(first.source, 'innertube_visionos');
    assert.equal(calls.watch, 1);
    assert.equal(calls.player, 1);

    // Player request carried the extracted visitor + folded cookies.
    assert.equal(playerHeaders[0]['X-Goog-Visitor-Id'], 'VISITOR_ABC');
    assert.equal(playerHeaders[0]['Cookie'], 'VISITOR_INFO1_LIVE=visitor-cookie; YSC=ysc-cookie');
    assert.equal(playerBodies[0].context.client.clientName, 'VISIONOS');
    assert.equal(playerBodies[0].context.client.visitorData, 'VISITOR_ABC');
    assert.equal(playerBodies[0].videoId, VIDEO_ID);

    // Request timeouts stay within the budget.
    for (const req of calls.requests) {
      assert.ok(req.connectTimeout > 0 && req.connectTimeout <= 4000);
      assert.ok(req.readTimeout > 0 && req.readTimeout <= 6000);
    }

    // The URL is cached in memory + localStorage.
    const hit = api.cached(VIDEO_ID, 'high');
    assert.ok(hit);
    assert.equal(hit.stream_url, first.stream_url);
    assert.ok(globalThis.localStorage.getItem('sb_direct_v1:4NRXx6U8ABQ:high'));

    // A second resolve (and a prefetch) reuse the cached URL without HTTP calls.
    const second = await api.resolve(VIDEO_ID, 'high');
    assert.equal(second.stream_url, first.stream_url);
    await api.prefetch(VIDEO_ID, 'high');
    assert.equal(calls.watch, 1);
    assert.equal(calls.player, 1);

    // Different quality is a different cache key → fresh resolution reuses the cached visitor.
    const low = await api.resolve(VIDEO_ID, 'low');
    assert.ok(low && low.stream_url);
    assert.equal(calls.watch, 1, 'visitor session should be reused for the second quality');
    assert.equal(calls.player, 2);

    // invalidate() removes URL entries and rotates the visitor identity.
    assert.equal(api.invalidate(VIDEO_ID, 'high'), true);
    assert.equal(api.cached(VIDEO_ID, 'high'), null);
    assert.equal(globalThis.localStorage.getItem('sb_direct_v1:4NRXx6U8ABQ:high'), null);
    assert.equal(globalThis.localStorage.getItem('sb_direct_visitor_v1'), null);
    const third = await api.resolve(VIDEO_ID, 'high');
    assert.ok(third);
    assert.equal(calls.watch, 2, 'visitor must be re-fetched after invalidate');
    assert.equal(calls.player, 3);
  } finally {
    cleanupGlobals();
  }
});

test('resolve() rotates visitor once on LOGIN_REQUIRED and retries', async () => {
  let watchN = 0;
  const { calls, playerHeaders } = installNativeMock({
    watch: () => {
      watchN += 1;
      return {
        status: 200,
        headers: { 'Set-Cookie': `VISITOR_INFO1_LIVE=cookie-${watchN}; Path=/, YSC=ysc-${watchN}; Path=/` },
        data: `{"VISITOR_DATA":"VISITOR_${watchN}"}`
      };
    },
    player: (options, n) => {
      if (n === 1) {
        return { status: 200, headers: {}, data: JSON.stringify({ playabilityStatus: { status: 'LOGIN_REQUIRED' } }) };
      }
      return { status: 200, headers: {}, data: JSON.stringify(samplePlayerData()) };
    }
  });
  const api = loadFresh();
  try {
    const result = await api.resolve(VIDEO_ID, 'high');
    assert.ok(result);
    assert.equal(calls.watch, 2);
    assert.equal(calls.player, 2);
    assert.equal(playerHeaders[0]['X-Goog-Visitor-Id'], 'VISITOR_1');
    assert.equal(playerHeaders[0]['Cookie'], 'VISITOR_INFO1_LIVE=cookie-1; YSC=ysc-1');
    assert.equal(playerHeaders[1]['X-Goog-Visitor-Id'], 'VISITOR_2', 'retry must use the rotated visitor');
    assert.equal(playerHeaders[1]['Cookie'], 'VISITOR_INFO1_LIVE=cookie-2; YSC=ysc-2');
  } finally {
    cleanupGlobals();
  }
});

test('resolve() retries once when the OK response has no audio formats', async () => {
  const { calls } = installNativeMock({
    player: (options, n) => ({
      status: 200,
      headers: {},
      data: JSON.stringify(n === 1 ? samplePlayerData({ withAudio: false }) : samplePlayerData())
    })
  });
  const api = loadFresh();
  try {
    const result = await api.resolve(VIDEO_ID, 'high');
    assert.ok(result);
    assert.equal(calls.watch, 2);
    assert.equal(calls.player, 2);
  } finally {
    cleanupGlobals();
  }
});

test('resolve() returns null without retry rotation for UNPLAYABLE', async () => {
  const { calls } = installNativeMock({
    player: () => ({
      status: 200,
      headers: {},
      data: JSON.stringify({ playabilityStatus: { status: 'UNPLAYABLE', reason: 'Video unavailable' } })
    })
  });
  const api = loadFresh();
  try {
    assert.equal(await api.resolve(VIDEO_ID, 'high'), null);
    assert.equal(calls.watch, 1);
    assert.equal(calls.player, 1);
    assert.equal(api.cached(VIDEO_ID, 'high'), null);
  } finally {
    cleanupGlobals();
  }
});

test('resolve() never throws when the native bridge fails or rejects', async () => {
  installNativeMock({
    watch: () => { throw new Error('bridge exploded'); },
    player: () => { throw new Error('bridge exploded'); }
  });
  const api = loadFresh();
  try {
    assert.equal(await api.resolve(VIDEO_ID, 'high'), null);
    assert.equal(await api.prefetch(VIDEO_ID, 'high'), null);
  } finally {
    cleanupGlobals();
  }

  // Bridge returning arbitrary HTTP errors / non-JSON.
  installNativeMock({
    watch: () => ({ status: 503, headers: {}, data: '' }),
    player: () => ({ status: 500, headers: {}, data: 'oops' })
  });
  const api2 = loadFresh();
  try {
    assert.equal(await api2.resolve(VIDEO_ID, 'high'), null);
  } finally {
    cleanupGlobals();
  }
});

test('concurrent resolve/prefetch calls share one in-flight request', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { calls } = installNativeMock({
    player: async () => {
      await gate;
      return { status: 200, headers: {}, data: JSON.stringify(samplePlayerData()) };
    }
  });
  const api = loadFresh();
  try {
    const p1 = api.resolve(VIDEO_ID, 'high');
    const p2 = api.resolve(VIDEO_ID, 'high');
    const p3 = api.prefetch(VIDEO_ID, 'high');
    // Give the first request a tick to reach the mocked player call.
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.watch, 1);
    assert.equal(calls.player, 1);
    release();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.ok(r1 && r2 && r3);
    assert.equal(r1.stream_url, r2.stream_url);
    assert.equal(r2.stream_url, r3.stream_url);
    assert.equal(calls.watch, 1);
    assert.equal(calls.player, 1);
  } finally {
    cleanupGlobals();
  }
});

test('visitor + URL caches persist across instances via localStorage', async () => {
  const storage = makeStorage();
  installNativeMock({ storage });
  const api1 = loadFresh();
  let first;
  try {
    first = await api1.resolve(VIDEO_ID, 'high');
    assert.ok(first);
  } finally {
    cleanupGlobals();
  }

  // Fresh module instance with the same persisted storage: URL is served from cache.
  const mock = installNativeMock({ storage });
  const api2 = loadFresh();
  try {
    const cached = api2.cached(VIDEO_ID, 'high');
    assert.ok(cached);
    assert.equal(cached.stream_url, first.stream_url);
    assert.equal(await api2.resolve(VIDEO_ID, 'high').then((r) => r.stream_url), first.stream_url);
    assert.equal(mock.calls.watch, 0);
    assert.equal(mock.calls.player, 0);
  } finally {
    cleanupGlobals();
  }

  // Different quality misses the URL cache but reuses the persisted visitor (no watch fetch).
  const mock2 = installNativeMock({ storage });
  const api3 = loadFresh();
  try {
    const low = await api3.resolve(VIDEO_ID, 'low');
    assert.ok(low);
    assert.equal(mock2.calls.watch, 0, 'persisted visitor session should be reused');
    assert.equal(mock2.calls.player, 1);
  } finally {
    cleanupGlobals();
  }
});

test('a URL expiring within 60s is returned but never cached', async () => {
  const expireSoon = nowSec() + 30;
  const { calls } = installNativeMock({
    player: () => ({
      status: 200,
      headers: {},
      data: JSON.stringify(samplePlayerData({ expire: expireSoon }))
    })
  });
  const api = loadFresh();
  try {
    const first = await api.resolve(VIDEO_ID, 'high');
    assert.ok(first);
    assert.equal(first.expires_at, expireSoon);
    assert.equal(api.cached(VIDEO_ID, 'high'), null);
    assert.equal(globalThis.localStorage.getItem('sb_direct_v1:4NRXx6U8ABQ:high'), null);
    const second = await api.resolve(VIDEO_ID, 'high');
    assert.ok(second);
    assert.equal(calls.player, 2, 'uncached URL must be resolved again');
  } finally {
    cleanupGlobals();
  }
});

test('URL cache cap trims oldest entries in memory and localStorage', async () => {
  const api = loadFresh();
  const storage = makeStorage();
  globalThis.localStorage = storage;
  try {
    const max = api.constants.URL_CACHE_MAX;
    assert.equal(max, 100);
    // Fill via resolve() with a mock player that returns a distinct URL per video id.
    let watchCalls = 0;
    globalThis.Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        CapacitorHttp: {
          async request(options) {
            if (options.url.startsWith('https://www.youtube.com/watch')) {
              watchCalls += 1;
              return { status: 200, headers: { 'Set-Cookie': 'A=1; Path=/' }, data: '{"VISITOR_DATA":"V"}' };
            }
            const body = JSON.parse(options.data);
            return {
              status: 200,
              headers: {},
              data: JSON.stringify({
                playabilityStatus: { status: 'OK' },
                streamingData: {
                  adaptiveFormats: [{
                    itag: 251,
                    mimeType: 'audio/webm',
                    bitrate: 140000,
                    url: googlevideoUrl(251, nowSec() + 3600, body.videoId)
                  }]
                },
                videoDetails: { title: 'T', author: 'A' }
              })
            };
          }
        }
      }
    };
    const ids = Array.from({ length: max + 5 }, (_, i) => `vid${String(i).padStart(8, '0')}`);
    for (const id of ids) {
      assert.ok(await api.resolve(id, 'high'));
    }
    assert.equal(watchCalls, 1, 'visitor is cached across resolves');
    assert.equal(api.cached(ids[0], 'high'), null, 'oldest entry evicted from memory');
    assert.equal(storage.getItem(`sb_direct_v1:${ids[0]}:high`), null, 'oldest entry evicted from storage');
    assert.ok(api.cached(ids[ids.length - 1], 'high'));
    assert.equal(api.cached(ids[4], 'high'), null, 'fifth-oldest entry evicted too');
    assert.equal(storage.getItem(`sb_direct_v1:${ids[4]}:high`), null);
    assert.ok(api.cached(ids[5], 'high'), 'newest 100 entries survive');
    const index = JSON.parse(storage.getItem(api.constants.URL_CACHE_INDEX_KEY));
    assert.equal(index.length, max);
  } finally {
    cleanupGlobals();
  }
});

test('missing localStorage and missing CapacitorHttp fail open safely', async () => {
  globalThis.Capacitor = { isNativePlatform: () => true, Plugins: {} };
  const api = loadFresh();
  try {
    assert.equal(await api.resolve(VIDEO_ID, 'high'), null);
    assert.equal(api.cached(VIDEO_ID, 'high'), null);
    assert.equal(api.invalidate(VIDEO_ID, 'high'), false);
  } finally {
    cleanupGlobals();
  }

  // Native + no storage at all: resolve still works from memory.
  installNativeMock({ storage: null });
  globalThis.localStorage = undefined;
  const api2 = loadFresh();
  try {
    const r = await api2.resolve(VIDEO_ID, 'high');
    assert.ok(r);
    assert.ok(api2.cached(VIDEO_ID, 'high'));
  } finally {
    cleanupGlobals();
  }
});

test('watch page without cookies still resolves (visitor-only fallback)', async () => {
  const { playerHeaders, calls } = installNativeMock({
    watch: () => ({
      status: 200,
      headers: { 'Content-Type': 'text/html' },
      data: '<script>"visitorData":"VISITOR_ONLY"</script>'
    })
  });
  const api = loadFresh();
  try {
    const r = await api.resolve(VIDEO_ID, 'high');
    assert.ok(r);
    assert.equal(calls.player, 1);
    assert.equal(playerHeaders[0]['X-Goog-Visitor-Id'], 'VISITOR_ONLY');
    assert.equal('Cookie' in playerHeaders[0], false);
  } finally {
    cleanupGlobals();
  }
});

test('resolve() rejects invalid video ids and unknown quality is normalized', async () => {
  const { calls, playerBodies } = installNativeMock();
  const api = loadFresh();
  try {
    assert.equal(await api.resolve('bad', 'high'), null);
    assert.equal(await api.resolve('../../etc/passwd', 'high'), null);
    assert.equal(calls.watch + calls.player, 0);

    const r = await api.resolve(VIDEO_ID, 'ultra');
    assert.ok(r);
    assert.equal(playerBodies.length, 1);
    assert.ok(api.cached(VIDEO_ID, 'high'), 'unknown quality falls back to high');
  } finally {
    cleanupGlobals();
  }
});

test('invalidate() while a resolve is in flight cancels it and keeps the fresh cache entry', async () => {
  let releaseFirstPlayer;
  const gate = new Promise((resolve) => { releaseFirstPlayer = resolve; });
  const staleExpire = nowSec() + 3600;
  const freshExpire = nowSec() + 7200;
  let watchN = 0;
  let playerN = 0;
  const { calls, playerHeaders } = installNativeMock({
    watch: () => {
      watchN += 1;
      return {
        status: 200,
        headers: { 'Set-Cookie': `VISITOR_INFO1_LIVE=cookie-${watchN}; Path=/` },
        data: `{"VISITOR_DATA":"VISITOR_${watchN}"}`
      };
    },
    player: async () => {
      playerN += 1;
      if (playerN === 1) {
        await gate;
        return { status: 200, headers: {}, data: JSON.stringify(samplePlayerData({ expire: staleExpire })) };
      }
      return { status: 200, headers: {}, data: JSON.stringify(samplePlayerData({ expire: freshExpire })) };
    }
  });
  const api = loadFresh();
  try {
    const stale = api.resolve(VIDEO_ID, 'high');
    // Let the first call finish its watch fetch and sit on the gated player request.
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.watch, 1);
    assert.equal(calls.player, 1);

    assert.equal(api.invalidate(VIDEO_ID, 'high'), true, 'invalidate sees the in-flight resolve');
    const fresh = await api.resolve(VIDEO_ID, 'high');
    assert.ok(fresh);
    assert.equal(fresh.expires_at, freshExpire);
    assert.equal(calls.watch, 2, 'fresh resolve must mint a new visitor');
    assert.equal(playerHeaders[1]['X-Goog-Visitor-Id'], 'VISITOR_2');

    // The old resolve completes after the fresh one: it must not resurface or overwrite the cache.
    releaseFirstPlayer();
    const staleResult = await stale;
    assert.equal(staleResult, null, 'cancelled resolve should fail open instead of returning a stale URL');
    assert.equal(calls.watch + calls.player, 4, 'cancelled resolve must not issue more HTTP calls');

    const cachedNow = api.cached(VIDEO_ID, 'high');
    assert.ok(cachedNow);
    assert.equal(cachedNow.expires_at, freshExpire);
    assert.equal(cachedNow.itag, 251);
    const stored = JSON.parse(globalThis.localStorage.getItem(`sb_direct_v1:${VIDEO_ID}:high`));
    assert.equal(stored.expires_at, freshExpire);
    const index = JSON.parse(globalThis.localStorage.getItem(api.constants.URL_CACHE_INDEX_KEY));
    assert.deepEqual(index, [`sb_direct_v1:${VIDEO_ID}:high`]);
  } finally {
    cleanupGlobals();
  }
});

test('invalidate() always clears the visitor cache even when no URL entry matches', async () => {
  const { calls } = installNativeMock();
  const api = loadFresh();
  try {
    assert.ok(await api.resolve(VIDEO_ID, 'high'));
    assert.ok(await api.resolve('fJ9rUzIMcZQ', 'high'));
    assert.equal(calls.watch, 1, 'second video reuses the cached visitor');

    assert.equal(api.invalidate('dQw4w9WgXcQ', 'low'), false, 'nothing cached for that id/quality');
    assert.equal(globalThis.localStorage.getItem('sb_direct_visitor_v1'), null);

    // Cached URL entries are untouched, but the visitor identity has to be re-minted.
    assert.ok(await api.resolve(VIDEO_ID, 'high'));
    assert.equal(calls.player, 2, 'cached URL serves without a player call');
    assert.ok(await api.resolve('dQw4w9WgXcQ', 'low'));
    assert.equal(calls.watch, 2, 'visitor must be re-fetched after invalidate');
    assert.equal(calls.player, 3);
  } finally {
    cleanupGlobals();
  }
});
