import { createEffect, createMemo, createRoot, createSignal } from 'solid-js';
import type {
  LyricLine,
  LyricsProvider,
  LyricsResult,
  LyricsSettingsPayload,
  LyricsStats,
  LyricsUiSettings,
  Track,
} from '../types';
import { fetchLyricsSettings, postLyricsOffset, postLyricsSettings } from '../lib/api';
import {
  buildLyricsLines,
  cleanTitleForLyrics,
  clearLyricsCacheEntry,
  findActiveLyricIndex,
  findActiveWordIndex,
  getCachedLyrics,
  loadLyrics,
  parsePlainLyrics,
} from '../lib/lyrics';
import { readJson, readText, writeJson } from '../lib/storage';
import { player } from './player';
import { toast } from './ui';

/** Shared with the classic UI on purpose so both experiences read the same timing prefs. */
const LYRICS_UI_KEY = 'songbuddy_lyrics_ui_settings';
const LYRICS_OFFSETS_KEY = 'songbuddy_lyrics_offsets';
const V2_SETTINGS_KEY = 'songbuddy_v2_settings';
const OFFSET_LIMIT_MS = 30000;

const DEFAULTS: LyricsUiSettings = {
  font_scale: 100,
  timing_mode: 'best_timing',
  keep_screen_on: false,
  line_in_player: true,
  global_offset_ms: 0,
  multi_person: true,
  show_translation: false,
  show_transliteration: false,
};

export function clampLyricsOffsetMs(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.max(-OFFSET_LIMIT_MS, Math.min(OFFSET_LIMIT_MS, Math.round(num)));
}

function clampFontScale(value: unknown, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(70, Math.min(200, Math.round(num)));
}

function normalizeLyricsSettings(raw: unknown, base: LyricsUiSettings = DEFAULTS): LyricsUiSettings {
  const out: LyricsUiSettings = { ...base };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const src = raw as Record<string, unknown>;
  if (src.timing_mode === 'best_timing' || src.timing_mode === 'provider_order') out.timing_mode = src.timing_mode;
  if (src.font_scale !== undefined) out.font_scale = clampFontScale(src.font_scale, out.font_scale);
  if (src.keep_screen_on !== undefined) out.keep_screen_on = Boolean(src.keep_screen_on);
  if (src.line_in_player !== undefined) out.line_in_player = Boolean(src.line_in_player);
  if (src.global_offset_ms !== undefined) out.global_offset_ms = clampLyricsOffsetMs(src.global_offset_ms);
  if (src.multi_person !== undefined) out.multi_person = Boolean(src.multi_person);
  if (src.show_translation !== undefined) out.show_translation = Boolean(src.show_translation);
  if (src.show_transliteration !== undefined) out.show_transliteration = Boolean(src.show_transliteration);
  return out;
}

function serializeSettings(settings: LyricsUiSettings): LyricsUiSettings {
  return {
    font_scale: settings.font_scale,
    timing_mode: settings.timing_mode,
    keep_screen_on: settings.keep_screen_on,
    line_in_player: settings.line_in_player,
    global_offset_ms: settings.global_offset_ms,
    multi_person: settings.multi_person,
    show_translation: settings.show_translation,
    show_transliteration: settings.show_transliteration,
  };
}

function persistLocalSettings(settings: LyricsUiSettings): void {
  writeJson(LYRICS_UI_KEY, serializeSettings(settings));
}

function loadInitialSettings(): LyricsUiSettings {
  const rawLocal = readText(LYRICS_UI_KEY, '');
  if (rawLocal) {
    try {
      return normalizeLyricsSettings(JSON.parse(rawLocal));
    } catch {
      // Corrupt local copy; fall through to defaults/migration.
    }
  }
  // One-time carry-over from the old v2 preview settings (seconds + 0.8–1.4 scale).
  const old = readJson<Record<string, unknown>>(V2_SETTINGS_KEY, {});
  const migrated: Partial<LyricsUiSettings> = {};
  const offsetSec = Number(old.lyricsOffset);
  const scale = Number(old.lyricsScale);
  if (Number.isFinite(offsetSec) && offsetSec !== 0) migrated.global_offset_ms = clampLyricsOffsetMs(offsetSec * 1000);
  if (Number.isFinite(scale) && scale !== 1) migrated.font_scale = clampFontScale(scale * 100, 100);
  const settings = normalizeLyricsSettings(migrated);
  persistLocalSettings(settings);
  return settings;
}

