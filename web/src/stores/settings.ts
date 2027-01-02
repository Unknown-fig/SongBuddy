import { createSignal } from 'solid-js';
import type { AccentChoice, AppSettings, Quality, ThemeMode } from '../types';
import { readJson, writeJson } from '../lib/storage';
import { clamp } from '../lib/format';

const SETTINGS_KEY = 'songbuddy_v2_settings';

const DEFAULTS: AppSettings = {
  theme: 'light',
  accent: 'indigo',
  quality: 'high',
  autoplayMix: true,
  lyricsOffset: 0,
  lyricsScale: 1,
};

const THEMES: ThemeMode[] = ['dark', 'light', 'system'];
const ACCENTS: AccentChoice[] = ['artwork', 'indigo', 'ember', 'tide', 'citrus', 'berry'];
const QUALITIES: Quality[] = ['high', 'auto', 'low'];

function loadSettings(): AppSettings {
  const raw = readJson<Partial<AppSettings>>(SETTINGS_KEY, {});
  const theme = THEMES.includes(raw.theme as ThemeMode) ? (raw.theme as ThemeMode) : DEFAULTS.theme;
  const accent = ACCENTS.includes(raw.accent as AccentChoice) ? (raw.accent as AccentChoice) : DEFAULTS.accent;
  const quality = QUALITIES.includes(raw.quality as Quality) ? (raw.quality as Quality) : DEFAULTS.quality;
  const offsetRaw = Number(raw.lyricsOffset);
  const scaleRaw = Number(raw.lyricsScale);
  return {
    theme,
    accent,
    quality,
    autoplayMix: typeof raw.autoplayMix === 'boolean' ? raw.autoplayMix : DEFAULTS.autoplayMix,
    lyricsOffset: Number.isFinite(offsetRaw) ? clamp(offsetRaw, -15, 15) : DEFAULTS.lyricsOffset,
    lyricsScale: Number.isFinite(scaleRaw) ? clamp(scaleRaw, 0.8, 1.4) : DEFAULTS.lyricsScale,
  };
}

const [settings, setSettings] = createSignal<AppSettings>(loadSettings());

export { settings };

export function updateSettings(patch: Partial<AppSettings>): void {
  setSettings((prev) => {
    const next: AppSettings = { ...prev, ...patch };
    next.lyricsOffset = clamp(Math.round(next.lyricsOffset * 10) / 10, -15, 15);
    next.lyricsScale = clamp(Math.round(next.lyricsScale * 100) / 100, 0.8, 1.4);
    writeJson(SETTINGS_KEY, next);
    return next;
  });
}
