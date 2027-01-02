import { createSignal } from 'solid-js';
import type { PlayerUiSettings } from '../types';
import { readJson, writeJson } from '../lib/storage';

export const PLAYER_UI_KEY = 'songbuddy_player_ui_settings_v1';

export const PLAYER_UI_DEFAULTS: PlayerUiSettings = {
  coverStyle: 'card',
  coverFade: 'medium',
  wholeCover: false,
  albumArtBesideLyrics: false,
  miniPlayer: 'full',
  autoHideControls: false,
  autoHideDelay: 5000,
};

export function normalizePlayerUiSettings(raw: unknown): PlayerUiSettings {
  const out: PlayerUiSettings = { ...PLAYER_UI_DEFAULTS };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const src = raw as Record<string, unknown>;
  if (src.coverStyle === 'card' || src.coverStyle === 'full') out.coverStyle = src.coverStyle;
  if (src.coverFade === 'short' || src.coverFade === 'medium' || src.coverFade === 'long') out.coverFade = src.coverFade;
  if (typeof src.wholeCover === 'boolean') out.wholeCover = src.wholeCover;
  if (typeof src.albumArtBesideLyrics === 'boolean') out.albumArtBesideLyrics = src.albumArtBesideLyrics;
  if (src.miniPlayer === 'full' || src.miniPlayer === 'compact') out.miniPlayer = src.miniPlayer;
  if (typeof src.autoHideControls === 'boolean') out.autoHideControls = src.autoHideControls;
  const delay = Number(src.autoHideDelay);
  if (src.autoHideDelay !== undefined && Number.isFinite(delay)) {
    out.autoHideDelay = Math.max(400, Math.min(60000, Math.round(delay)));
  }
  return out;
}

function loadPlayerUiSettings(): PlayerUiSettings {
  return normalizePlayerUiSettings(readJson<Partial<PlayerUiSettings>>(PLAYER_UI_KEY, {}));
}

const [playerUiSettings, setPlayerUiSettings] = createSignal<PlayerUiSettings>(loadPlayerUiSettings());

export { playerUiSettings };

export function updatePlayerUiSettings(patch: Partial<PlayerUiSettings>): PlayerUiSettings {
  const next = normalizePlayerUiSettings({ ...playerUiSettings(), ...patch });
  setPlayerUiSettings(next);
  writeJson(PLAYER_UI_KEY, next);
  return next;
}

export function resetPlayerUiSettings(): void {
  const next: PlayerUiSettings = { ...PLAYER_UI_DEFAULTS };
  setPlayerUiSettings(next);
  writeJson(PLAYER_UI_KEY, next);
}