function loadOffsetMap(): Record<string, number> {
  const raw = readJson<unknown>(LYRICS_OFFSETS_KEY, {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const num = Number(value);
    if (key && Number.isFinite(num)) out[key] = clampLyricsOffsetMs(num);
  }
  return out;
}

function persistOffsetMap(map: Record<string, number>): void {
  writeJson(LYRICS_OFFSETS_KEY, map);
}

export function fallbackTrackKey(track: Track | null): string {
  if (!track) return '';
  const title = cleanTitleForLyrics(track.title).toLowerCase();
  const artist = cleanTitleForLyrics(track.artist).toLowerCase();
  return title ? `${title}|${artist}` : '';
}

export function formatLyricsOffset(ms: number): string {
  const secs = clampLyricsOffsetMs(ms) / 1000;
  const sign = secs > 0 ? '+' : secs < 0 ? '−' : '';
  return `${sign}${Math.abs(secs).toFixed(2)}s`;
}

export function formatLyricsOffsetBadge(ms: number): string {
  const clamped = clampLyricsOffsetMs(ms);
  return clamped === 0 ? 'In sync' : formatLyricsOffset(clamped);
}

const [lyricsSettings, setLyricsSettings] = createSignal<LyricsUiSettings>(loadInitialSettings());
const [lyricsProviders, setLyricsProviders] = createSignal<LyricsProvider[]>([]);
const [lyricsStats, setLyricsStats] = createSignal<LyricsStats | null>(null);
const [lyricsSettingsLoaded, setLyricsSettingsLoaded] = createSignal(false);
const [offsetMap, setOffsetMap] = createSignal<Record<string, number>>(loadOffsetMap());

const [lyricsData, setLyricsData] = createSignal<LyricsResult | null>(null);
const [lyricsLoading, setLyricsLoading] = createSignal(false);
const [lyricsFailed, setLyricsFailed] = createSignal(false);
const [lyricsTrackKey, setLyricsTrackKey] = createSignal('');
const [lyricsTrackId, setLyricsTrackId] = createSignal('');

export {
  lyricsSettings,
  lyricsProviders,
  lyricsStats,
  lyricsSettingsLoaded,
  offsetMap,
  lyricsData,
  lyricsLoading,
  lyricsFailed,
  lyricsTrackKey,
  lyricsTrackId,
};

function normalizeProviders(raw: unknown): LyricsProvider[] {
  if (!Array.isArray(raw)) return [];
  const out: LyricsProvider[] = [];
  raw.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object') return;
    const item = entry as Record<string, unknown>;
    const id = String(item.id ?? '').trim();
    if (!id) return;
    out.push({
      id,
      label: String(item.label ?? id),
      kind: typeof item.kind === 'string' ? item.kind : undefined,
      description: typeof item.description === 'string' ? item.description : undefined,
      enabled: item.enabled !== false,
      priority: Number.isFinite(Number(item.priority)) ? Number(item.priority) : index + 1,
    });
  });
  return out;
}

let lyricsSettingsSaveSeq = 0;

function applySettingsMeta(payload: LyricsSettingsPayload | null): void {
  if (Array.isArray(payload?.providers)) setLyricsProviders(normalizeProviders(payload.providers));
  if (payload?.stats && typeof payload.stats === 'object') setLyricsStats(payload.stats);
}

function applySettingsPayload(payload: LyricsSettingsPayload | null, base: LyricsUiSettings): LyricsUiSettings {
  if (payload?.settings) {
    const next = normalizeLyricsSettings(payload.settings, base);
    setLyricsSettings(next);
    persistLocalSettings(next);
  }
  applySettingsMeta(payload);
  return lyricsSettings();
}

