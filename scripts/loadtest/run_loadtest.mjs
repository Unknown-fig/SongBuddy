#!/usr/bin/env node
/**
 * SongBuddy load + statelessness verification harness.
 *
 * Creates throwaway production-mode staging clones (source .py files + public/,
 * no .env, no persisted users/DB/feedback), runs them through
 * scripts/loadtest/run_staging.py (which installs fail-closed outbound mocks
 * and a psutil monitor), drives HTTP load with Node, and writes results.json.
 *
 * Usage:
 *   node scripts/loadtest/run_loadtest.mjs
 *   node scripts/loadtest/run_loadtest.mjs --suite stateless
 *   node scripts/loadtest/run_loadtest.mjs --only route_trending,mixed_ramp
 *   node scripts/loadtest/run_loadtest.mjs --suite smoke --duration-scale 0.3
 *   node scripts/loadtest/run_loadtest.mjs --out "C:\path\to\results"
 */

import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const ARGS = process.argv.slice(2);
function argValue(name) {
  const eq = ARGS.find((a) => a.startsWith(name + '='));
  if (eq) return eq.slice(name.length + 1);
  const idx = ARGS.indexOf(name);
  if (idx >= 0 && idx + 1 < ARGS.length && !ARGS[idx + 1].startsWith('--')) return ARGS[idx + 1];
  return null;
}

const PYTHON = argValue('--python') || process.env.PYTHON || 'python';
const APPROVED_TMP = 'C:\\Users\\utsab\\AppData\\Local\\Temp\\opencode';
function defaultOutDir() {
  const base = fs.existsSync(APPROVED_TMP) ? APPROVED_TMP : os.tmpdir();
  return path.join(base, 'songbuddy-loadtest-results');
}
const OUT_DIR = path.resolve(argValue('--out') || defaultOutDir());
const SUITE = (argValue('--suite') || 'all').toLowerCase();
const ONLY = new Set((argValue('--only') || '').split(',').map((s) => s.trim()).filter(Boolean));
const DURATION_SCALE = (() => {
  const v = parseFloat(argValue('--duration-scale') || '1');
  return Number.isFinite(v) && v > 0 ? v : 1;
})();

const SERVER_SECRET = 'songbuddy-loadtest-fixed-secret-key-0123456789abcdef';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round = (n, digits = 3) => (Number.isFinite(n) ? Number(n.toFixed(digits)) : n);

// ---------------------------------------------------------------------------
// Synthetic request pools and mixed workload definition
// ---------------------------------------------------------------------------

function makeVideoId(seed) {
  const digest = crypto.createHash('sha1').update(seed).digest();
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
  let out = '';
  for (let i = 0; i < 11; i++) out += alphabet[digest[i] % alphabet.length];
  return out;
}

const VIDEO_IDS = Array.from({ length: 32 }, (_, i) => makeVideoId(`loadtest-video-${i}`));
const SEARCH_QUERIES = Array.from({ length: 32 }, (_, i) => `loadtest song ${i}`);
const SEARCH_PATHS = SEARCH_QUERIES.map((q) => `/api/search?q=${encodeURIComponent(q)}&limit=16`);
const LYRICS_PATHS = Array.from(
  { length: 32 },
  (_, i) =>
    `/api/lyrics?track=${encodeURIComponent(`Loadtest Track ${i}`)}&artist=${encodeURIComponent(`Loadtest Artist ${i}`)}&duration=210`
);
const RECS_GET_PATHS = Array.from(
  { length: 16 },
  (_, i) =>
    `/api/recommendations?title=${encodeURIComponent(`Loadtest Seed ${i}`)}&artist=${encodeURIComponent(`Loadtest Artist ${i}`)}&limit=10`
);
const RECS_POST_BODIES = Array.from({ length: 16 }, (_, i) =>
  JSON.stringify({
    history_ids: [VIDEO_IDS[i % 32], VIDEO_IDS[(i + 1) % 32]],
    liked_artists: ['Arijit Singh', 'Imagine Dragons'],
    recent_tracks: [{ id: VIDEO_IDS[i % 32], title: `Loadtest Song ${i}`, artist: 'Arijit Singh' }],
    facet: 'home',
    profile_id: `loadtest-profile-${i}`,
  })
);
const FEEDBACK_BODIES = Array.from({ length: 32 }, (_, i) =>
  JSON.stringify({
    profile_id: `loadtest-feedback-${i}`,
    events: [
      { track_id: VIDEO_IDS[i % 32], artist: 'Arijit Singh', action: 'play', facet: 'home', listen_seconds: 42 },
      { track_id: VIDEO_IDS[(i + 1) % 32], artist: 'Imagine Dragons', action: 'complete', facet: 'home', listen_seconds: 210 },
    ],
  })
);
const STREAM_REDIRECT_PATHS = VIDEO_IDS.map((id) => `/api/stream?id=${id}&redirect=true`);
const STREAM_REFRESH_PATHS = VIDEO_IDS.slice(0, 16).map((id) => `/api/stream/refresh?id=${id}&offset=1024`);

const MIXED_KEYS = [];
(function buildMixedKeys() {
  const add = (key, weight) => {
    for (let i = 0; i < weight; i++) MIXED_KEYS.push(key);
  };
  add('health', 4);
  add('trending', 8);
  add('search', 18);
  add('lyrics', 8);
  add('recs_get', 8);
  add('recs_post', 10);
  add('feedback', 10);
  add('stream_redirect', 10);
  add('playlists', 5);
  add('smart', 5);
  add('buddy', 5);
  add('jukebox', 5);
  add('appjs', 2);
  add('index', 2);
})();

function summarizeMixWeights() {
  const counts = {};
  for (const key of MIXED_KEYS) counts[key] = (counts[key] || 0) + 1;
  return counts;
}

function getSpec(pathname, headers) {
  return { method: 'GET', path: pathname, headers: headers || null };
}
function postJsonSpec(pathname, bodyStr, headers) {
  return { method: 'POST', path: pathname, body: bodyStr, headers: { 'Content-Type': 'application/json', ...(headers || {}) } };
}
const authHeader = (token) => ({ Authorization: `Bearer ${token}` });

