import type {
  LinkResolveResult,
  LyricsSearchResult,
  LyricsSettingsPayload,
  Track,
} from '../types';
import { cleanTitleForLyrics } from './lyrics';
import { isValidHttpUrl, normalizeServerUrl } from './storage';

export const HOSTED_BACKEND_URL = 'https://songbuddy-swart.vercel.app';

export class ApiError extends Error {
  status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

function isNativeShell(): boolean {
  if (typeof window === 'undefined') return false;
  const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  return Boolean(cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform());
}

export function getDefaultApiBase(): string {
  return isNativeShell() ? HOSTED_BACKEND_URL : '';
}

function resolveInitialBase(): string {
  try {
    const raw = normalizeServerUrl(localStorage.getItem('songbuddy_api_url') || '');
    if (raw && isValidHttpUrl(raw)) return raw;
  } catch {
    // Storage unavailable; fall back to the default.
  }
  return getDefaultApiBase();
}

let apiBase = resolveInitialBase();

export function getApiBase(): string {
  return apiBase;
}

export function setApiBase(raw: string): string {
  const normalized = normalizeServerUrl(raw);
  if (!normalized) {
    apiBase = getDefaultApiBase();
    try {
      localStorage.removeItem('songbuddy_api_url');
    } catch {
      // Storage unavailable: the in-memory switch still works.
    }
    return apiBase;
  }
  if (!isValidHttpUrl(normalized)) {
    throw new Error('Use a valid http:// or https:// server address.');
  }
  apiBase = normalized;
  try {
    localStorage.setItem('songbuddy_api_url', normalized);
  } catch {
    // Storage unavailable: the in-memory switch still works.
  }
  return apiBase;
}

export function getServerDisplayUrl(): string {
  if (apiBase) return apiBase;
  if (typeof window !== 'undefined' && /^https?:$/.test(window.location.protocol)) return window.location.origin;
  return '';
}

export function apiUrl(endpoint: string): string {
  const clean = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  return apiBase ? `${apiBase}${clean}` : clean;
}

interface FetchOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export async function fetchJson<T>(endpoint: string, init: RequestInit = {}, options: FetchOptions = {}): Promise<T> {
  const { timeoutMs = 10000, signal: external } = options;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const forwardAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', forwardAbort, { once: true });
  }

  try {
    const response = await fetch(apiUrl(endpoint), {
      ...init,
      signal: controller.signal,
      headers: { Accept: 'application/json', ...(init.headers || {}) },
    });
    if (!response.ok) {
      let message = `Request failed (${response.status})`;
      try {
        const body = await response.json();
        const detail = body?.error || body?.message || body?.detail;
        if (typeof detail === 'string' && detail.trim()) message = detail.trim();
      } catch {
        // Non-JSON error body: keep the status-based message.
      }
      throw new ApiError(message, response.status);
    }
    const text = await response.text();
    if (!text) return null as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ApiError('The server returned an unexpected response.', response.status);
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if ((err as { name?: string })?.name === 'AbortError') {
      if (timedOut) throw new ApiError('The server took too long to respond.', 0);
      throw err;
    }
    throw new ApiError('Could not reach the SongBuddy server. Check your connection.', 0);
  } finally {
    clearTimeout(timer);
    external?.removeEventListener('abort', forwardAbort);
  }
}

export function fetchTrending(): Promise<unknown[]> {
  return fetchJson<unknown[]>('/api/trending', {}, { timeoutMs: 8000 }).then((data) => (Array.isArray(data) ? data : []));
}

export function searchTracks(query: string, limit = 30, signal?: AbortSignal): Promise<unknown[]> {
  const endpoint = `/api/search?q=${encodeURIComponent(query)}&limit=${limit}`;
  return fetchJson<unknown[]>(endpoint, {}, { timeoutMs: 14000, signal }).then((data) => (Array.isArray(data) ? data : []));
}

export function fetchAutoMixQueue(seed: Track, excludeIds: string[]): Promise<unknown[]> {
  const params = new URLSearchParams();
  params.set('id', seed.id);
  params.set('artist', seed.artist);
  params.set('title', seed.title);
  if (excludeIds.length) params.set('exclude', excludeIds.slice(0, 40).join(','));
  return fetchJson<unknown[]>(`/api/radio?${params.toString()}`, {}, { timeoutMs: 22000 }).then((data) =>
    Array.isArray(data) ? data : [],
  );
}