/** Server settings are authoritative; local copy drives the UI when the server is unreachable. */
export async function loadLyricsSettings(force = false): Promise<LyricsSettingsPayload | null> {
  if (lyricsSettingsLoaded() && !force) return null;
  const seq = lyricsSettingsSaveSeq;
  try {
    const payload = await fetchLyricsSettings();
    if (seq === lyricsSettingsSaveSeq) applySettingsPayload(payload, lyricsSettings());
    else applySettingsMeta(payload);
    return payload;
  } catch {
    return null;
  } finally {
    setLyricsSettingsLoaded(true);
  }
}

export async function saveLyricsSettingsPatch(
  patch: Partial<LyricsUiSettings>,
  opts: { silent?: boolean; errorMessage?: string } = {},
): Promise<LyricsSettingsPayload | null> {
  const seq = ++lyricsSettingsSaveSeq;
  const optimistic = normalizeLyricsSettings({ ...lyricsSettings(), ...patch });
  setLyricsSettings(optimistic);
  persistLocalSettings(optimistic);
  try {
    const payload = await postLyricsSettings(patch as Record<string, unknown>);
    // A newer change is already in flight; its response will carry the latest settings.
    if (seq === lyricsSettingsSaveSeq) applySettingsPayload(payload, optimistic);
    else applySettingsMeta(payload);
    return payload;
  } catch {
    if (!opts.silent) toast(opts.errorMessage || 'Saved on this device - lyrics server sync unavailable');
    return null;
  }
}

/** Optimistic local-only change for sliders while dragging; call saveLyricsSettingsPatch on release. */
export function previewLyricsSettings(patch: Partial<LyricsUiSettings>): void {
  const next = normalizeLyricsSettings({ ...lyricsSettings(), ...patch });
  setLyricsSettings(next);
}

export function getLyricsSettingsSnapshot(): LyricsUiSettings {
  return lyricsSettings();
}

// ---- Active track lyrics ---------------------------------------------------

let lyricsReqSeq = 0;

function seedServerOffset(trackKey: string, data: LyricsResult): void {
  const serverOffset = Number(data.offsetMs);
  if (!trackKey || !Number.isFinite(serverOffset) || serverOffset === 0) return;
  const map = offsetMap();
  if (Object.prototype.hasOwnProperty.call(map, trackKey)) return;
  const next = { ...map, [trackKey]: clampLyricsOffsetMs(serverOffset) };
  setOffsetMap(next);
  persistOffsetMap(next);
}

function applyLoadedLyrics(track: Track, data: LyricsResult, fallbackKey: string): void {
  const key = data.trackKey || fallbackKey;
  setLyricsTrackKey(key);
  setLyricsData(data);
  seedServerOffset(key, data);
  void track;
}

createRoot(() => {
  void loadLyricsSettings();

  createEffect(() => {
    const track = player.currentTrack();
    const radio = player.mode() === 'radio';
    const seq = ++lyricsReqSeq;

    if (!track || radio) {
      setLyricsData(null);
      setLyricsTrackKey('');
      setLyricsTrackId('');
      setLyricsLoading(false);
      setLyricsFailed(false);
      return;
    }

    const fallbackKey = fallbackTrackKey(track);
    setLyricsTrackId(track.id);
    setLyricsFailed(false);

    const cached = getCachedLyrics(track);
    if (cached) {
      applyLoadedLyrics(track, cached, fallbackKey);
      setLyricsLoading(false);
      return;
    }

    setLyricsData(null);
    setLyricsTrackKey(fallbackKey);
    setLyricsLoading(true);

    loadLyrics(track)
      .then((data) => {
        if (seq !== lyricsReqSeq) return;
        applyLoadedLyrics(track, data, fallbackKey);
        setLyricsLoading(false);
      })
      .catch(() => {
        if (seq !== lyricsReqSeq) return;
        setLyricsLoading(false);
        setLyricsFailed(true);
      });
  });
});