function mixedSpec(ctx, idx) {
  const key = MIXED_KEYS[idx % MIXED_KEYS.length];
  switch (key) {
    case 'health':
      return getSpec('/api/health');
    case 'trending':
      return getSpec('/api/trending');
    case 'search':
      return getSpec(SEARCH_PATHS[idx % SEARCH_PATHS.length]);
    case 'lyrics':
      return getSpec(LYRICS_PATHS[idx % LYRICS_PATHS.length]);
    case 'recs_get':
      return getSpec(RECS_GET_PATHS[idx % RECS_GET_PATHS.length]);
    case 'recs_post':
      return postJsonSpec('/api/recommendations', RECS_POST_BODIES[idx % RECS_POST_BODIES.length]);
    case 'feedback':
      return postJsonSpec('/api/feedback', FEEDBACK_BODIES[idx % FEEDBACK_BODIES.length]);
    case 'stream_redirect':
      return getSpec(STREAM_REDIRECT_PATHS[idx % STREAM_REDIRECT_PATHS.length]);
    case 'playlists':
      return getSpec('/api/user/playlists', authHeader(ctx.token));
    case 'smart':
      return getSpec('/api/user/smart-playlists', authHeader(ctx.token));
    case 'buddy':
      return getSpec('/api/social/buddy-feed', authHeader(ctx.token));
    case 'jukebox':
      return getSpec('/api/jukebox/room?code=PARTY1');
    case 'appjs':
      return getSpec('/app.js');
    case 'index':
      return getSpec('/');
    default:
      throw new Error(`unknown mixed workload key: ${key}`);
  }
}

// ---------------------------------------------------------------------------
// Staging materialization and server lifecycle
// ---------------------------------------------------------------------------

function materializeStaging(destDir) {
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(REPO_ROOT, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.py')) {
      fs.copyFileSync(path.join(REPO_ROOT, entry.name), path.join(destDir, entry.name));
    }
  }
  if (!fs.existsSync(path.join(destDir, 'server.py'))) {
    throw new Error(`server.py not found under ${REPO_ROOT}`);
  }
  const publicSrc = path.join(REPO_ROOT, 'public');
  if (!fs.existsSync(publicSrc)) throw new Error(`public/ not found under ${REPO_ROOT}`);
  fs.cpSync(publicSrc, path.join(destDir, 'public'), { recursive: true });
  fs.mkdirSync(path.join(destDir, 'downloads'), { recursive: true });
  for (const forbidden of [
    'users.json',
    'songbuddy_library.db',
    'songbuddy_library.db-wal',
    'songbuddy_library.db-shm',
    'library_backup.json',
    'recs_feedback.json',
    'recs_feedback.json.tmp',
    'revoked_tokens.json',
    '.env',
  ]) {
    fs.rmSync(path.join(destDir, forbidden), { force: true });
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function buildServerEnv({ stageDir, port, monitorPath, extraEnv }) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('MOCK_') ||
      key.startsWith('STAGING_') ||
      ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NO_PROXY', 'no_proxy',
        'KV_REST_API_URL', 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN',
        'VERCEL', 'VERCEL_URL', 'VERCEL_ENV', 'VERCEL_TOKEN', 'YOUTUBE_COOKIES', 'YOUTUBE_COOKIES_B64', 'YOUTUBE_PROXY',
        'ENABLE_DEMO_ACCOUNT', 'DEMO_ACCOUNT_PASSWORD', 'SONGBUDDY_FEEDBACK_PATH', 'DOWNLOAD_DIR'].includes(key)
    ) {
      delete env[key];
    }
  }
  return Object.assign(env, {
    ENVIRONMENT: 'production',
    SECRET_KEY: SERVER_SECRET,
    TRUST_PROXY: 'true',
    HOST: '127.0.0.1',
    PORT: String(port),
    LOG_LEVEL: 'INFO',
    LOG_FORMAT: 'json',
    ENABLE_OPENSUBSONIC: 'true',
    ENABLE_BUDDY_FEED: 'true',
    ENABLE_PARTY_JUKEBOX: 'true',
    ENABLE_SHARE_LINKS: 'true',
    SPOTIPY_CLIENT_ID: 'loadtest-spotify-client-id',
    SPOTIPY_CLIENT_SECRET: 'loadtest-spotify-client-secret',
    DOWNLOAD_DIR: path.join(stageDir, 'downloads'),
    STAGING_MONITOR_PATH: monitorPath,
    STAGING_MONITOR_INTERVAL_SECONDS: '0.25',
    PYTHONUNBUFFERED: '1',
    PYTHONIOENCODING: 'utf-8',
    ...extraEnv,
  });
}

async function startServer({ name, port, scenarioDir, extraEnv = {} }) {
  const dir = scenarioDir || path.join(OUT_DIR, 'scenarios', name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const stageDir = path.join(dir, 'staging');
  materializeStaging(stageDir);
  const monitorPath = path.join(dir, 'monitor.jsonl');
  const logPath = path.join(dir, 'server.log');
  const env = buildServerEnv({ stageDir, port, monitorPath, extraEnv });
  const logFd = fs.openSync(logPath, 'w');
  let child;
  let spawnError = null;
  try {
    child = spawn(PYTHON, [path.join(__dirname, 'run_staging.py')], {
      cwd: stageDir,
      env,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    });
  } finally {
    fs.closeSync(logFd);
  }
  child.on('error', (err) => {
    spawnError = err;
  });
  return {
    name,
    port,
    dir,
    stageDir,
    monitorPath,
    logPath,
    child,
    get spawnError() {
      return spawnError;
    },
  };
}

function readLogTail(logPath, maxChars = 3000) {
  try {
    const text = fs.readFileSync(logPath, 'utf8');
    return text.slice(-maxChars);
  } catch {
    return '(server log unavailable)';
  }
}

function childExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

async function stopServer(server) {
  const child = server && server.child;
  if (!child || childExited(child)) return;
  await new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve();
    };
    child.once('exit', finish);
    try {
      child.kill();
    } catch {
      finish();
      return;
    }
    timer = setTimeout(() => {
      if (!childExited(child)) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }
      finish();
    }, 3000);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

async function apiCall(port, opts) {
  return new Promise((resolve, reject) => {
    const method = opts.method || 'GET';
    const headers = { ...(opts.headers || {}) };
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.ip) headers['X-Forwarded-For'] = opts.ip;
    let bodyStr = null;
    if (opts.body !== undefined && opts.body !== null && method !== 'GET' && method !== 'HEAD') {
      bodyStr = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
      headers['Content-Type'] = headers['Content-Type'] || 'application/json';
      headers['Content-Length'] = Buffer.byteLength(bodyStr);
    } else if (method === 'POST') {
      headers['Content-Length'] = 0;
    }
    headers.Connection = 'close';
    headers['Accept-Encoding'] = 'identity';
    const req = http.request(
      { host: '127.0.0.1', port, path: opts.path, method, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
        res.on('error', reject);
      }
    );
    req.setTimeout(opts.timeoutMs || 30000, () => {
      req.destroy(Object.assign(new Error(`apiCall timeout after ${opts.timeoutMs || 30000}ms`), { code: 'TIMEOUT' }));
    });
    req.on('error', reject);
    if (bodyStr !== null) req.write(bodyStr);
    req.end();
  });
}