export function fetchLyricsForTrack(track: Track, signal?: AbortSignal): Promise<unknown> {
  const params = new URLSearchParams();
  params.set('title', cleanTitleForLyrics(track.title));
  params.set('artist', cleanTitleForLyrics(track.artist));
  if (track.id) params.set('id', track.id);
  if (typeof track.duration === 'number' && track.duration > 0 && track.duration <= 7200) {
    params.set('duration', String(Math.round(track.duration)));
  }
  return fetchJson<unknown>(`/api/lyrics?${params.toString()}`, {}, { timeoutMs: 14000, signal });
}

export function resolveMusicLink(url: string, signal?: AbortSignal): Promise<LinkResolveResult> {
  return fetchJson<LinkResolveResult>(
    `/api/link/resolve?url=${encodeURIComponent(url)}`,
    {},
    { timeoutMs: 14000, signal },
  );
}

export function fetchLyricsSettings(): Promise<LyricsSettingsPayload> {
  return fetchJson<LyricsSettingsPayload>('/api/lyrics/settings', {}, { timeoutMs: 9000 });
}

export function postLyricsSettings(patch: Record<string, unknown>): Promise<LyricsSettingsPayload> {
  return fetchJson<LyricsSettingsPayload>(
    '/api/lyrics/settings',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    },
    { timeoutMs: 9000 },
  );
}

export function postLyricsOffset(payload: {
  trackKey?: string;
  title?: string;
  artist?: string;
  offsetMs: number;
}): Promise<{ trackKey?: string; offsetMs?: number }> {
  return fetchJson<{ trackKey?: string; offsetMs?: number }>(
    '/api/lyrics/offset',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    { timeoutMs: 9000 },
  );
}

export function searchLyricsLibrary(q: string, limit = 20, signal?: AbortSignal): Promise<LyricsSearchResult[]> {
  return fetchJson<{ results?: LyricsSearchResult[] }>(
    `/api/lyrics/search?q=${encodeURIComponent(q)}&limit=${limit}`,
    {},
    { timeoutMs: 10000, signal },
  ).then((data) => (Array.isArray(data?.results) ? data.results : []));
}

export function saveUserLyrics(payload: {
  title: string;
  artist?: string;
  syncedLyrics?: string;
  lyrics?: string;
  plainLyrics?: string;
  duration?: number;
}): Promise<unknown> {
  return fetchJson<unknown>(
    '/api/lyrics/save',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    { timeoutMs: 12000 },
  );
}

export function fetchProfileRecommendations(payload: Record<string, unknown>): Promise<unknown> {
  return fetchJson<unknown>(
    '/api/recommendations',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    { timeoutMs: 9000 },
  );
}

export function fetchRecommendationsForSeed(track: Track, limit = 12, excludeIds: string[] = []): Promise<unknown> {
  const params = new URLSearchParams();
  params.set('title', track.title);
  params.set('artist', track.artist);
  params.set('limit', String(limit));
  if (excludeIds.length) params.set('exclude', excludeIds.slice(0, 30).join(','));
  return fetchJson<unknown>(`/api/recommendations?${params.toString()}`, {}, { timeoutMs: 9000 });
}

export interface ConnectionResult {
  ok: boolean;
  latency: number;
  error?: string;
  status?: number;
}

export async function testServerConnection(rawUrl: string, timeoutMs = 6000): Promise<ConnectionResult> {
  const target = normalizeServerUrl(rawUrl) || getDefaultApiBase() || getServerDisplayUrl();
  if (!target || !isValidHttpUrl(target)) {
    return { ok: false, latency: 0, error: 'Enter a valid http:// or https:// server address.' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = performance.now();
  try {
    const response = await fetch(`${target.replace(/\/+$/, '')}/api/health`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    const latency = Math.round(performance.now() - started);
    if (!response.ok) return { ok: false, latency, status: response.status, error: `Server answered with HTTP ${response.status}.` };
    return { ok: true, latency, status: response.status };
  } catch (err) {
    const latency = Math.round(performance.now() - started);
    const timedOut = (err as { name?: string })?.name === 'AbortError';
    return { ok: false, latency, error: timedOut ? 'Connection timed out.' : 'Could not reach this server.' };
  } finally {
    clearTimeout(timer);
  }
}