/** Manual refresh / retry for the current track (bypasses the in-memory client cache). */
export async function refreshLyrics(force = true): Promise<void> {
  const track = player.currentTrack();
  if (!track || player.mode() === 'radio') return;
  const seq = ++lyricsReqSeq;
  const fallbackKey = fallbackTrackKey(track);
  setLyricsLoading(true);
  setLyricsFailed(false);
  if (force) clearLyricsCacheEntry(track);
  try {
    const data = await loadLyrics(track, force);
    if (seq !== lyricsReqSeq) return;
    applyLoadedLyrics(track, data, fallbackKey);
    setLyricsLoading(false);
  } catch {
    if (seq !== lyricsReqSeq) return;
    setLyricsLoading(false);
    setLyricsFailed(true);
  }
}

const lyricsLines = createMemo<LyricLine[]>(() => buildLyricsLines(lyricsData()));
const lyricsPlainLines = createMemo<string[]>(() => parsePlainLyrics(lyricsData()?.plainLyrics));
const hasSyncedLyrics = createMemo(() => lyricsLines().length > 0);
const currentHasLyrics = createMemo(() => hasSyncedLyrics() || lyricsPlainLines().length > 0);

const activeTrackKey = createMemo(() => lyricsTrackKey() || fallbackTrackKey(player.currentTrack()));

const hasTrackOverride = createMemo(() => {
  const key = activeTrackKey();
  if (!key) return false;
  const map = offsetMap();
  if (!Object.prototype.hasOwnProperty.call(map, key)) return false;
  return Number.isFinite(Number(map[key]));
});

const globalOffsetMs = createMemo(() => clampLyricsOffsetMs(lyricsSettings().global_offset_ms));

const effectiveOffsetMs = createMemo(() => {
  if (player.mode() === 'radio') return 0;
  const key = activeTrackKey();
  if (!key) return 0;
  const map = offsetMap();
  if (Object.prototype.hasOwnProperty.call(map, key)) return clampLyricsOffsetMs(map[key]);
  return globalOffsetMs();
});

const activeLyricTime = createMemo(() => player.currentTime() - effectiveOffsetMs() / 1000);

const activeLyricIndex = createMemo(() => {
  if (player.mode() !== 'track' || !hasSyncedLyrics()) return -1;
  return findActiveLyricIndex(lyricsLines(), activeLyricTime());
});

const activeLine = createMemo<LyricLine | null>(() => {
  const lines = lyricsLines();
  const idx = activeLyricIndex();
  return idx >= 0 && idx < lines.length ? lines[idx] : null;
});

const activeWordIndex = createMemo(() => findActiveWordIndex(activeLine(), activeLyricTime()));

/** Single line for the mini player / "line in player" surfaces. */
const activeLineText = createMemo(() => {
  if (player.mode() !== 'track' || !lyricsData()) return '';
  const lines = lyricsLines();
  if (lines.length) {
    const idx = activeLyricIndex();
    if (idx >= 0 && lines[idx]) return lines[idx].text;
    return `♪ ${lines[0].text}`;
  }
  if (lyricsPlainLines().length) return 'Lyrics available · Tap to view';
  return '';
});

export {
  lyricsLines,
  lyricsPlainLines,
  hasSyncedLyrics,
  currentHasLyrics,
  activeTrackKey,
  hasTrackOverride,
  globalOffsetMs,
  effectiveOffsetMs,
  activeLyricTime,
  activeLyricIndex,
  activeLine,
  activeWordIndex,
  activeLineText,
};

export function hasLocalOffsetOverride(trackKey: string): boolean {
  if (!trackKey) return false;
  return Object.prototype.hasOwnProperty.call(offsetMap(), trackKey);
}