async function waitForHealthy(server, timeoutMs = 30000) {
  const started = Date.now();
  let lastErr = 'no attempt';
  while (Date.now() - started < timeoutMs) {
    if (server.spawnError) {
      throw new Error(`failed to spawn staging server: ${server.spawnError.message}`);
    }
    if (childExited(server.child)) {
      throw new Error(
        `staging server exited before becoming healthy (code=${server.child.exitCode}, signal=${server.child.signalCode}). Log tail:\n${readLogTail(server.logPath)}`
      );
    }
    try {
      const res = await apiCall(server.port, { method: 'GET', path: '/api/health', ip: '203.0.113.250', timeoutMs: 2000 });
      if (res.status === 200) return res;
      lastErr = `status ${res.status}`;
    } catch (err) {
      lastErr = err && err.message ? err.message : String(err);
    }
    await sleep(100);
  }
  throw new Error(
    `staging server on port ${server.port} did not become healthy within ${timeoutMs}ms (${lastErr}). Log tail:\n${readLogTail(server.logPath)}`
  );
}

function rawRequestOnce(port, spec, ip, agent, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const headers = { ...(spec.headers || {}) };
    if (ip && !headers['X-Forwarded-For']) headers['X-Forwarded-For'] = ip;
    let body = null;
    if (spec.body !== undefined && spec.body !== null) {
      body = typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body);
      if (!headers['Content-Type'] && !headers['content-type']) headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    headers.Connection = 'close';
    headers['Accept-Encoding'] = 'identity';
    const req = http.request(
      { host: '127.0.0.1', port, path: spec.path, method: spec.method || 'GET', headers, agent },
      (res) => {
        let bytes = 0;
        res.on('data', (chunk) => {
          bytes += chunk.length;
        });
        res.on('end', () => resolve({ status: res.statusCode, bytes }));
        res.on('error', reject);
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(Object.assign(new Error(`request timeout after ${timeoutMs}ms`), { code: 'TIMEOUT' }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function rawRequest(port, spec, ip, agent, timeoutMs = 60000, maxConnectRetries = 200) {
  let refused = 0;
  let attempts = 0;
  for (let retry = 0; ; retry++) {
    attempts++;
    try {
      const res = await rawRequestOnce(port, spec, ip, agent, timeoutMs);
      return { ...res, attempts, refused };
    } catch (err) {
      if (err && err.code === 'ECONNREFUSED') {
        refused++;
        if (retry < maxConnectRetries) {
          const backoff = Math.min(45, 1.5 + retry * 1.5) + Math.random() * 3;
          await sleep(backoff);
          continue;
        }
      }
      err.attempts = attempts;
      err.refused = refused;
      throw err;
    }
  }
}

function syntheticIp(i) {
  const n = ((i % 4096) + 4096) % 4096;
  return `10.20.${Math.floor(n / 254)}.${(n % 254) + 1}`;
}

async function runLoad({ port, concurrency, durationMs, makeRequest, ipCounterStart = 0, timeoutMs = 60000, maxConnectRetries = 200 }) {
  const agent = new http.Agent({ keepAlive: false, maxSockets: Infinity });
  const latencies = [];
  const statusCounts = new Map();
  const errorCounts = new Map();
  let totalBytes = 0;
  let requestCounter = 0;
  let ipCounter = ipCounterStart;
  let connectRefusals = 0;
  let retries = 0;
  let httpResponses = 0;
  let transportErrors = 0;
  const startedAt = Date.now() / 1000;
  const deadline = performance.now() + durationMs;

  async function worker() {
    while (performance.now() < deadline) {
      const idx = requestCounter++;
      const spec = makeRequest(idx);
      const ip = syntheticIp(ipCounter++);
      const t0 = performance.now();
      try {
        const res = await rawRequest(port, spec, ip, agent, timeoutMs, maxConnectRetries);
        latencies.push(performance.now() - t0);
        statusCounts.set(res.status, (statusCounts.get(res.status) || 0) + 1);
        totalBytes += res.bytes;
        httpResponses++;
        connectRefusals += res.refused;
        retries += res.attempts - 1;
      } catch (err) {
        latencies.push(performance.now() - t0);
        const key = err && err.code ? String(err.code) : String((err && err.message) || err);
        errorCounts.set(key, (errorCounts.get(key) || 0) + 1);
        transportErrors++;
        connectRefusals += err.refused || 0;
        retries += Math.max(0, (err.attempts || 1) - 1);
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, () => worker()));
  } finally {
    agent.destroy();
  }
  const endedAt = Date.now() / 1000;
  const elapsed = Math.max(endedAt - startedAt, 1e-6);
  const total = latencies.length;
  const sorted = Float64Array.from(latencies);
  sorted.sort();
  const pick = (p) => (total ? sorted[Math.min(total - 1, Math.max(0, Math.ceil(p * total) - 1))] : 0);
  let sum = 0;
  for (let i = 0; i < total; i++) sum += sorted[i];

  const statusObj = {};
  for (const [k, v] of [...statusCounts.entries()].sort((a, b) => a[0] - b[0])) statusObj[String(k)] = v;
  const errorObj = {};
  for (const [k, v] of [...errorCounts.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])))) errorObj[String(k)] = v;
  const connectAttempts = total + retries;

  return {
    startedAt,
    endedAt,
    elapsed_s: round(elapsed, 3),
    concurrency,
    max_connect_retries: maxConnectRetries,
    total_requests: total,
    http_responses: httpResponses,
    transport_errors: transportErrors,
    rps: round(httpResponses / elapsed, 2),
    logical_rps: round(total / elapsed, 2),
    connect_attempts: connectAttempts,
    connect_refusals: connectRefusals,
    connect_retry_count: retries,
    connect_refusal_rate: connectAttempts ? round(connectRefusals / connectAttempts, 4) : 0,
    latency_ms: {
      mean: round(total ? sum / total : 0, 3),
      p50: round(pick(0.5), 3),
      p90: round(pick(0.9), 3),
      p95: round(pick(0.95), 3),
      p99: round(pick(0.99), 3),
      max: round(total ? sorted[total - 1] : 0, 3),
    },
    status_counts: statusObj,
    error_counts: errorObj,
    bytes_total: totalBytes,
    mb_per_sec: round(totalBytes / elapsed / 1048576, 2),
  };
}

// ---------------------------------------------------------------------------
// Resource monitor summaries
// ---------------------------------------------------------------------------

function mockDelta(a, b, key) {
  if (!a || !b) return null;
  return (b[key] || 0) - (a[key] || 0);
}

function summarizeMonitor(monitorPath, startedAt, endedAt) {
  if (!fs.existsSync(monitorPath)) return null;
  const lines = fs.readFileSync(monitorPath, 'utf8').split(/\r?\n/).filter(Boolean);
  const all = [];
  for (const line of lines) {
    try {
      all.push(JSON.parse(line));
    } catch {
      /* partial/trailing line */
    }
  }
  const samples = all.filter(
    (s) => typeof s.ts === 'number' && s.ts >= startedAt - 0.15 && s.ts <= endedAt + 0.35 && !s.monitor_error
  );
  if (!samples.length) return { samples: 0 };
  const avg = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
  const cores = samples.map((s) => s.cpu_cores || 0);
  const rss = samples.map((s) => s.rss_mb || 0);
  const threads = samples.map((s) => s.threads || 0);
  const first = samples[0];
  const last = samples[samples.length - 1];
  return {
    samples: samples.length,
    cpu_cores_avg: round(avg(cores), 3),
    cpu_cores_max: round(Math.max(...cores), 3),
    rss_mb_avg: round(avg(rss), 2),
    rss_mb_max: round(Math.max(...rss), 2),
    rss_mb_end: round(last.rss_mb || 0, 2),
    threads_max: Math.max(...threads),
    threads_end: last.threads,
    mock_requests_delta: mockDelta(first.mocks, last.mocks, 'total'),
    mock_ytdlp_delta: mockDelta(first.mocks, last.mocks, 'ytdlp'),
    mock_blocked_delta: mockDelta(first.mocks, last.mocks, 'blocked_total'),
    mock_blocked_seen_total: last.mocks ? last.mocks.blocked_total : null,
    mock_blocked_hosts: last.mocks ? Object.keys(last.mocks.blocked || {}) : [],
  };
}

// ---------------------------------------------------------------------------
// Shared setup / warmup helpers
// ---------------------------------------------------------------------------

function warmIpFactory() {
  let n = 0;
  return () => `198.51.100.${(n++ % 250) + 1}`;
}

async function warmApi(port, opts, expectedStatuses = [200, 201, 307]) {
  const res = await apiCall(port, opts);
  if (!expectedStatuses.includes(res.status)) {
    throw new Error(
      `setup/warmup ${opts.method || 'GET'} ${opts.path} failed: status ${res.status} body=${String(res.text).slice(0, 250)}`
    );
  }
  return res;
}

async function ensureAuth(port, username = 'loadtest_user', password = 'LoadtestPassw0rd1') {
  const ip = '198.51.100.240';
  const reg = await apiCall(port, { method: 'POST', path: '/api/auth/register', body: { username, password }, ip });
  if (reg.status !== 201 && reg.status !== 409) {
    throw new Error(`register failed: ${reg.status} ${String(reg.text).slice(0, 250)}`);
  }
  const login = await apiCall(port, { method: 'POST', path: '/api/auth/login', body: { username, password }, ip });
  if (login.status !== 200 || !login.json || !login.json.access_token) {
    throw new Error(`login failed: ${login.status} ${String(login.text).slice(0, 250)}`);
  }
  return login.json.access_token;
}

async function createSamplePlaylists(port, token) {
  for (let i = 0; i < 2; i++) {
    await warmApi(
      port,
      {
        method: 'POST',
        path: '/api/user/playlists',
        token,
        ip: '198.51.100.241',
        body: {
          id: `loadtest_pl_${i}`,
          name: `Loadtest Playlist ${i}`,
          description: 'loadtest',
          tracks: [
            { id: VIDEO_IDS[i], title: `Loadtest Song ${i}`, artist: 'Loadtest Artist', album: 'Single', duration: 200, thumbnail: '' },
            { id: VIDEO_IDS[i + 1], title: `Loadtest Song ${i + 1}`, artist: 'Loadtest Artist', album: 'Single', duration: 190, thumbnail: '' },
          ],
        },
      },
      [200]
    );
  }
}

async function seedHistory(port, token) {
  for (let i = 0; i < 4; i++) {
    await warmApi(
      port,
      {
        method: 'POST',
        path: '/api/user/history',
        token,
        ip: '198.51.100.242',
        body: {
          track: { id: VIDEO_IDS[i], title: `Loadtest Song ${i}`, artist: 'Loadtest Artist', album: 'Single', duration: 200, thumbnail: '' },
        },
      },
      [200]
    );
  }
}

async function warmMixed(port, ctx) {
  const nextIp = warmIpFactory();
  for (const p of SEARCH_PATHS) await warmApi(port, { path: p, ip: nextIp() });
  for (const p of LYRICS_PATHS) await warmApi(port, { path: p, ip: nextIp() });
  for (const p of RECS_GET_PATHS) await warmApi(port, { path: p, ip: nextIp() });
  for (const b of RECS_POST_BODIES) await warmApi(port, { method: 'POST', path: '/api/recommendations', body: b, ip: nextIp() });
  for (const p of STREAM_REDIRECT_PATHS) await warmApi(port, { path: p, ip: nextIp() }, [307]);
  await createSamplePlaylists(port, ctx.token);
  await seedHistory(port, ctx.token);
  await warmApi(port, { path: '/api/social/buddy-feed', token: ctx.token, ip: nextIp() });
  await warmApi(port, { path: '/api/jukebox/room?code=PARTY1', ip: nextIp() });
  await warmApi(port, { path: '/app.js', ip: nextIp() });
  await warmApi(port, { path: '/', ip: nextIp() });
}

// ---------------------------------------------------------------------------
// Route scenario definitions
// ---------------------------------------------------------------------------

const ROUTE_DEFS = [
  {
    name: 'route_health',
    concurrency: 32,
    durationMs: 4000,
    expected: [200],
    makeRequest: () => getSpec('/api/health'),
  },
  {
    name: 'route_trending',
    concurrency: 32,
    durationMs: 4000,
    expected: [200],
    makeRequest: () => getSpec('/api/trending'),
  },
  {
    name: 'route_trending_burst_noretry',
    concurrency: 32,
    durationMs: 4000,
    expected: [200],
    maxConnectRetries: 0,
    makeRequest: () => getSpec('/api/trending'),
  },
  {
    name: 'route_search_warm',
    concurrency: 32,
    durationMs: 4000,
    expected: [200],
    warmup: async (ctx) => {
      const ip = warmIpFactory();
      for (const p of SEARCH_PATHS) await warmApi(ctx.port, { path: p, ip: ip() });
    },
    makeRequest: (idx) => getSpec(SEARCH_PATHS[idx % SEARCH_PATHS.length]),
  },
  {
    name: 'route_search_cold',
    concurrency: 32,
    durationMs: 4000,
    expected: [200],
    makeRequest: (idx) => getSpec(`/api/search?q=${encodeURIComponent(`cold search ${idx}`)}&limit=16`),
  },
  {
    name: 'route_lyrics_warm',
    concurrency: 32,
    durationMs: 4000,
    expected: [200],
    warmup: async (ctx) => {
      const ip = warmIpFactory();
      for (const p of LYRICS_PATHS) await warmApi(ctx.port, { path: p, ip: ip() });
    },
    makeRequest: (idx) => getSpec(LYRICS_PATHS[idx % LYRICS_PATHS.length]),
  },
  {
    name: 'route_lyrics_cold',
    concurrency: 32,
    durationMs: 4000,
    expected: [200],
    makeRequest: (idx) =>
      getSpec(`/api/lyrics?track=${encodeURIComponent(`Cold Track ${idx}`)}&artist=${encodeURIComponent(`Cold Artist ${idx}`)}&duration=210`),
  },
  {
    name: 'route_recs_get_warm',
    concurrency: 32,
    durationMs: 4000,
    expected: [200],
    warmup: async (ctx) => {
      const ip = warmIpFactory();
      for (const p of RECS_GET_PATHS) await warmApi(ctx.port, { path: p, ip: ip() });
    },
    makeRequest: (idx) => getSpec(RECS_GET_PATHS[idx % RECS_GET_PATHS.length]),
  },
  {
    name: 'route_recs_post',
    concurrency: 32,
    durationMs: 4000,
    expected: [200],
    warmup: async (ctx) => {
      const ip = warmIpFactory();
      for (const b of RECS_POST_BODIES) await warmApi(ctx.port, { method: 'POST', path: '/api/recommendations', body: b, ip: ip() });
    },
    makeRequest: (idx) => postJsonSpec('/api/recommendations', RECS_POST_BODIES[idx % RECS_POST_BODIES.length]),
  },
  {
    name: 'route_feedback_post',
    concurrency: 32,
    durationMs: 4000,
    expected: [200],
    makeRequest: (idx) => postJsonSpec('/api/feedback', FEEDBACK_BODIES[idx % FEEDBACK_BODIES.length]),
  },
  {
    name: 'route_stream_refresh',
    concurrency: 32,
    durationMs: 4000,
    expected: [200],
    makeRequest: (idx) => getSpec(STREAM_REFRESH_PATHS[idx % STREAM_REFRESH_PATHS.length]),
  },
  {
    name: 'route_stream_redirect',
    concurrency: 32,
    durationMs: 4000,
    expected: [307],
    warmup: async (ctx) => {
      const ip = warmIpFactory();
      for (const p of STREAM_REDIRECT_PATHS) await warmApi(ctx.port, { path: p, ip: ip() }, [307]);
    },
    makeRequest: (idx) => getSpec(STREAM_REDIRECT_PATHS[idx % STREAM_REDIRECT_PATHS.length]),
  },
  {
    name: 'route_user_playlists',
    concurrency: 32,
    durationMs: 4000,
    expected: [200],
    setup: async (ctx) => {
      ctx.token = await ensureAuth(ctx.port);
      await createSamplePlaylists(ctx.port, ctx.token);
    },
    makeRequest: (idx, ctx) => getSpec('/api/user/playlists', authHeader(ctx.token)),
  },
  {
    name: 'route_user_smart',
    concurrency: 32,
    durationMs: 4000,
    expected: [200],
    setup: async (ctx) => {
      ctx.token = await ensureAuth(ctx.port);
      await seedHistory(ctx.port, ctx.token);
    },
    makeRequest: (idx, ctx) => getSpec('/api/user/smart-playlists', authHeader(ctx.token)),
  },
  {
    name: 'route_static_index',
    concurrency: 32,
    durationMs: 4000,
    expected: [200],
    makeRequest: () => getSpec('/'),
  },
  {
    name: 'route_static_appjs',
    concurrency: 32,
    durationMs: 4000,
    expected: [200],
    makeRequest: () => getSpec('/app.js'),
  },
  {
    name: 'realistic_search_cold',
    concurrency: 64,
    durationMs: 6000,
    expected: [200],
    extraEnv: { MOCK_YTDLP_LATENCY_MS: '200', MOCK_LRCLIB_LATENCY_MS: '60' },
    makeRequest: (idx) => getSpec(`/api/search?q=${encodeURIComponent(`realistic search ${idx}`)}&limit=16`),
  },
];

async function runRouteScenario(cfg) {
  const port = await getFreePort();
  const server = await startServer({ name: cfg.name, port, extraEnv: cfg.extraEnv || {} });
  try {
    await waitForHealthy(server);
    const ctx = { port };
    if (cfg.setup) await cfg.setup(ctx);
    if (cfg.warmup) await cfg.warmup(ctx);
    await sleep(200);
    const durationMs = Math.max(300, Math.round((cfg.durationMs || 4000) * DURATION_SCALE));
    const load = await runLoad({
      port,
      concurrency: cfg.concurrency || 32,
      durationMs,
      makeRequest: (idx) => cfg.makeRequest(idx, ctx),
      maxConnectRetries: cfg.maxConnectRetries !== undefined ? cfg.maxConnectRetries : 200,
    });
    await sleep(350);
    const monitor = summarizeMonitor(server.monitorPath, load.startedAt, load.endedAt + 0.3);
    const expected = new Set(cfg.expected || [200]);
    const unexpected = [];
    for (const [status, count] of Object.entries(load.status_counts)) {
      if (!expected.has(Number(status))) unexpected.push({ status: Number(status), count });
    }
    return {
      kind: 'route',
      name: cfg.name,
      concurrency: cfg.concurrency || 32,
      duration_ms: durationMs,
      ...load,
      unexpected_statuses: unexpected,
      monitor,
    };
  } catch (err) {
    err.message = `[${cfg.name}] ${err.message}\nLog tail:\n${readLogTail(server.logPath)}`;
    throw err;
  } finally {
    await stopServer(server);
  }
}

// ---------------------------------------------------------------------------
// Mixed workload ramp
// ---------------------------------------------------------------------------

async function runRampScenario() {
  const name = 'mixed_ramp';
  const port = await getFreePort();
  const server = await startServer({ name, port });
  try {
    await waitForHealthy(server);
    const ctx = { port, token: await ensureAuth(port) };
    await warmMixed(port, ctx);
    await sleep(200);
    const warmLoad = await runLoad({
      port,
      concurrency: 16,
      durationMs: Math.max(400, Math.round(800 * DURATION_SCALE)),
      makeRequest: (idx) => mixedSpec(ctx, idx),
      maxConnectRetries: 200,
    });
    await sleep(300);
    const levels = [];
    const perLevelMs = Math.max(500, Math.round(5000 * DURATION_SCALE));
    for (const c of [1, 8, 32, 64, 128]) {
      const load = await runLoad({
        port,
        concurrency: c,
        durationMs: perLevelMs,
        makeRequest: (idx) => mixedSpec(ctx, idx),
        maxConnectRetries: 200,
      });
      await sleep(350);
      const monitor = summarizeMonitor(server.monitorPath, load.startedAt, load.endedAt + 0.3);
      const unexpected = [];
      for (const [status, count] of Object.entries(load.status_counts)) {
        if (!['200', '307'].includes(status)) unexpected.push({ status: Number(status), count });
      }
      levels.push({ concurrency: c, ...load, unexpected_statuses: unexpected, monitor });
    }
    return {
      kind: 'ramp',
      name,
      duration_ms_per_level: perLevelMs,
      mix_weights: summarizeMixWeights(),
      warmup_load: warmLoad,
      levels,
    };
  } catch (err) {
    err.message = `[${name}] ${err.message}\nLog tail:\n${readLogTail(server.logPath)}`;
    throw err;
  } finally {
    await stopServer(server);
  }
}

// ---------------------------------------------------------------------------
// Fixed-IP rate limit behavior
// ---------------------------------------------------------------------------

async function runRateLimitScenario() {
  const name = 'ratelimit_fixed_ip';
  const port = await getFreePort();
  const server = await startServer({ name, port });
  try {
    await waitForHealthy(server);

    async function probe({ ip, method = 'GET', path: reqPath, body, maxRequests }) {
      let allowed = 0;
      let first429 = null;
      let firstBanned = null;
      let retryAfter = null;
      let lastJson = null;
      const unexpected = [];
      for (let n = 1; n <= maxRequests; n++) {
        const res = await apiCall(port, { method, path: reqPath, body, ip });
        lastJson = res.json;
        if (res.status === 200 || res.status === 201) {
          allowed++;
        } else if (res.status === 429) {
          if (first429 === null) {
            first429 = n;
            retryAfter = res.headers['retry-after'] ?? null;
          }
          if (res.json && res.json.error === 'banned' && firstBanned === null) firstBanned = n;
        } else {
          unexpected.push({ n, status: res.status, body: String(res.text).slice(0, 160) });
          if (unexpected.length > 5) break;
        }
      }
      return {
        ip,
        method,
        path: reqPath,
        requests_sent: maxRequests,
        allowed_2xx: allowed,
        first_429_at_request: first429,
        first_banned_at_request: firstBanned,
        retry_after_first_429: retryAfter,
        last_response_error: lastJson && lastJson.error ? lastJson.error : null,
        unexpected,
      };
    }

    const tests = {};
    tests.get_trending_default_limit = await probe({ ip: '198.18.0.11', path: '/api/trending', maxRequests: 132 });
    tests.get_search_configured_150 = await probe({ ip: '198.18.0.12', path: '/api/search?q=ratelimit', maxRequests: 125 });
    tests.get_lyrics_configured_60 = await probe({ ip: '198.18.0.13', path: '/api/lyrics?track=RL&artist=RL', maxRequests: 125 });
    tests.post_feedback_configured_240 = await probe({
      ip: '198.18.0.14',
      method: 'POST',
      path: '/api/feedback',
      body: FEEDBACK_BODIES[0],
      maxRequests: 245,
    });
    tests.post_recommendations_configured_absent = await probe({
      ip: '198.18.0.15',
      method: 'POST',
      path: '/api/recommendations',
      body: RECS_POST_BODIES[0],
      maxRequests: 125,
    });
    const otherIp = await apiCall(port, { path: '/api/trending', ip: '198.18.0.16' });
    return {
      kind: 'ratelimit',
      name,
      tests,
      other_ip_while_banned: { ip: '198.18.0.16', status: otherIp.status },
    };
  } catch (err) {
    err.message = `[${name}] ${err.message}\nLog tail:\n${readLogTail(server.logPath)}`;
    throw err;
  } finally {
    await stopServer(server);
  }
}

// ---------------------------------------------------------------------------
// Two-instance statelessness verification
// ---------------------------------------------------------------------------

async function runStatelessSuite() {
  const base = path.join(OUT_DIR, 'stateless');
  fs.rmSync(base, { recursive: true, force: true });

  async function startInstance(label) {
    const port = await getFreePort();
    const server = await startServer({ name: label, port, scenarioDir: path.join(base, label) });
    await waitForHealthy(server);
    return server;
  }

  const a = await startInstance('instance_a');
  let b = null;
  try {
    b = await startInstance('instance_b');
    const checks = [];
    const record = (id, stateless, observed, note) => checks.push({ id, stateless, observed, ...(note ? { note } : {}) });
    const username = 'stateless_user';
    const password = 'StatelessPassw0rd1';

    // 0. Health / storage backend
    const healthA = await apiCall(a.port, { path: '/api/health', ip: '198.18.1.1' });
    const healthB = await apiCall(b.port, { path: '/api/health', ip: '198.18.1.1' });
    record(
      'health_auth_backend',
      false,
      {
        health_a_status: healthA.status,
        health_b_status: healthB.status,
        backend_a: healthA.json && healthA.json.auth_storage && healthA.json.auth_storage.backend,
        backend_b: healthB.json && healthB.json.auth_storage && healthB.json.auth_storage.backend,
        demo_account_enabled_a: healthA.json && healthA.json.auth_storage && healthA.json.auth_storage.demo_account_enabled,
        env_kv_configured: false,
      },
      'Both instances run without KV env vars; backend reports file-based storage.'
    );

    // 1. Register + login on A
    const regA = await apiCall(a.port, {
      method: 'POST',
      path: '/api/auth/register',
      body: { username, password },
      ip: '198.18.1.2',
    });
    const loginA = await apiCall(a.port, {
      method: 'POST',
      path: '/api/auth/login',
      body: { username, password },
      ip: '198.18.1.2',
    });
    const token = loginA.json && loginA.json.access_token;
    if (!token) {
      throw new Error(`statelessness setup failed: register=${regA.status} login=${loginA.status} body=${String(loginA.text).slice(0, 200)}`);
    }

    // 2. JWT accepted cross-instance
    const jwtOnB = await apiCall(b.port, { path: '/api/user/playlists', token, ip: '198.18.1.3' });
    record('jwt_token_cross_instance', jwtOnB.status === 200, {
      register_on_a: regA.status,
      login_on_a: loginA.status,
      playlists_with_a_token_on_b: jwtOnB.status,
    });

    // 3. Login on B with credentials created on A
    const loginB = await apiCall(b.port, {
      method: 'POST',
      path: '/api/auth/login',
      body: { username, password },
      ip: '198.18.1.4',
    });
    record('login_credentials_cross_instance', loginB.status === 200, {
      login_on_b_status: loginB.status,
      login_on_b_error: loginB.json && loginB.json.error,
    });

    // 4. Playlist state written on A, read on B
    const createPl = await apiCall(a.port, {
      method: 'POST',
      path: '/api/user/playlists',
      token,
      ip: '198.18.1.5',
      body: {
        id: 'pl_stateless_check',
        name: 'Stateless Check',
        tracks: [{ id: VIDEO_IDS[0], title: 'Shared?', artist: 'Artist', album: 'Single', duration: 200, thumbnail: '' }],
      },
    });
    const listA = await apiCall(a.port, { path: '/api/user/playlists', token, ip: '198.18.1.5' });
    const listB = await apiCall(b.port, { path: '/api/user/playlists', token, ip: '198.18.1.5' });
    const countA = Array.isArray(listA.json) ? listA.json.length : null;
    const countB = Array.isArray(listB.json) ? listB.json.length : null;
    record('playlist_state_cross_instance', countA === countB, {
      create_on_a_status: createPl.status,
      playlists_on_a: countA,
      playlists_on_b: countB,
    });

    // 5. Share link minted on A resolves on B
    const mint = await apiCall(a.port, {
      method: 'POST',
      path: '/api/share/mint',
      token,
      ip: '198.18.1.6',
      body: { type: 'track', id: VIDEO_IDS[1], title: 'Shared Track', artist: 'Shared Artist', duration_hours: 24, allow_download: true },
    });
    const shareToken = mint.json && mint.json.token;
    const resolveA = await apiCall(a.port, { path: `/api/share/resolve?token=${encodeURIComponent(shareToken || '')}`, ip: '198.18.1.6' });
    const resolveB = await apiCall(b.port, { path: `/api/share/resolve?token=${encodeURIComponent(shareToken || '')}`, ip: '198.18.1.6' });
    record('share_link_cross_instance', Boolean(resolveB.json && resolveB.json.valid === true), {
      mint_on_a: mint.status,
      resolve_on_a: resolveA.status,
      resolve_on_b: resolveB.status,
      valid_on_b: resolveB.json && resolveB.json.valid,
    });

    // 6. Token revocation on A, token use on B
    const login2 = await apiCall(a.port, {
      method: 'POST',
      path: '/api/auth/login',
      body: { username, password },
      ip: '198.18.1.7',
    });
    const token2 = login2.json && login2.json.access_token;
    const beforeB = await apiCall(b.port, { path: '/api/user/playlists', token: token2, ip: '198.18.1.7' });
    const logoutA = await apiCall(a.port, { method: 'POST', path: '/api/auth/logout', token: token2, body: {}, ip: '198.18.1.7' });
    const afterA = await apiCall(a.port, { path: '/api/user/playlists', token: token2, ip: '198.18.1.7' });
    const afterB = await apiCall(b.port, { path: '/api/user/playlists', token: token2, ip: '198.18.1.7' });
    record('revoked_token_cross_instance', afterA.status === afterB.status, {
      token_valid_on_b_before_logout: beforeB.status,
      logout_on_a: logoutA.status,
      token_on_a_after_logout: afterA.status,
      token_on_b_after_logout: afterB.status,
    });

    // 7. Feedback persistence local to A
    const fb = await apiCall(a.port, {
      method: 'POST',
      path: '/api/feedback',
      ip: '198.18.1.8',
      body: {
        profile_id: 'stateless-profile',
        events: [{ track_id: VIDEO_IDS[2], artist: 'Arijit Singh', action: 'play', facet: 'home', listen_seconds: 30 }],
      },
    });
    await sleep(150);
    const fbPathA = path.join(a.stageDir, 'recs_feedback.json');
    const fbPathB = path.join(b.stageDir, 'recs_feedback.json');
    let fbProfilesA = null;
    try {
      fbProfilesA = Object.keys(JSON.parse(fs.readFileSync(fbPathA, 'utf8')).profiles || {});
    } catch {
      fbProfilesA = null;
    }
    record('feedback_persistence_cross_instance', fs.existsSync(fbPathB), {
      feedback_post_on_a: fb.status,
      recs_feedback_file_on_a: fs.existsSync(fbPathA),
      profiles_on_a: fbProfilesA,
      recs_feedback_file_on_b: fs.existsSync(fbPathB),
    });

    // 8. Jukebox room state local
    const roomA = await apiCall(a.port, {
      method: 'POST',
      path: '/api/jukebox/room',
      token,
      ip: '198.18.1.9',
      body: { name: 'Stateless Party', custom_code: 'STATELESS1', max_guest_songs: 5 },
    });
    const enqueueA = await apiCall(a.port, {
      method: 'POST',
      path: '/api/jukebox/queue',
      ip: '198.18.1.9',
      body: {
        room_code: 'STATELESS1',
        guest_id: 'guest_stateless',
        guest_name: 'Guest',
        track: { id: VIDEO_IDS[3], title: 'Party Track', artist: 'Party Artist', duration: 200 },
      },
    });
    const roomReadA = await apiCall(a.port, { path: '/api/jukebox/room?code=STATELESS1', ip: '198.18.1.9' });
    const roomReadB = await apiCall(b.port, { path: '/api/jukebox/room?code=STATELESS1', ip: '198.18.1.9' });
    const queueA = roomReadA.json && Array.isArray(roomReadA.json.queue) ? roomReadA.json.queue.length : null;
    const queueB = roomReadB.json && Array.isArray(roomReadB.json.queue) ? roomReadB.json.queue.length : null;
    record('jukebox_room_cross_instance', queueA === queueB, {
      create_room_on_a: roomA.status,
      enqueue_on_a: enqueueA.status,
      queue_on_a: queueA,
      queue_on_b: queueB,
      room_name_on_a: roomReadA.json && roomReadA.json.name,
      room_name_on_b: roomReadB.json && roomReadB.json.name,
    });

    // 9. Buddy feed activity local
    const activity = await apiCall(a.port, {
      method: 'POST',
      path: '/api/social/activity',
      token,
      ip: '198.18.1.10',
      body: {
        track: { id: VIDEO_IDS[4], title: 'Feed Track', artist: 'Feed Artist', album: 'Feed Album', duration: 200 },
        is_playing: true,
        progress: 10,
      },
    });
    const syncA = await apiCall(a.port, { path: `/api/social/sync?friend_id=${encodeURIComponent(username)}`, token, ip: '198.18.1.10' });
    const syncB = await apiCall(b.port, { path: `/api/social/sync?friend_id=${encodeURIComponent(username)}`, token, ip: '198.18.1.10' });
    record('buddy_feed_activity_cross_instance', syncA.status === syncB.status, {
      activity_post_on_a: activity.status,
      sync_on_a: syncA.status,
      sync_on_b: syncB.status,
    });

    // 10. Rate limiter per-process
    let allowedOnA = 0;
    for (let i = 0; i < 120; i++) {
      const r = await apiCall(a.port, { path: '/api/trending', ip: '198.18.1.50' });
      if (r.status === 200) allowedOnA++;
    }
    const overA = await apiCall(a.port, { path: '/api/trending', ip: '198.18.1.50' });
    const firstOnB = await apiCall(b.port, { path: '/api/trending', ip: '198.18.1.50' });
    record('rate_limit_state_cross_instance', firstOnB.status === 429, {
      allowed_on_a: allowedOnA,
      request_121_on_a: overA.status,
      first_request_on_b_same_ip: firstOnB.status,
    });

    // 11. On-disk state files
    const listFiles = (dir) =>
      fs
        .readdirSync(dir)
        .filter((f) => ['users.json', 'revoked_tokens.json', 'recs_feedback.json', 'songbuddy_library.db'].some((n) => f === n || f.startsWith(n + '-')))
        .sort();
    record(
      'persisted_files_local',
      false,
      { instance_a_files: listFiles(a.stageDir), instance_b_files: listFiles(b.stageDir) },
      'Files are listed per staging directory after the checks above.'
    );

    return {
      kind: 'statelessness',
      instances: {
        instance_a: { port: a.port, staging_dir: a.stageDir },
        instance_b: { port: b.port, staging_dir: b.stageDir },
      },
      shared_secret_key: true,
      checks,
      summary: {
        stateless_compatible: checks.filter((c) => c.stateless && c.id !== 'health_auth_backend' && c.id !== 'persisted_files_local').map((c) => c.id),
        stateful_or_per_instance: checks.filter((c) => !c.stateless).map((c) => c.id),
      },
    };
  } finally {
    await stopServer(a);
    if (b) await stopServer(b);
  }
}

// ---------------------------------------------------------------------------
// Reporting / main
// ---------------------------------------------------------------------------

function printLoadLine(label, r) {
  const mon = r.monitor || {};
  const lat = r.latency_ms || {};
  console.log(
    `  ${label} rps=${r.rps} p50=${lat.p50}ms p95=${lat.p95}ms p99=${lat.p99}ms max=${lat.max}ms ` +
      `status=${JSON.stringify(r.status_counts)} err=${JSON.stringify(r.error_counts)} ` +
      `connect_refusals=${r.connect_refusals}/${r.connect_attempts}(${(r.connect_refusal_rate * 100).toFixed(1)}%) ` +
      `cpu=${mon.cpu_cores_avg ?? '?'}/${mon.cpu_cores_max ?? '?'}cores rss=${mon.rss_mb_max ?? '?'}MB ` +
      `threads=${mon.threads_max ?? '?'} mbps=${r.mb_per_sec} ` +
      `mocks(req/ytdlp/blocked)=${mon.mock_requests_delta}/${mon.mock_ytdlp_delta}/${mon.mock_blocked_delta}`
  );
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const results = {
    generated_at: new Date().toISOString(),
    environment: {
      node: process.version,
      python: PYTHON,
      platform: `${os.platform()} ${os.release()} ${os.arch()}`,
      cpu_model: os.cpus()[0] ? os.cpus()[0].model : 'unknown',
      cpu_count: os.cpus().length,
      total_mem_mb: Math.round(os.totalmem() / 1048576),
      out_dir: OUT_DIR,
      duration_scale: DURATION_SCALE,
    },
    assumptions: [
      'No live staging URL or credentials were configured; measurements are from a local production-mode clone (ENVIRONMENT=production, TRUST_PROXY=true, LOG_LEVEL=INFO, LOG_FORMAT=json).',
      'All outbound APIs (Spotify, LRCLIB, yt-dlp/YouTube, CDN audio) are mocked in-process with zero added latency, except realistic_search_cold which adds 200ms yt-dlp and 60ms LRCLIB latency.',
      'Optional feature flags ENABLE_OPENSUBSONIC, ENABLE_BUDDY_FEED, ENABLE_PARTY_JUKEBOX, ENABLE_SHARE_LINKS are enabled.',
      'Load scenarios use synthetic X-Forwarded-For client IPs from a 4096-address pool to avoid per-IP 429 contamination; ratelimit_fixed_ip intentionally uses fixed IPs.',
      'The server uses HTTP/1.0 (one TCP connection per response) with Python TCPServer default listen backlog 5. Most scenarios retry ECONNREFUSED up to 200 times with 1.5-48ms backoff so app capacity is still measured; connect_refusals/connect_attempts and route_trending_burst_noretry quantify the raw accept-backlog failure mode.',
      'The load generator runs on the same machine as the server, so CPU/RSS figures describe this host, not Vercel or container resource limits.',
    ],
    scenarios: {},
    statelessness: null,
  };
  const save = () => fs.writeFileSync(path.join(OUT_DIR, 'results.json'), JSON.stringify(results, null, 2));

  const runners = new Map();
  for (const def of ROUTE_DEFS) runners.set(def.name, () => runRouteScenario(def));
  runners.set('mixed_ramp', runRampScenario);
  runners.set('ratelimit_fixed_ip', runRateLimitScenario);
  runners.set('statelessness', runStatelessSuite);

  let order;
  if (SUITE === 'stateless') order = ['statelessness'];
  else if (SUITE === 'load') order = [...ROUTE_DEFS.map((d) => d.name), 'ratelimit_fixed_ip', 'mixed_ramp'];
  else if (SUITE === 'all') order = [...ROUTE_DEFS.map((d) => d.name), 'ratelimit_fixed_ip', 'mixed_ramp', 'statelessness'];
  else if (SUITE === 'smoke') order = ['route_trending', 'route_search_cold', 'ratelimit_fixed_ip', 'statelessness'];
  else throw new Error(`unknown --suite ${SUITE}`);
  if (ONLY.size) order = order.filter((n) => ONLY.has(n));

  console.log(`SongBuddy loadtest harness | suite=${SUITE} | node=${process.version} | python=${PYTHON}`);
  console.log(`out=${OUT_DIR} | cpu=${results.environment.cpu_model} (${results.environment.cpu_count} threads) | mem=${results.environment.total_mem_mb}MB`);
  save();

  let failures = 0;
  for (const name of order) {
    const runner = runners.get(name);
    if (!runner) {
      console.error(`Unknown scenario: ${name}`);
      failures++;
      continue;
    }
    const t0 = Date.now();
    process.stdout.write(`\n=== ${name} ===\n`);
    try {
      const out = await runner();
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      if (name === 'statelessness') {
        results.statelessness = out;
        for (const c of out.checks) {
          console.log(`  ${c.stateless ? 'STATELESS-OK  ' : 'INSTANCE-LOCAL'} ${c.id} -> ${JSON.stringify(c.observed)}`);
        }
      } else if (out.kind === 'ramp') {
        results.scenarios[name] = out;
        for (const lvl of out.levels) printLoadLine(`c=${String(lvl.concurrency).padStart(3)}`, lvl);
      } else if (out.kind === 'route') {
        results.scenarios[name] = out;
        printLoadLine(`c=${String(out.concurrency).padStart(3)}`, out);
      } else if (out.kind === 'ratelimit') {
        results.scenarios[name] = out;
        for (const [label, t] of Object.entries(out.tests)) {
          console.log(
            `  ${label}: allowed=${t.allowed_2xx} first429=${t.first_429_at_request} firstBanned=${t.first_banned_at_request} lastError=${t.last_response_error}`
          );
        }
        console.log(`  other_ip_while_banned -> ${JSON.stringify(out.other_ip_while_banned)}`);
      }
      console.log(`  (${secs}s)`);
    } catch (err) {
      failures++;
      results.scenarios[name] = { error: err.message || String(err) };
      console.error(`  FAILED: ${err.message || err}`);
    }
    save();
  }

  const resultsPath = path.join(OUT_DIR, 'results.json');
  console.log(`\nResults written to ${resultsPath}`);
  if (failures) {
    console.error(`${failures} scenario(s) failed.`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
