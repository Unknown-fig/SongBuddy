export interface Track {
  id: string;
  title: string;
  artist: string;
  album?: string;
  duration?: number;
  duration_formatted?: string;
  thumbnail?: string;
  /** Only present on live-radio pseudo tracks. */
  streamUrl?: string;
  /** Annotated by the server on search results from the lyrics cache. */
  hasSyncedLyrics?: boolean;
  /** "word" | "synced" | "plain" | null when lyrics are not cached yet. */
  lyricsStatus?: string | null;
}

export interface Station {
  id: string;
  name: string;
  url: string;
  favicon?: string;
  tags: string[];
  country?: string;
  codec?: string;
  bitrate?: number;
  homepage?: string;
}

export interface Playlist {
  id: string;
  name: string;
  tracks: Track[];
  trackCount: number;
  createdAt: string;
  type?: string;
  cover?: string;
}

export interface LyricWord {
  time: number;
  text: string;
}

export interface LyricLine {
  time: number;
  text: string;
  words?: LyricWord[];
  agent?: string;
  agentLabel?: string;
  agentType?: string;
  structure?: string;
  background?: boolean;
  key?: string;
  translation?: string;
  transliteration?: string;
  translationLang?: string;
  transliterationLang?: string;
  language?: string;
}

export interface LyricAgent {
  id: string;
  label: string;
  type: string;
}

export interface LyricsResult {
  syncedLyrics?: string | null;
  plainLyrics?: string | null;
  lines?: LyricLine[];
  trackKey?: string;
  offsetMs?: number;
  title?: string;
  artist?: string;
  duration?: number;
  provider?: string | null;
  format?: string | null;
  hasWordSync?: boolean;
  wordSynced?: boolean;
  instrumental?: boolean;
  timingMode?: string;
  providersTried?: string[];
  cached?: boolean;
  language?: string;
  translationLang?: string;
  transliterationLang?: string;
  agents?: LyricAgent[];
  hasMultiPerson?: boolean;
  hasTranslation?: boolean;
  hasTransliteration?: boolean;
}

export type LyricsTimingMode = 'best_timing' | 'provider_order';

export interface LyricsUiSettings {
  font_scale: number;
  timing_mode: LyricsTimingMode;
  keep_screen_on: boolean;
  line_in_player: boolean;
  global_offset_ms: number;
  multi_person: boolean;
  show_translation: boolean;
  show_transliteration: boolean;
}

export interface LyricsProvider {
  id: string;
  label: string;
  kind?: string;
  description?: string;
  enabled: boolean;
  priority: number;
}

export interface LyricsStats {
  cachedTracks?: number;
  wordSyncedTracks?: number;
  customOffsets?: number;
  ftsEnabled?: boolean;
}

export interface LyricsSettingsPayload {
  settings?: Partial<LyricsUiSettings> & {
    provider_order?: string[];
    provider_enabled?: Record<string, boolean>;
  };
  providers?: LyricsProvider[];
  stats?: LyricsStats;
}

export interface LyricsSearchResult {
  trackKey: string;
  title: string;
  artist: string;
  provider?: string;
  hasWordSync?: boolean;
  format?: string;
  snippet?: string;
}

export interface LinkResolveResult {
  ok: boolean;
  platform: string;
  platformLabel?: string;
  kind?: string;
  url: string;
  title?: string;
  artist?: string;
  thumbnail?: string;
  query?: string;
  track?: Track | null;
  message?: string;
}

export interface PlayerUiSettings {
  coverStyle: 'card' | 'full';
  coverFade: 'short' | 'medium' | 'long';
  wholeCover: boolean;
  albumArtBesideLyrics: boolean;
  miniPlayer: 'full' | 'compact';
  autoHideControls: boolean;
  autoHideDelay: number;
}

export type Quality = 'high' | 'auto' | 'low';
export type ThemeMode = 'dark' | 'light' | 'system';
export type AccentChoice = 'artwork' | 'indigo' | 'ember' | 'tide' | 'citrus' | 'berry';
export type RepeatMode = 'off' | 'all' | 'one';
export type PlaybackMode = 'track' | 'radio';
export type SleepMode = 'off' | 'minutes' | 'end';
export type ViewName = 'home' | 'search' | 'library' | 'playlist' | 'radio' | 'settings';
export type NotifyState = 'off' | 'requesting' | 'granted' | 'denied' | 'unsupported';

export interface AppSettings {
  theme: ThemeMode;
  accent: AccentChoice;
  quality: Quality;
  autoplayMix: boolean;
  lyricsOffset: number;
  lyricsScale: number;
}

export interface ToastItem {
  id: number;
  message: string;
  tone: 'default' | 'error' | 'success';
  actionLabel?: string;
  onAction?: () => void;
}