function syncTrackOffset(track: Track, key: string, sentMs: number): void {
  const payload = {
    trackKey: key,
    title: cleanTitleForLyrics(track.title),
    artist: cleanTitleForLyrics(track.artist),
    offsetMs: sentMs,
  };
  postLyricsOffset(payload)
    .then((saved) => {
      const serverOffset = Number(saved?.offsetMs);
      if (!Number.isFinite(serverOffset)) return;
      const latest = { ...offsetMap() };
      // A newer local nudge may have landed while this request was in flight.
      if (latest[key] !== sentMs) return;
      latest[key] = clampLyricsOffsetMs(serverOffset);
      setOffsetMap(latest);
      persistOffsetMap(latest);
    })
    .catch(() => {
      // Local override still drives timing; sync retries on the next adjustment.
    });
}

/** Saves a per-track offset override (positive = lyrics appear later). */
export function setTrackOffsetMs(value: number, opts: { sync?: boolean } = {}): void {
  const track = player.currentTrack();
  if (!track || player.mode() === 'radio') return;
  const key = activeTrackKey();
  if (!key) return;
  const next = clampLyricsOffsetMs(value);
  const map = { ...offsetMap(), [key]: next };
  setOffsetMap(map);
  persistOffsetMap(map);
  if (opts.sync !== false) syncTrackOffset(track, key, next);
}

export function adjustTrackOffset(deltaMs: number): void {
  setTrackOffsetMs(effectiveOffsetMs() + deltaMs);
}

/** Reset the song's own timing override to zero (still saved as an explicit override). */
export function resetTrackOffset(): void {
  if (effectiveOffsetMs() === 0 && hasTrackOverride()) return;
  setTrackOffsetMs(0);
}

// ---- Provider priority / toggles ------------------------------------------

function sortProviders(list: LyricsProvider[]): LyricsProvider[] {
  return list.slice().sort((a, b) => (Number(a.priority) || 0) - (Number(b.priority) || 0));
}

export async function moveLyricsProvider(id: string, direction: 'up' | 'down'): Promise<void> {
  const ordered = sortProviders(lyricsProviders());
  const idx = ordered.findIndex((p) => p.id === id);
  if (idx < 0) return;
  const swap = direction === 'up' ? idx - 1 : idx + 1;
  if (swap < 0 || swap >= ordered.length) return;
  const prev = lyricsProviders().map((p) => ({ ...p }));
  const next = ordered.slice();
  [next[idx], next[swap]] = [next[swap], next[idx]];
  const ids = next.map((p) => p.id);
  const seq = lyricsSettingsSaveSeq;
  setLyricsProviders(next.map((p, i) => ({ ...p, priority: i + 1 })));
  try {
    const payload = await postLyricsSettings({ provider_order: ids });
    if (Array.isArray(payload?.providers)) setLyricsProviders(normalizeProviders(payload.providers));
    if (payload?.settings && seq === lyricsSettingsSaveSeq) applySettingsPayload(payload, lyricsSettings());
  } catch {
    setLyricsProviders(prev);
    toast('Could not change lyrics source priority');
  }
}

export async function toggleLyricsProvider(id: string): Promise<void> {
  const list = lyricsProviders();
  const prov = list.find((p) => p.id === id);
  if (!prov) return;
  const nextEnabled = !prov.enabled;
  if (!nextEnabled && list.filter((p) => p.enabled).length <= 1) {
    toast('Keep at least one lyrics source enabled');
    return;
  }
  const prev = list.map((p) => ({ ...p }));
  const seq = lyricsSettingsSaveSeq;
  setLyricsProviders(list.map((p) => (p.id === id ? { ...p, enabled: nextEnabled } : p)));
  try {
    const payload = await postLyricsSettings({ provider_enabled: { [id]: nextEnabled } });
    if (Array.isArray(payload?.providers)) setLyricsProviders(normalizeProviders(payload.providers));
    if (payload?.settings && seq === lyricsSettingsSaveSeq) applySettingsPayload(payload, lyricsSettings());
  } catch {
    setLyricsProviders(prev);
    toast('Could not update lyrics source');
  }
}

export function sortedLyricsProviders(): LyricsProvider[] {
  return sortProviders(lyricsProviders());
}
