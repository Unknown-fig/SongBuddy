import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
  Switch,
  Match,
  type Component,
} from 'solid-js';
import { Dynamic } from 'solid-js/web';
import {
  Activity,
  ArrowLeft,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CirclePlay,
  CircleUser,
  Clock,
  CloudMoon,
  Database,
  Download,
  ExternalLink,
  Gauge,
  HardDrive,
  Heart,
  Info,
  Keyboard,
  Languages,
  LayoutGrid,
  ListMusic,
  LoaderCircle,
  MicVocal,
  Monitor,
  Moon,
  Palette,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Server,
  Sparkles,
  Sun,
  Timer,
  Trash2,
  Wifi,
  WifiOff,
  X,
} from 'lucide-solid';
import type { AccentChoice, Quality, ThemeMode } from '../types';
import {
  getApiBase,
  HOSTED_BACKEND_URL,
  setApiBase,
  testServerConnection,
  type ConnectionResult,
} from '../lib/api';
import { ACCENT_PRESETS } from '../lib/colors';
import { readJson, readText, writeJson } from '../lib/storage';
import Artwork from '../components/Artwork';
import BrandMark from '../components/BrandMark';
import EditProfileDialog from '../components/EditProfileDialog';
import ProfileBadges from '../components/ProfileBadges';
import ProfileHero from '../components/ProfileHero';
import {
  clearHistory,
  historyTracks,
  likedTracks,
  playlists,
} from '../stores/library';
import {
  effectiveOffsetMs,
  formatLyricsOffset,
  hasTrackOverride,
  loadLyricsSettings,
  lyricsProviders,
  lyricsSettings,
  lyricsSettingsLoaded,
  lyricsStats,
  moveLyricsProvider,
  previewLyricsSettings,
  resetTrackOffset,
  saveLyricsSettingsPatch,
  setTrackOffsetMs,
  sortedLyricsProviders,
  toggleLyricsProvider,
} from '../stores/lyrics';
import {
  replayOnboarding,
  replayWelcome,
} from '../stores/onboarding';
import { player } from '../stores/player';
import {
  playerUiSettings,
  resetPlayerUiSettings,
  updatePlayerUiSettings,
} from '../stores/playerPrefs';
import { settings, updateSettings } from '../stores/settings';
import {
  profileIdentity,
  profileSummary,
  type LocalProfile,
} from '../stores/profile';
import {
  clearSettingsRequest,
  consumeSettingsRequest,
  navigate,
  openSearch,
  openSleepSheet,
  toast,
  ui,
} from '../stores/ui';

interface Option<T extends string> {
  id: T;
  label: string;
  desc: string;
  icon: Component<{ size?: number | string }>;
}

const THEME_OPTIONS: Option<ThemeMode>[] = [
  { id: 'dark', label: 'Dark', desc: 'Ink and warm bone', icon: Moon },
  { id: 'light', label: 'Light', desc: 'Soft indigo daylight', icon: Sun },
  { id: 'system', label: 'System', desc: 'Follow this device', icon: Monitor },
];

const QUALITY_OPTIONS: Option<Quality>[] = [
  { id: 'high', label: 'High', desc: 'Best available stream for the fullest sound.', icon: Sparkles },
  { id: 'auto', label: 'Auto', desc: 'Balances quality with data use as you listen.', icon: Gauge },
  { id: 'low', label: 'Low', desc: 'Lighter on mobile data and slow connections.', icon: CloudMoon },
];

const ACCENT_OPTIONS: Array<{ id: AccentChoice; label: string }> = [
  { id: 'artwork', label: 'Artwork' },
  ...Object.entries(ACCENT_PRESETS).map(([id, preset]) => ({ id: id as AccentChoice, label: preset.label })),
];

const AUTOHIDE_DELAYS = [
  { ms: 3000, label: '3s' },
  { ms: 5000, label: '5s' },
  { ms: 8000, label: '8s' },
  { ms: 15000, label: '15s' },
];

function rgbTriple(rgb: [number, number, number]): string {
  return rgb.join(', ');
}

// ---- Hub model --------------------------------------------------------------

type HubScreen = 'home' | 'appearance' | 'layout' | 'player' | 'playback' | 'lyrics' | 'search' | 'about' | 'account';
type LyricsHubTab = 'reading' | 'sources' | 'language';

function normalizeLyricsHubTab(tab: unknown): LyricsHubTab {
  return tab === 'sources' || tab === 'language' ? tab : 'reading';
}
type HubIconKey = 'appearance' | 'layout' | 'player' | 'playback' | 'lyrics' | 'search' | 'about' | 'account';
type HubAction = 'favs' | 'export' | 'clearHistory' | 'updates' | 'classic' | 'welcome' | 'onboarding' | 'profileEdit';

const HUB_META: Record<HubScreen, { kicker: string; title: string }> = {
  home: { kicker: 'SongBuddy', title: 'Settings' },
  appearance: { kicker: 'Look & feel', title: 'Appearance' },
  layout: { kicker: 'Shape of the app', title: 'Layout' },
  player: { kicker: 'Now playing', title: 'Player' },
  playback: { kicker: 'Listening', title: 'Playback' },
  lyrics: { kicker: 'Every word', title: 'Lyrics' },
  search: { kicker: 'Find things', title: 'Search' },
  about: { kicker: 'The app', title: 'About' },
  account: { kicker: 'YOU', title: 'Profile' },
};

const HUB_ICONS: Record<HubIconKey, Component<{ size?: number | string }>> = {
  appearance: Palette,
  layout: LayoutGrid,
  player: CirclePlay,
  playback: Activity,
  lyrics: MicVocal,
  search: Search,
  about: Info,
  account: CircleUser,
};

interface HubIndexItem {
  label: string;
  sub: string;
  keywords: string;
  section: string;
  screen?: HubScreen;
  anchor?: string;
  tab?: LyricsHubTab;
  action?: HubAction;
  icon: HubIconKey;
}

const HUB_INDEX: HubIndexItem[] = [
  // Appearance
  {
    label: 'Appearance',
    sub: 'Theme, accent colour and artwork palette',
    keywords: 'theme color colour palette look style dark light system accent artwork',
    section: 'Appearance',
    screen: 'appearance',
    anchor: 'hub-appearance-theme',
    icon: 'appearance',
  },
  {
    label: 'Theme',
    sub: 'Dark, Light or follow this device',
    keywords: 'theme mode dark light system color colour appearance',
    section: 'Appearance',
    screen: 'appearance',
    anchor: 'hub-appearance-theme',
    icon: 'appearance',
  },
  {
    label: 'Accent colour',
    sub: 'Artwork palette or a fixed Indigo, Ember, Tide, Citrus or Berry accent',
    keywords: 'accent color colour palette artwork indigo ember tide citrus berry swatch',
    section: 'Appearance',
    screen: 'appearance',
    anchor: 'hub-appearance-accent',
    icon: 'appearance',
  },

  // Layout
  {
    label: 'Layout',
    sub: 'Mini-player style, lyrics artwork and player look',
    keywords: 'layout mini player mini-player compact full browse',
    section: 'Layout',
    screen: 'layout',
    icon: 'layout',
  },
  {
    label: 'Mini-player style',
    sub: 'Full or compact mini-player while browsing',
    keywords: 'mini player mini-player compact full browse bar dock',
    section: 'Layout',
    screen: 'layout',
    anchor: 'hub-layout-mini',
    icon: 'layout',
  },
  {
    label: 'Album art beside lyrics',
    sub: 'Show the cover next to the lines while reading lyrics',
    keywords: 'album art artwork cover lyrics beside layout',
    section: 'Layout',
    screen: 'layout',
    anchor: 'hub-layout-lyrics-art',
    icon: 'layout',
  },
  {
    label: 'Player look',
    sub: 'Cover style, fade and controls',
    keywords: 'player look cover fade full screen whole art auto-hide controls',
    section: 'Layout',
    screen: 'player',
    anchor: 'hub-layout-player-link',
    icon: 'layout',
  },

  // Player
  {
    label: 'Player',
    sub: 'Cover style, fade, mini-player and auto-hide controls',
    keywords: 'player look cover style fade mini-player auto-hide controls',
    section: 'Player',
    screen: 'player',
    icon: 'player',
  },
  {
    label: 'Cover style',
    sub: 'Card artwork or a full screen cover that fades into the page',
    keywords: 'cover style card full screen artwork album art',
    section: 'Player',
    screen: 'player',
    anchor: 'hub-cover-style',
    icon: 'player',
  },
  {
    label: 'Fade into the page',
    sub: 'Short, medium or long full screen cover fade',
    keywords: 'fade cover full screen short medium long gradient',
    section: 'Player',
    screen: 'player',
    anchor: 'hub-fade-row',
    icon: 'player',
  },
  {
    label: 'Keep the whole cover',
    sub: 'Keep the sides of a full screen cover',
    keywords: 'whole cover full screen sides artwork',
    section: 'Player',
    screen: 'player',
    anchor: 'hub-whole-cover',
    icon: 'player',
  },
  {
    label: 'Hide controls automatically',
    sub: 'Auto-hide playback controls while a song plays',
    keywords: 'auto-hide autohide controls hide fade away immersive',
    section: 'Player',
    screen: 'player',
    anchor: 'hub-autohide',
    icon: 'player',
  },
  {
    label: 'Auto-hide delay',
    sub: 'How long controls wait before fading away',
    keywords: 'auto-hide autohide delay timer seconds controls player',
    section: 'Player',
    screen: 'player',
    anchor: 'hub-autohide-delay',
    icon: 'player',
  },

  // Playback
  {
    label: 'Playback',
    sub: 'AutoMix autoplay, streaming quality, sleep timer and shortcuts',
    keywords: 'playback automix autoplay quality streaming sleep timer shortcuts',
    section: 'Playback',
    screen: 'playback',
    icon: 'playback',
  },
  {
    label: 'AutoMix autoplay',
    sub: 'Keep similar songs playing when the queue runs out',
    keywords: 'automix autoplay mix radio queue similar songs continue',
    section: 'Playback',
    screen: 'playback',
    anchor: 'hub-automix',
    icon: 'playback',
  },
  {
    label: 'Streaming quality',
    sub: 'High, Auto or Low stream quality for the next song',
    keywords: 'quality streaming high auto low data stream audio',
    section: 'Playback',
    screen: 'playback',
    anchor: 'hub-quality',
    icon: 'playback',
  },
  {
    label: 'Sleep timer',
    sub: 'Pause playback after a set time or at the end of the track',
    keywords: 'sleep timer pause stop minutes end track bedtime',
    section: 'Playback',
    screen: 'playback',
    anchor: 'hub-sleep-timer',
    icon: 'playback',
  },
  {
    label: 'Keyboard shortcuts',
    sub: 'Space, slash, L, Q and Escape',
    keywords: 'keyboard shortcuts keys space search like queue escape',
    section: 'Playback',
    screen: 'playback',
    anchor: 'hub-shortcuts',
    icon: 'playback',
  },

  // Lyrics reading
  {
    label: 'Lyrics',
    sub: 'Text size, timing, screen-on and sources',
    keywords: 'lyrics text size font timing offset sync screen sources providers',
    section: 'Lyrics',
    screen: 'lyrics',
    tab: 'reading',
    icon: 'lyrics',
  },
  {
    label: 'Lyrics text size',
    sub: 'Scale the lines while reading lyrics',
    keywords: 'lyrics text size font scale bigger smaller zoom reading',
    section: 'Lyrics',
    screen: 'lyrics',
    anchor: 'hub-lyrics-text-size',
    tab: 'reading',
    icon: 'lyrics',
  },
  {
    label: 'Lyrics timing for this song',
    sub: 'Show synced lyrics later or earlier for the current song',
    keywords: 'lyrics timing offset sync delay late early current song',
    section: 'Lyrics',
    screen: 'lyrics',
    anchor: 'hub-lyrics-timing',
    tab: 'reading',
    icon: 'lyrics',
  },
  {
    label: 'Default lyrics timing for all songs',
    sub: 'Starting timing for songs with no adjustment of their own',
    keywords: 'lyrics timing default global offset sync all songs',
    section: 'Lyrics',
    screen: 'lyrics',
    anchor: 'hub-lyrics-global',
    tab: 'reading',
    icon: 'lyrics',
  },
  {
    label: 'Lyric line in player',
    sub: 'Show the current line under the title',
    keywords: 'lyrics line player title under now playing mini-player',
    section: 'Lyrics',
    screen: 'lyrics',
    anchor: 'hub-lyrics-line-in-player',
    tab: 'reading',
    icon: 'lyrics',
  },
  {
    label: 'Keep screen on while viewing lyrics',
    sub: 'Also while the song is paused',
    keywords: 'lyrics keep screen on awake reading',
    section: 'Lyrics',
    screen: 'lyrics',
    anchor: 'hub-lyrics-keep-screen',
    tab: 'reading',
    icon: 'lyrics',
  },

  // Lyrics sources
  {
    label: 'Best timing first',
    sub: 'Timing mode: best timing from any provider or provider order',
    keywords: 'lyrics timing mode best first provider order sources priority',
    section: 'Lyrics',
    screen: 'lyrics',
    anchor: 'hub-lyrics-best-timing',
    tab: 'sources',
    icon: 'lyrics',
  },
  {
    label: 'Lyrics sources',
    sub: 'Reorder or disable lyrics sources',
    keywords: 'lyrics providers sources priority order enable disable lrclib lyricsplus lrc red',
    section: 'Lyrics',
    screen: 'lyrics',
    anchor: 'hub-lyrics-providers',
    tab: 'sources',
    icon: 'lyrics',
  },

  // Lyrics language
  {
    label: 'Lyrics language and speakers',
    sub: 'Speaker labels, translation and romanization',
    keywords: 'lyrics language speakers multi person duet translation transliteration romanization',
    section: 'Lyrics',
    screen: 'lyrics',
    tab: 'language',
    icon: 'lyrics',
  },
  {
    label: 'Multiple singers',
    sub: 'Label each line with who sings it when a song has more than one voice',
    keywords: 'lyrics speakers multiple singers duet vocal group label',
    section: 'Lyrics',
    screen: 'lyrics',
    anchor: 'hub-lyrics-multi-person',
    tab: 'language',
    icon: 'lyrics',
  },
  {
    label: 'Show translation',
    sub: 'Show translated lines when the lyrics source provides them',
    keywords: 'lyrics translation translated language english subtitle',
    section: 'Lyrics',
    screen: 'lyrics',
    anchor: 'hub-lyrics-translation',
    tab: 'language',
    icon: 'lyrics',
  },
  {
    label: 'Show transliteration',
    sub: 'Show romanized lines when the lyrics source provides them',
    keywords: 'lyrics transliteration romanization romanized pronunciation language',
    section: 'Lyrics',
    screen: 'lyrics',
    anchor: 'hub-lyrics-transliteration',
    tab: 'language',
    icon: 'lyrics',
  },

  // Search
  {
    label: 'Search',
    sub: 'Recent searches and what stays on this device',
    keywords: 'search recent history cache storage clear',
    section: 'Search',
    screen: 'search',
    icon: 'search',
  },
  {
    label: 'Recent searches',
    sub: 'Clear searches kept on this device',
    keywords: 'recent searches history clear reset queries',
    section: 'Search',
    screen: 'search',
    anchor: 'hub-recent-searches',
    icon: 'search',
  },
  {
    label: 'Device storage note',
    sub: 'What SongBuddy keeps and what stays in memory only',
    keywords: 'search storage cache privacy history device note',
    section: 'Search',
    screen: 'search',
    anchor: 'hub-search-note',
    icon: 'search',
  },

  // About
  {
    label: 'About SongBuddy',
    sub: 'Version, build, platform and server status',
    keywords: 'about version build platform app info update server',
    section: 'About',
    screen: 'about',
    anchor: 'hub-about-info',
    icon: 'about',
  },

  // Profile
  {
    label: 'Set up your profile',
    sub: 'Name, photo, listening ring and first steps',
    keywords: 'profile set up name photo avatar ring edit listening steps badges streak',
    section: 'Profile',
    screen: 'account',
    anchor: 'prof-name',
    icon: 'account',
  },
  {
    label: 'Edit profile',
    sub: 'Change your name or profile photo',
    keywords: 'edit profile name photo avatar picture change',
    section: 'Profile',
    action: 'profileEdit',
    icon: 'account',
  },
  {
    label: 'Your first steps',
    sub: 'Listening time, songs, artists, days and streaks',
    keywords: 'first steps badges achievements listening time songs played artists days streak profile stats',
    section: 'Profile',
    screen: 'account',
    anchor: 'prof-steps-title',
    icon: 'account',
  },

  // Account & device
  {
    label: 'My Favourites',
    sub: 'Open your liked songs',
    keywords: 'my favourites favourites favorites liked saved songs heart library',
    section: 'Account & device',
    action: 'favs',
    icon: 'account',
  },
  {
    label: 'Export Library',
    sub: 'Download playlists, favourites and history as JSON',
    keywords: 'export library backup download json playlists favourites',
    section: 'Account & device',
    action: 'export',
    icon: 'account',
  },
  {
    label: 'Clear listening history',
    sub: 'Forget recently played songs on this device',
    keywords: 'clear listening history recent played delete reset',
    section: 'Account & device',
    action: 'clearHistory',
    icon: 'account',
  },
  {
    label: 'Server Connection',
    sub: 'Choose the backend this device talks to',
    keywords: 'server connection backend url lan hosted api',
    section: 'Account & device',
    screen: 'account',
    anchor: 'hub-account-server',
    icon: 'account',
  },
  {
    label: 'Check for Updates',
    sub: 'See if a newer build is available',
    keywords: 'check updates update version upgrade',
    section: 'Account & device',
    action: 'updates',
    icon: 'account',
  },
  {
    label: 'Classic SongBuddy',
    sub: 'Open the original SongBuddy player',
    keywords: 'classic original legacy old version switch',
    section: 'Account & device',
    action: 'classic',
    icon: 'account',
  },

  // Account
  {
    label: 'Account & device',
    sub: 'Local profile, library stats and this device',
    keywords: 'account device guest local profile stats library',
    section: 'Account',
    screen: 'account',
    icon: 'account',
  },
  {
    label: 'Server Connection',
    sub: 'Choose the backend this device talks to',
    keywords: 'server connection backend url lan hosted api',
    section: 'Account',
    screen: 'account',
    anchor: 'hub-account-server',
    icon: 'account',
  },
  {
    label: 'Replay welcome',
    sub: 'Show the first-run welcome screen again',
    keywords: 'replay welcome intro first run start again',
    section: 'Account',
    action: 'welcome',
    icon: 'account',
  },
  {
    label: 'Replay onboarding',
    sub: 'Walk through the four SongBuddy tips again',
    keywords: 'replay onboarding tips tour walkthrough help',
    section: 'Account',
    action: 'onboarding',
    icon: 'account',
  },
  {
    label: 'Export Library',
    sub: 'Download playlists, favourites and history as JSON',
    keywords: 'export library backup download json playlists favourites',
    section: 'Account',
    action: 'export',
    icon: 'account',
  },
  {
    label: 'Clear listening history',
    sub: 'Forget recently played songs on this device',
    keywords: 'clear listening history recent played delete reset',
    section: 'Account',
    action: 'clearHistory',
    icon: 'account',
  },
];

const RECENTS_KEY = 'songbuddy_v2_recent_searches';
const RECENTS_LIMIT = 8;

function loadRecents(): string[] {
  const raw = readJson<unknown>(RECENTS_KEY, []);
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .slice(0, RECENTS_LIMIT);
}

function normalizeHubQueryText(value: unknown): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeHubRegExp(str: string): string {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function queryHubIndex(query: string): HubIndexItem[] {
  const normalized = normalizeHubQueryText(query);
  if (!normalized) return [];
  const tokens = normalized.split(' ').filter(Boolean);
  if (!tokens.length) return [];
  const scored: Array<{ item: HubIndexItem; score: number; index: number }> = [];
  HUB_INDEX.forEach((item, index) => {
    const label = normalizeHubQueryText(item.label);
    const sub = normalizeHubQueryText(item.sub || '');
    const keywords = normalizeHubQueryText(item.keywords || '');
    const section = normalizeHubQueryText(item.section || '');
    const haystack = `${label} ${sub} ${keywords} ${section}`;
    let score = 0;
    for (const token of tokens) {
      if (!haystack.includes(token)) return;
      if (label === token) score += 12;
      else if (label.startsWith(token)) score += 8;
      else if (label.includes(token)) score += 6;
      else if (sub.includes(token)) score += 3;
      else if (keywords.includes(token)) score += 2;
      else score += 1;
    }
    if (label === normalized) score += 20;
    else if (label.includes(normalized)) score += 10;
    scored.push({ item, score, index });
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((entry) => entry.item);
}

function highlightHubText(text: string, tokens: string[]): Array<{ text: string; mark: boolean }> {
  const raw = String(text || '');
  const list = tokens.filter(Boolean).slice().sort((a, b) => b.length - a.length);
  if (!list.length) return [{ text: raw, mark: false }];
  const re = new RegExp(`(${list.map(escapeHubRegExp).join('|')})`, 'gi');
  return raw
    .split(re)
    .map((part, index) => ({ text: part, mark: index % 2 === 1 }))
    .filter((part) => part.text.length > 0);
}

function Highlight(props: { text: string; tokens: string[] }) {
  const parts = () => highlightHubText(props.text, props.tokens);
  return (
    <For each={parts()}>
      {(part) => (
        <Show when={part.mark} fallback={<>{part.text}</>}>
          <mark>{part.text}</mark>
        </Show>
      )}
    </For>
  );
}

function detectPlatformLabel(): string {
  const w = window as unknown as {
    Capacitor?: { isNativePlatform?: () => boolean; getPlatform?: () => string };
    songBuddyApi?: { isCapacitor?: boolean; isElectron?: boolean };
    electronAPI?: { isElectron?: boolean };
  };
  const cap = w.Capacitor;
  if (w.songBuddyApi?.isCapacitor || (cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform())) {
    const plat = cap && typeof cap.getPlatform === 'function' ? String(cap.getPlatform() || '') : '';
    return plat === 'ios' ? 'iOS' : 'Android';
  }
  if (w.songBuddyApi?.isElectron || w.electronAPI?.isElectron) return 'Desktop';
  return 'Web';
}

const PLATFORM_LABEL = detectPlatformLabel();

export default function Settings() {
  // ---- Hub navigation state ------------------------------------------------
  const [screen, setScreen] = createSignal<HubScreen>('home');
  const [history, setHistory] = createSignal<HubScreen[]>([]);
  const [searchMode, setSearchMode] = createSignal(false);
  const [searchQuery, setSearchQuery] = createSignal('');
  const [searchReturn, setSearchReturn] = createSignal<HubScreen>('home');
  const [lyricsTab, setLyricsTab] = createSignal<LyricsHubTab>('reading');
  const [highlightId, setHighlightId] = createSignal<string | null>(null);
  const [recents, setRecents] = createSignal<string[]>([]);
  const [scaleDraft, setScaleDraft] = createSignal(lyricsSettings().font_scale);
  const [globalDraft, setGlobalDraft] = createSignal(lyricsSettings().global_offset_ms);
  const [editOpen, setEditOpen] = createSignal(false);

  let searchInputRef: HTMLInputElement | undefined;
  let highlightScrollTimer: number | undefined;
  let highlightClearTimer: number | undefined;
  let searchFocusTimer: number | undefined;

  // ---- Server connection form (unchanged behaviour from the old page) ------
  const [draft, setDraft] = createSignal(readText('songbuddy_api_url', ''));
  const [customSaved, setCustomSaved] = createSignal(Boolean(readText('songbuddy_api_url', '')));
  const [testing, setTesting] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [testResult, setTestResult] = createSignal<ConnectionResult | null>(null);

  const defaultDisplay = () => window.location.origin;
  const currentServerLabel = () => getApiBase() || defaultDisplay();

  const serverStatus = () => {
    const state = ui.serverOnline();
    if (state === true) return { label: 'Connected', tone: 'online' as const };
    if (state === false) return { label: 'Not reachable', tone: 'offline' as const };
    return { label: 'Checking…', tone: 'checking' as const };
  };

  const testConnection = async () => {
    if (testing()) return;
    setTesting(true);
    setTestResult(null);
    const result = await testServerConnection(draft());
    setTesting(false);
    setTestResult(result);
  };

  const saveServer = async (rawOverride?: string) => {
    if (saving()) return;
    const raw = rawOverride ?? draft();
    setSaving(true);
    setTestResult(null);
    let saved = '';
    try {
      saved = setApiBase(raw);
    } catch (err) {
      setSaving(false);
      toast(err instanceof Error ? err.message : 'That server address doesn’t look right.', { tone: 'error' });
      return;
    }

    const stored = readText('songbuddy_api_url', '');
    setDraft(stored);
    setCustomSaved(Boolean(stored));

    const result = await testServerConnection(saved);
    setSaving(false);
    setTestResult(result);
    ui.setServerOnline(result.ok);
    window.dispatchEvent(new CustomEvent('songbuddy:server-changed'));
    if (result.ok) {
      toast(
        stored ? `Connected to ${saved} · ${result.latency} ms` : `Using the default server · ${result.latency} ms`,
        { tone: 'success' },
      );
    } else {
      toast(
        stored
          ? 'Server saved, but it didn’t answer the health check. Double-check the address.'
          : 'Switched to the default server, but it isn’t answering right now.',
        { tone: 'error' },
      );
    }
  };

  const submitServer = (event: SubmitEvent) => {
    event.preventDefault();
    void saveServer();
  };

  // ---- Header copy ---------------------------------------------------------
  const headMeta = () => (searchMode() ? { kicker: 'Settings', title: 'Search' } : HUB_META[screen()]);

  // ---- Search helpers ------------------------------------------------------
  const searchTokens = createMemo(() => normalizeHubQueryText(searchQuery()).split(' ').filter(Boolean));

  const searchGroups = createMemo(() => {
    const results = queryHubIndex(searchQuery());
    const groups: Array<{ section: string; items: HubIndexItem[] }> = [];
    const groupIndex = new Map<string, number>();
    results.forEach((item) => {
      const section = item.section || 'Settings';
      if (!groupIndex.has(section)) {
        groupIndex.set(section, groups.length);
        groups.push({ section, items: [] });
      }
      groups[groupIndex.get(section) as number].items.push(item);
    });
    return groups;
  });

  const searchResultCount = createMemo(() =>
    searchGroups().reduce((total, group) => total + group.items.length, 0),
  );

  // ---- Player/settings helpers --------------------------------------------
  const prefs = playerUiSettings;
  const themeOption = () => THEME_OPTIONS.find((option) => option.id === settings().theme) || THEME_OPTIONS[0];
  const accentLabel = () => ACCENT_OPTIONS.find((option) => option.id === settings().accent)?.label || 'Artwork';
  const miniLabel = () => (prefs().miniPlayer === 'compact' ? 'Compact' : 'Full');
  const coverLabel = () => (prefs().coverStyle === 'full' ? 'Full-screen' : 'Card');
  const playerSummary = () =>
    `${coverLabel()} cover · Fade ${prefs().coverFade}${prefs().autoHideControls ? ' · Auto-hide' : ''}`;
  const layoutSummary = () =>
    `${miniLabel()} mini-player · ${prefs().albumArtBesideLyrics ? 'Art beside lyrics' : 'One-column lyrics'}`;
  const coverHint = () =>
    prefs().coverStyle === 'full'
      ? 'The cover sits edge to edge and melts into the page.'
      : 'A square, softly rounded card in the middle of the player.';
  const previewCopy = () =>
    prefs().coverStyle === 'full' && prefs().wholeCover
      ? 'The whole cover stays sharp while the controls sit on a deep gradient.'
      : coverHint();
  const fadeHint = () => {
    if (prefs().coverStyle !== 'full') return 'Available when the cover style is Full screen.';
    if (prefs().coverFade === 'short') return 'A quick fade that keeps the cover bold.';
    if (prefs().coverFade === 'long') return 'A slow fade that lets the artwork linger.';
    return 'A balanced fade between the cover and the page.';
  };
  const autohideHint = () =>
    prefs().autoHideControls
      ? `Controls fade after ${Math.round(prefs().autoHideDelay / 1000)} seconds of idle time. Tap anywhere to bring them back.`
      : 'Playback controls stay on screen the whole time.';
  const sleepValue = () => {
    if (player.sleepMode() === 'end') return 'End of track';
    if (!player.sleepEndsAt()) return 'Off';
    return player.sleepRemainingLabel() || 'Ending soon';
  };
  const recentsSummary = () => {
    const count = recents().length;
    if (!count) return 'No recent searches';
    return `${count} recent search${count === 1 ? '' : 'es'}`;
  };
  const globalPct = () => ((globalDraft() + 30000) / 60000) * 100;
  const trackTimingPct = () => ((effectiveOffsetMs() + 30000) / 60000) * 100;
  const scalePct = () => ((scaleDraft() - 70) / 130) * 100;
  const hasSong = () => Boolean(player.currentTrack()) && player.mode() !== 'radio';
  const activeSongTitle = () => player.currentTrack()?.title || '';
  const trackTimingNote = () => {
    if (hasTrackOverride()) return 'Saved for this song. Other songs keep their own timing or the global default.';
    const globalMs = lyricsSettings().global_offset_ms;
    if (globalMs !== 0) {
      return `Using the global default (${formatLyricsOffset(globalMs)}). Move the slider to save timing just for this song.`;
    }
    return 'Applies to this song only. Set a default for every song above.';
  };
  const sourcesStatsText = () => {
    const stats = lyricsStats();
    if (!stats) return '';
    const cached = Number(stats.cachedTracks) || 0;
    const word = Number(stats.wordSyncedTracks) || 0;
    const offsets = Number(stats.customOffsets) || 0;
    return [
      `${cached} song${cached === 1 ? '' : 's'} cached`,
      `${word} word-synced`,
      `${offsets} custom timing${offsets === 1 ? '' : 's'}`,
    ].join(' · ');
  };

  // ---- Lifecycle / navigation ---------------------------------------------
  function clearHighlightTimers() {
    if (highlightScrollTimer !== undefined) {
      window.clearTimeout(highlightScrollTimer);
      highlightScrollTimer = undefined;
    }
    if (highlightClearTimer !== undefined) {
      window.clearTimeout(highlightClearTimer);
      highlightClearTimer = undefined;
    }
  }

  function highlightAnchor(id?: string) {
    clearHighlightTimers();
    setHighlightId(null);
    if (!id) return;
    setHighlightId(id);
    highlightScrollTimer = window.setTimeout(() => {
      const el = document.getElementById(id);
      if (!el) return;
      const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      el.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' });
      const focusable = el as HTMLElement;
      if (focusable.matches('button, [href], input, select, textarea, [tabindex]')) {
        try {
          focusable.focus({ preventScroll: true });
        } catch {
          // Focus is best-effort.
        }
      }
    }, 90);
    highlightClearTimer = window.setTimeout(() => {
      setHighlightId(null);
      highlightClearTimer = undefined;
    }, 1700);
  }

  const hl = (id: string) => highlightId() === id;

  function onScreenEnter(target: HubScreen) {
    if (target === 'lyrics') {
      if (!lyricsSettingsLoaded()) void loadLyricsSettings();
      else if (sortedLyricsProviders().length === 0) void loadLyricsSettings(true);
    } else if (target === 'search') {
      setRecents(loadRecents());
    }
  }

  interface GoOptions {
    resetHistory?: boolean;
    fromBack?: boolean;
    tab?: LyricsHubTab;
    anchor?: string;
  }

  function go(target: HubScreen, opts: GoOptions = {}) {
    const prev = screen();
    const wasSearching = searchMode();
    if (opts.resetHistory) {
      setHistory([]);
    } else if (!opts.fromBack && !wasSearching && prev !== target) {
      setHistory((list) => [...list, prev]);
    }
    setSearchMode(false);
    setSearchQuery('');
    setHighlightId(null);
    if (opts.tab) setLyricsTab(normalizeLyricsHubTab(opts.tab));
    setScreen(target);
    window.scrollTo(0, 0);
    onScreenEnter(target);
    if (opts.anchor) highlightAnchor(opts.anchor);
  }

  function back() {
    if (searchMode()) {
      exitSearch(true);
      return;
    }
    const list = history();
    const prev = list.length ? list[list.length - 1] : 'home';
    setHistory(list.slice(0, -1));
    go(prev, { fromBack: true });
  }

  function openSearchMode() {
    setSearchReturn(screen());
    setSearchMode(true);
    setSearchQuery('');
    setHighlightId(null);
    window.clearTimeout(searchFocusTimer);
    searchFocusTimer = window.setTimeout(() => {
      searchInputRef?.focus();
      searchInputRef?.select();
    }, 40);
  }

  function exitSearch(restore = true) {
    window.clearTimeout(searchFocusTimer);
    setSearchMode(false);
    setSearchQuery('');
    if (restore) setScreen(searchReturn());
  }

  // ---- Actions -------------------------------------------------------------
  function handleProfileSaved(profile: LocalProfile) {
    setEditOpen(false);
    toast(profile.name ? `Profile saved — ${profile.name}` : 'Profile saved', { tone: 'success' });
  }

  function runAction(action: HubAction) {
    if (action === 'profileEdit') {
      setEditOpen(true);
      return;
    }
    if (action === 'favs') {
      navigate('library');
      return;
    }
    if (action === 'export') {
      const data = {
        app: 'SongBuddy',
        version: '2.0.0-preview',
        exportedAt: new Date().toISOString(),
        likedTracks: likedTracks(),
        playlists: playlists(),
        history: historyTracks(),
      };
      try {
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'songbuddy-library.json';
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        toast('Library exported as songbuddy-library.json', { tone: 'success' });
      } catch {
        toast('Could not export the library on this device.', { tone: 'error' });
      }
      return;
    }
    if (action === 'clearHistory') {
      if (historyTracks().length === 0) {
        toast('Listening history is already empty');
        return;
      }
      clearHistory();
      toast('Listening history cleared');
      return;
    }
    if (action === 'updates') {
      toast('You’re on the SongBuddy 2.0 preview. Updates arrive with the app.');
      return;
    }
    if (action === 'classic') {
      window.location.href = '../';
      return;
    }
    if (action === 'welcome') {
      replayWelcome();
      return;
    }
    if (action === 'onboarding') {
      replayOnboarding();
    }
  }

  function selectResult(item: HubIndexItem) {
    if (item.action) {
      exitSearch(false);
      runAction(item.action);
      return;
    }
    exitSearch(false);
    go(item.screen || 'home', { resetHistory: true, tab: item.tab, anchor: item.anchor });
  }

  function clearRecents() {
    writeJson(RECENTS_KEY, []);
    setRecents([]);
    toast('Recent searches cleared');
  }

  // ---- Lyrics handlers -----------------------------------------------------
  function resetScale() {
    setScaleDraft(100);
    void saveLyricsSettingsPatch({ font_scale: 100 }, { silent: true });
  }

  function resetGlobalOffset() {
    setGlobalDraft(0);
    void saveLyricsSettingsPatch({ global_offset_ms: 0 });
  }

  createEffect(() => {
    setScaleDraft(lyricsSettings().font_scale);
    setGlobalDraft(lyricsSettings().global_offset_ms);
  });

  // The sidebar profile chip asks Settings to open the profile screen.
  createEffect(() => {
    const request = consumeSettingsRequest();
    if (!request) return;
    clearSettingsRequest();
    setEditOpen(false);
    go(request.screen, { resetHistory: true });
  });

  onMount(() => {
    setRecents(loadRecents());
    onScreenEnter(screen());
  });

  onCleanup(() => {
    clearHighlightTimers();
    window.clearTimeout(searchFocusTimer);
  });

  return (
    <div
      class="screen settings-screen v2-hub"
      classList={{ 'is-searching': searchMode() }}
      data-hub-screen={screen()}
    >
      <header class="hub-head">
        <div class="hub-head-row">
          <Show when={!searchMode() && screen() !== 'home'}>
            <button type="button" class="hub-icon-btn hub-back" aria-label="Back" onClick={back}>
              <ArrowLeft size={19} />
            </button>
          </Show>
          <div class="hub-head-copy">
            <p class="hub-kicker">{headMeta().kicker}</p>
            <h1 class="hub-title">{headMeta().title}</h1>
          </div>
          <Show when={!searchMode()}>
            <button
              type="button"
              class="hub-icon-btn hub-search-toggle"
              aria-label="Search settings"
              title="Search settings"
              onClick={openSearchMode}
            >
              <Search size={18} />
            </button>
          </Show>
        </div>

        <Show when={searchMode()}>
          <div class="hub-searchbar" role="search">
            <Search size={17} class="hub-search-icon" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="search"
              class="hub-search-input"
              placeholder="Search settings and actions"
              aria-label="Search settings and actions"
              autocomplete="off"
              spellcheck={false}
              value={searchQuery()}
              onInput={(event) => setSearchQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  exitSearch(true);
                }
              }}
            />
            <Show when={searchQuery()}>
              <button
                type="button"
                class="hub-search-clear"
                aria-label="Clear search"
                onClick={() => {
                  setSearchQuery('');
                  searchInputRef?.focus();
                }}
              >
                <X size={15} />
              </button>
            </Show>
            <button type="button" class="hub-search-cancel" onClick={() => exitSearch(true)}>
              Cancel
            </button>
          </div>
        </Show>
      </header>

      <div class="hub-body">
        <Show
          when={searchMode()}
          fallback={
            <Switch>
              {/* ============================================================ HOME */}
              <Match when={screen() === 'home'}>
                <div class="hub-home">
                  <button type="button" class="hub-profile" onClick={() => go('account')}>
                    <span class="hub-profile-avatar" classList={{ 'has-photo': Boolean(profileIdentity().photo) }}>
                      <Show when={profileIdentity().photo} fallback={<BrandMark />}>
                        <img src={profileIdentity().photo} alt="" />
                      </Show>
                    </span>
                    <span class="hub-profile-copy">
                      <strong>{profileIdentity().heading}</strong>
                      <small>
                        {profileIdentity().hasProfile
                          ? 'Your listening profile and first steps'
                          : 'Local Only · Name, photo and first steps'}
                      </small>
                    </span>
                    <ChevronRight size={18} class="hub-chevron" aria-hidden="true" />
                  </button>

                  <button type="button" class="hub-hero" onClick={() => go('appearance')}>
                    <span class="hub-hero-copy">
                      <span class="hub-kicker">Appearance</span>
                      <strong class="hub-hero-title">{themeOption().label}</strong>
                      <span class="hub-hero-sub">
                        {themeOption().desc} · {accentLabel()} accent
                      </span>
                      <span class="hub-hero-link">
                        Change theme &amp; accent
                        <ChevronRight size={15} aria-hidden="true" />
                      </span>
                    </span>
                    <span class="hub-hero-art" aria-hidden="true">
                      <span class="hub-mock">
                        <span class="hub-mock-top">
                          <i />
                          <i />
                          <i />
                        </span>
                        <span class="hub-mock-cover">
                          <span class="hub-mock-disc" />
                        </span>
                        <span class="hub-mock-lines">
                          <i />
                          <i />
                        </span>
                        <span class="hub-mock-controls">
                          <i />
                          <i />
                          <i />
                        </span>
                      </span>
                    </span>
                  </button>

                  <div class="hub-grid">
                    <button type="button" class="hub-card" onClick={() => go('layout')}>
                      <span class="hub-card-icon" aria-hidden="true">
                        <LayoutGrid size={18} />
                      </span>
                      <span class="hub-card-kicker">Layout</span>
                      <strong class="hub-card-title">Layout</strong>
                      <span class="hub-card-sub">{layoutSummary()}</span>
                    </button>

                    <button type="button" class="hub-card" onClick={() => go('player')}>
                      <span class="hub-card-icon" aria-hidden="true">
                        <CirclePlay size={18} />
                      </span>
                      <span class="hub-card-kicker">Player</span>
                      <strong class="hub-card-title">Player</strong>
                      <span class="hub-card-sub">{playerSummary()}</span>
                    </button>

                    <button type="button" class="hub-card hub-card-wide hub-card-playback" onClick={() => go('playback')}>
                      <span class="hub-card-icon" aria-hidden="true">
                        <Activity size={18} />
                      </span>
                      <span class="hub-card-copy">
                        <span class="hub-card-kicker">Playback</span>
                        <strong class="hub-card-title">Playback</strong>
                        <span class="hub-card-sub">
                          AutoMix {settings().autoplayMix ? 'on' : 'off'} · Sleep {sleepValue().toLowerCase()}
                        </span>
                      </span>
                      <span class="hub-wave" aria-hidden="true">
                        <i />
                        <i />
                        <i />
                        <i />
                        <i />
                        <i />
                      </span>
                    </button>

                    <button type="button" class="hub-card" onClick={() => go('lyrics')}>
                      <span class="hub-card-icon" aria-hidden="true">
                        <MicVocal size={18} />
                      </span>
                      <span class="hub-card-kicker">Lyrics</span>
                      <strong class="hub-card-title">Lyrics</strong>
                      <span class="hub-card-sub">
                        Text {lyricsSettings().font_scale}% ·{' '}
                        {lyricsSettings().timing_mode === 'best_timing' ? 'Best timing first' : 'Provider order'}
                      </span>
                    </button>

                    <button type="button" class="hub-card" onClick={() => go('search')}>
                      <span class="hub-card-icon" aria-hidden="true">
                        <Search size={18} />
                      </span>
                      <span class="hub-card-kicker">Search</span>
                      <strong class="hub-card-title">Search</strong>
                      <span class="hub-card-sub">{recentsSummary()}</span>
                    </button>

                    <button
                      type="button"
                      class="hub-card hub-card-wide hub-card-about"
                      id="settings-streaming-card"
                      onClick={() => go('about')}
                    >
                      <span class="hub-card-icon" aria-hidden="true">
                        <Info size={18} />
                      </span>
                      <span class="hub-card-copy">
                        <span class="hub-card-kicker">About</span>
                        <strong class="hub-card-title">About SongBuddy</strong>
                        <span class="hub-card-sub">Version 2.0 preview · Streaming only, by design</span>
                      </span>
                      <ChevronRight size={18} class="hub-chevron" aria-hidden="true" />
                    </button>
                  </div>

                  <div class="hub-section-head">
                    <h2 class="hub-section-title">Account &amp; device</h2>
                  </div>
                  <div class="hub-list">
                    <button type="button" class="hub-row" onClick={() => navigate('library')}>
                      <span class="hub-row-icon" aria-hidden="true">
                        <Heart size={17} />
                      </span>
                      <span class="hub-row-copy">
                        <strong>My Favourites</strong>
                        <small>
                          {likedTracks().length} saved song{likedTracks().length === 1 ? '' : 's'}
                        </small>
                      </span>
                      <ChevronRight size={17} class="hub-chevron" aria-hidden="true" />
                    </button>
                    <button type="button" class="hub-row" onClick={() => replayWelcome()}>
                      <span class="hub-row-icon" aria-hidden="true">
                        <RotateCcw size={17} />
                      </span>
                      <span class="hub-row-copy">
                        <strong>Replay welcome</strong>
                        <small>See the first-run welcome screen again</small>
                      </span>
                      <ChevronRight size={17} class="hub-chevron" aria-hidden="true" />
                    </button>
                    <button type="button" class="hub-row" onClick={() => replayOnboarding()}>
                      <span class="hub-row-icon" aria-hidden="true">
                        <Sparkles size={17} />
                      </span>
                      <span class="hub-row-copy">
                        <strong>Replay onboarding</strong>
                        <small>Walk through the four SongBuddy tips again</small>
                      </span>
                      <ChevronRight size={17} class="hub-chevron" aria-hidden="true" />
                    </button>
                    <button type="button" class="hub-row" onClick={() => runAction('updates')}>
                      <span class="hub-row-icon" aria-hidden="true">
                        <RefreshCw size={17} />
                      </span>
                      <span class="hub-row-copy">
                        <strong>Check for updates</strong>
                        <small>See if a newer build is available</small>
                      </span>
                      <ChevronRight size={17} class="hub-chevron" aria-hidden="true" />
                    </button>
                    <a class="hub-row" href="../">
                      <span class="hub-row-icon" aria-hidden="true">
                        <ExternalLink size={17} />
                      </span>
                      <span class="hub-row-copy">
                        <strong>Classic SongBuddy</strong>
                        <small>Open the original SongBuddy player</small>
                      </span>
                      <ChevronRight size={17} class="hub-chevron" aria-hidden="true" />
                    </a>
                  </div>

                  <p class="hub-footer">SongBuddy 2.0 preview</p>
                </div>
              </Match>

              {/* ====================================================== APPEARANCE */}
              <Match when={screen() === 'appearance'}>
                <div class="hub-stack">
                  <section
                    class="settings-card hub-panel"
                    classList={{ 'is-highlight': hl('hub-appearance-theme') }}
                    id="hub-appearance-theme"
                    aria-labelledby="hub-appearance-theme-heading"
                  >
                    <div class="settings-card-head">
                      <span class="settings-card-icon" aria-hidden="true">
                        <Palette size={20} />
                      </span>
                      <div>
                        <h2 id="hub-appearance-theme-heading">Theme</h2>
                        <p>Pick the mood for the whole app. System follows this device’s setting.</p>
                      </div>
                    </div>
                    <div class="setting-block">
                      <div class="setting-label-row">
                        <span class="setting-label">Theme</span>
                        <span class="setting-hint">
                          Currently {settings().theme === 'system' ? 'following your device' : `${settings().theme} mode`}
                        </span>
                      </div>
                      <div class="seg-control theme-seg" role="group" aria-label="Theme">
                        <For each={THEME_OPTIONS}>
                          {(option) => (
                            <button
                              type="button"
                              class="seg-option"
                              classList={{ active: settings().theme === option.id }}
                              aria-pressed={settings().theme === option.id}
                              onClick={() => updateSettings({ theme: option.id })}
                            >
                              <option.icon size={17} />
                              <span>
                                <strong>{option.label}</strong>
                                <small>{option.desc}</small>
                              </span>
                            </button>
                          )}
                        </For>
                      </div>
                    </div>
                  </section>

                  <section
                    class="settings-card hub-panel"
                    classList={{ 'is-highlight': hl('hub-appearance-accent') }}
                    id="hub-appearance-accent"
                    aria-labelledby="hub-appearance-accent-heading"
                  >
                    <div class="settings-card-head">
                      <span class="settings-card-icon" aria-hidden="true">
                        <Sparkles size={20} />
                      </span>
                      <div>
                        <h2 id="hub-appearance-accent-heading">Accent colour</h2>
                        <p>Borrow a palette from the current artwork or pin one of your own.</p>
                      </div>
                    </div>
                    <div class="setting-block">
                      <div class="setting-label-row">
                        <span class="setting-label">Accent</span>
                        <span class="setting-hint">
                          {settings().accent === 'artwork'
                            ? 'Borrowed from the song that’s playing'
                            : 'Fixed accent across the app'}
                        </span>
                      </div>
                      <div class="accent-grid" role="group" aria-label="Accent colour">
                        <For each={ACCENT_OPTIONS}>
                          {(option) => {
                            const selected = () => settings().accent === option.id;
                            const preset = option.id === 'artwork' ? null : ACCENT_PRESETS[option.id];
                            const swatchStyle = preset
                              ? `background: linear-gradient(135deg, rgb(${rgbTriple(preset.palette.primary)}), rgb(${rgbTriple(preset.palette.secondary)}));`
                              : 'background: linear-gradient(135deg, rgb(var(--accent-rgb)), rgb(var(--accent-2-rgb)));';
                            return (
                              <button
                                type="button"
                                class="accent-option"
                                classList={{ active: selected() }}
                                aria-pressed={selected()}
                                aria-label={`${option.label} accent`}
                                title={option.label}
                                onClick={() => updateSettings({ accent: option.id })}
                              >
                                <span class="accent-swatch" style={swatchStyle}>
                                  <Show when={option.id === 'artwork'}>
                                    <Sparkles size={18} aria-hidden="true" />
                                  </Show>
                                  <Show when={selected()}>
                                    <span class="accent-check" aria-hidden="true">
                                      <Check size={15} strokeWidth={3} />
                                    </span>
                                  </Show>
                                </span>
                                <span class="accent-label">{option.label}</span>
                              </button>
                            );
                          }}
                        </For>
                      </div>
                      <p class="hub-hint">
                        Artwork pulls a pair of colours from the cover of the song that’s playing. Pinned accents stay the
                        same across every screen, in dark and light themes.
                      </p>
                    </div>
                  </section>
                </div>
              </Match>

              {/* ============================================================ LAYOUT */}
              <Match when={screen() === 'layout'}>
                <div class="hub-stack">
                  <section
                    class="settings-card hub-panel"
                    classList={{ 'is-highlight': hl('hub-layout-mini') }}
                    id="hub-layout-mini"
                    aria-labelledby="hub-layout-mini-heading"
                  >
                    <div class="settings-card-head">
                      <span class="settings-card-icon" aria-hidden="true">
                        <LayoutGrid size={20} />
                      </span>
                      <div>
                        <h2 id="hub-layout-mini-heading">Mini-player style</h2>
                        <p>How the now-playing bar looks while you browse.</p>
                      </div>
                    </div>

                    <div class="hub-mini-preview" classList={{ 'is-compact': prefs().miniPlayer === 'compact' }} aria-hidden="true">
                      <div class="hub-mini-preview-body">
                        <span class="hub-mini-preview-art" />
                        <span class="hub-mini-preview-copy">
                          <i />
                          <i />
                        </span>
                        <span class="hub-mini-preview-ctrl">
                          <Play size={13} />
                        </span>
                      </div>
                      <span class="hub-mini-preview-bar" />
                    </div>

                    <div class="hub-seg" role="group" aria-label="Mini-player style">
                      <button
                        type="button"
                        class="hub-seg-btn"
                        classList={{ active: prefs().miniPlayer === 'full' }}
                        aria-pressed={prefs().miniPlayer === 'full'}
                        onClick={() => updatePlayerUiSettings({ miniPlayer: 'full' })}
                      >
                        Full
                      </button>
                      <button
                        type="button"
                        class="hub-seg-btn"
                        classList={{ active: prefs().miniPlayer === 'compact' }}
                        aria-pressed={prefs().miniPlayer === 'compact'}
                        onClick={() => updatePlayerUiSettings({ miniPlayer: 'compact' })}
                      >
                        Compact
                      </button>
                    </div>
                    <p class="hub-hint">
                      {prefs().miniPlayer === 'compact'
                        ? 'Compact keeps artwork, title and play controls close together so more of the page stays visible.'
                        : 'Full shows artwork, title, seek bar and the complete set of playback controls.'}
                    </p>
                  </section>

                  <button
                    type="button"
                    class="hub-switch-row"
                    classList={{ 'is-highlight': hl('hub-layout-lyrics-art') }}
                    id="hub-layout-lyrics-art"
                    role="switch"
                    aria-checked={prefs().albumArtBesideLyrics}
                    onClick={() => updatePlayerUiSettings({ albumArtBesideLyrics: !prefs().albumArtBesideLyrics })}
                  >
                    <span class="hub-row-icon" aria-hidden="true">
                      <MicVocal size={18} />
                    </span>
                    <span class="hub-row-copy">
                      <strong>Album art beside lyrics</strong>
                      <small>Show the cover next to the lines while reading lyrics.</small>
                    </span>
                    <span class="switch" classList={{ on: prefs().albumArtBesideLyrics }} aria-hidden="true">
                      <span class="switch-thumb" />
                    </span>
                  </button>

                  <button
                    type="button"
                    class="hub-row hub-row-card"
                    id="hub-layout-player-link"
                    onClick={() => go('player')}
                  >
                    <span class="hub-row-icon" aria-hidden="true">
                      <CirclePlay size={18} />
                    </span>
                    <span class="hub-row-copy">
                      <strong>Player look</strong>
                      <small>{playerSummary()}</small>
                    </span>
                    <ChevronRight size={17} class="hub-chevron" aria-hidden="true" />
                  </button>
                </div>
              </Match>

              {/* ============================================================ PLAYER */}
              <Match when={screen() === 'player'}>
                <div class="hub-stack">
                  <section
                    class="hub-player-preview"
                    classList={{ 'is-highlight': hl('hub-layout-player-link') }}
                    id="hub-layout-player-link"
                    aria-label="Player preview"
                  >
                    <div
                      class="hub-player-preview-frame"
                      classList={{
                        'is-full': prefs().coverStyle === 'full',
                        'is-whole': prefs().wholeCover,
                        'is-fade-short': prefs().coverFade === 'short',
                        'is-fade-medium': prefs().coverFade === 'medium',
                        'is-fade-long': prefs().coverFade === 'long',
                      }}
                    >
                      <Show when={player.currentTrack()}>
                        {(track) => (
                          <Artwork
                            src={track().thumbnail}
                            title={track().title}
                            artist={track().artist}
                            class="hub-player-preview-art"
                            alt=""
                          />
                        )}
                      </Show>
                      <div class="hub-player-preview-fade" aria-hidden="true" />
                      <div class="hub-player-preview-lines" aria-hidden="true">
                        <span />
                        <span />
                        <span />
                      </div>
                      <div class="hub-player-preview-copy">
                        <strong>{player.currentTrack()?.title || 'Nothing playing'}</strong>
                        <span>{player.currentTrack()?.artist || 'Play a song to preview the player'}</span>
                      </div>
                    </div>
                    <p class="hub-preview-desc">{previewCopy()}</p>
                  </section>

                  <section class="settings-card hub-panel">
                    <div class="settings-card-head">
                      <span class="settings-card-icon" aria-hidden="true">
                        <CirclePlay size={20} />
                      </span>
                      <div>
                        <h2>Player look</h2>
                        <p>Shape the full-screen player, from the cover fade down to the controls.</p>
                      </div>
                    </div>

                    <div
                      class="hub-choice"
                      classList={{ 'is-highlight': hl('hub-cover-style') }}
                      id="hub-cover-style"
                    >
                      <div class="hub-choice-head">
                        <span class="hub-choice-label">Cover style</span>
                        <span class="hub-hint">{coverHint()}</span>
                      </div>
                      <div class="hub-seg" role="group" aria-label="Cover style">
                        <button
                          type="button"
                          class="hub-seg-btn"
                          classList={{ active: prefs().coverStyle === 'card' }}
                          aria-pressed={prefs().coverStyle === 'card'}
                          onClick={() => updatePlayerUiSettings({ coverStyle: 'card' })}
                        >
                          Card
                        </button>
                        <button
                          type="button"
                          class="hub-seg-btn"
                          classList={{ active: prefs().coverStyle === 'full' }}
                          aria-pressed={prefs().coverStyle === 'full'}
                          onClick={() => updatePlayerUiSettings({ coverStyle: 'full' })}
                        >
                          Full screen
                        </button>
                      </div>
                    </div>

                    <div
                      class="hub-choice"
                      classList={{
                        'is-disabled': prefs().coverStyle !== 'full',
                        'is-highlight': hl('hub-fade-row'),
                      }}
                      id="hub-fade-row"
                    >
                      <div class="hub-choice-head">
                        <span class="hub-choice-label">Fade into the page</span>
                        <span class="hub-hint">{fadeHint()}</span>
                      </div>
                      <div class="hub-seg" role="group" aria-label="Fade into the page">
                        <button
                          type="button"
                          class="hub-seg-btn"
                          classList={{ active: prefs().coverFade === 'short' }}
                          aria-pressed={prefs().coverFade === 'short'}
                          disabled={prefs().coverStyle !== 'full'}
                          onClick={() => updatePlayerUiSettings({ coverFade: 'short' })}
                        >
                          Short
                        </button>
                        <button
                          type="button"
                          class="hub-seg-btn"
                          classList={{ active: prefs().coverFade === 'medium' }}
                          aria-pressed={prefs().coverFade === 'medium'}
                          disabled={prefs().coverStyle !== 'full'}
                          onClick={() => updatePlayerUiSettings({ coverFade: 'medium' })}
                        >
                          Medium
                        </button>
                        <button
                          type="button"
                          class="hub-seg-btn"
                          classList={{ active: prefs().coverFade === 'long' }}
                          aria-pressed={prefs().coverFade === 'long'}
                          disabled={prefs().coverStyle !== 'full'}
                          onClick={() => updatePlayerUiSettings({ coverFade: 'long' })}
                        >
                          Long
                        </button>
                      </div>
                    </div>

                    <button
                      type="button"
                      class="hub-switch-row"
                      classList={{ 'is-highlight': hl('hub-whole-cover') }}
                      id="hub-whole-cover"
                      role="switch"
                      aria-checked={prefs().wholeCover}
                      onClick={() => updatePlayerUiSettings({ wholeCover: !prefs().wholeCover })}
                    >
                      <span class="hub-row-copy">
                        <strong>Keep the whole cover</strong>
                        <small>Leave the full-screen cover sharp and fade only the edges instead of cropping the sides.</small>
                      </span>
                      <span class="switch" classList={{ on: prefs().wholeCover }} aria-hidden="true">
                        <span class="switch-thumb" />
                      </span>
                    </button>

                    <button
                      type="button"
                      class="hub-switch-row"
                      id="hub-player-lyrics-art"
                      role="switch"
                      aria-checked={prefs().albumArtBesideLyrics}
                      onClick={() => updatePlayerUiSettings({ albumArtBesideLyrics: !prefs().albumArtBesideLyrics })}
                    >
                      <span class="hub-row-copy">
                        <strong>Album art beside lyrics</strong>
                        <small>Show the cover next to the lines while reading lyrics.</small>
                      </span>
                      <span class="switch" classList={{ on: prefs().albumArtBesideLyrics }} aria-hidden="true">
                        <span class="switch-thumb" />
                      </span>
                    </button>

                    <div class="hub-choice" id="hub-player-mini">
                      <div class="hub-choice-head">
                        <span class="hub-choice-label">Mini-player style</span>
                        <span class="hub-hint">While browsing the rest of the app.</span>
                      </div>
                      <div class="hub-seg" role="group" aria-label="Mini-player style">
                        <button
                          type="button"
                          class="hub-seg-btn"
                          classList={{ active: prefs().miniPlayer === 'full' }}
                          aria-pressed={prefs().miniPlayer === 'full'}
                          onClick={() => updatePlayerUiSettings({ miniPlayer: 'full' })}
                        >
                          Full
                        </button>
                        <button
                          type="button"
                          class="hub-seg-btn"
                          classList={{ active: prefs().miniPlayer === 'compact' }}
                          aria-pressed={prefs().miniPlayer === 'compact'}
                          onClick={() => updatePlayerUiSettings({ miniPlayer: 'compact' })}
                        >
                          Compact
                        </button>
                      </div>
                    </div>

                    <button
                      type="button"
                      class="hub-switch-row"
                      classList={{ 'is-highlight': hl('hub-autohide') }}
                      id="hub-autohide"
                      role="switch"
                      aria-checked={prefs().autoHideControls}
                      onClick={() => updatePlayerUiSettings({ autoHideControls: !prefs().autoHideControls })}
                    >
                      <span class="hub-row-copy">
                        <strong>Hide controls automatically</strong>
                        <small>{autohideHint()}</small>
                      </span>
                      <span class="switch" classList={{ on: prefs().autoHideControls }} aria-hidden="true">
                        <span class="switch-thumb" />
                      </span>
                    </button>

                    <div
                      class="hub-choice"
                      classList={{
                        'is-disabled': !prefs().autoHideControls,
                        'is-highlight': hl('hub-autohide-delay'),
                      }}
                      id="hub-autohide-delay"
                    >
                      <div class="hub-choice-head">
                        <span class="hub-choice-label">Auto-hide delay</span>
                        <span class="hub-hint">How long controls wait before fading away.</span>
                      </div>
                      <div class="hub-seg hub-seg-4" role="group" aria-label="Auto-hide delay">
                        <For each={AUTOHIDE_DELAYS}>
                          {(option) => (
                            <button
                              type="button"
                              class="hub-seg-btn"
                              classList={{ active: prefs().autoHideDelay === option.ms }}
                              aria-pressed={prefs().autoHideDelay === option.ms}
                              disabled={!prefs().autoHideControls}
                              onClick={() => updatePlayerUiSettings({ autoHideDelay: option.ms })}
                            >
                              {option.label}
                            </button>
                          )}
                        </For>
                      </div>
                    </div>

                    <button
                      type="button"
                      class="btn btn-soft btn-sm hub-reset-btn"
                      onClick={() => {
                        resetPlayerUiSettings();
                        toast('Player look reset to defaults');
                      }}
                    >
                      <RotateCcw size={14} />
                      Reset to defaults
                    </button>
                  </section>
                </div>
              </Match>

              {/* ========================================================== PLAYBACK */}
              <Match when={screen() === 'playback'}>
                <div class="hub-stack">
                  <section class="settings-card hub-panel">
                    <div class="settings-card-head">
                      <span class="settings-card-icon" aria-hidden="true">
                        <Activity size={20} />
                      </span>
                      <div>
                        <h2>Playback</h2>
                        <p>How songs stream and how the queue keeps going.</p>
                      </div>
                    </div>

                    <button
                      type="button"
                      class="hub-switch-row"
                      classList={{ 'is-highlight': hl('hub-automix') }}
                      id="hub-automix"
                      role="switch"
                      aria-checked={settings().autoplayMix}
                      onClick={() => updateSettings({ autoplayMix: !settings().autoplayMix })}
                    >
                      <span class="hub-row-icon" aria-hidden="true">
                        <Sparkles size={18} />
                      </span>
                      <span class="hub-row-copy">
                        <strong>AutoMix autoplay</strong>
                        <small>Once AutoMix is on, keep lining up similar songs before the queue runs dry.</small>
                      </span>
                      <span class="switch" classList={{ on: settings().autoplayMix }} aria-hidden="true">
                        <span class="switch-thumb" />
                      </span>
                    </button>

                    <div
                      class="hub-choice"
                      classList={{ 'is-highlight': hl('hub-quality') }}
                      id="hub-quality"
                    >
                      <div class="hub-choice-head">
                        <span class="hub-choice-label">Streaming quality</span>
                        <span class="hub-hint">Applies to the next song you play.</span>
                      </div>
                      <div class="seg-control quality-seg" role="group" aria-label="Streaming quality">
                        <For each={QUALITY_OPTIONS}>
                          {(option) => (
                            <button
                              type="button"
                              class="seg-option seg-option-stack"
                              classList={{ active: settings().quality === option.id }}
                              aria-pressed={settings().quality === option.id}
                              onClick={() => updateSettings({ quality: option.id })}
                            >
                              <option.icon size={17} />
                              <strong>{option.label}</strong>
                              <small>{option.desc}</small>
                            </button>
                          )}
                        </For>
                      </div>
                    </div>

                    <button
                      type="button"
                      class="hub-row"
                      classList={{ 'is-highlight': hl('hub-sleep-timer') }}
                      id="hub-sleep-timer"
                      onClick={() => openSleepSheet()}
                    >
                      <span class="hub-row-icon" aria-hidden="true">
                        <Timer size={18} />
                      </span>
                      <span class="hub-row-copy">
                        <strong>Sleep timer</strong>
                        <small>Pause playback gently after a set time or at the end of the current song.</small>
                      </span>
                      <span class="hub-pill" classList={{ active: player.sleepActive() }}>
                        {sleepValue()}
                      </span>
                      <ChevronRight size={17} class="hub-chevron" aria-hidden="true" />
                    </button>
                  </section>

                  <section
                    class="settings-card hub-panel"
                    classList={{ 'is-highlight': hl('hub-shortcuts') }}
                    id="hub-shortcuts"
                    aria-labelledby="hub-shortcuts-heading"
                  >
                    <div class="settings-card-head">
                      <span class="settings-card-icon" aria-hidden="true">
                        <Keyboard size={20} />
                      </span>
                      <div>
                        <h2 id="hub-shortcuts-heading">Keyboard shortcuts</h2>
                        <p>Small moves that keep you in the music.</p>
                      </div>
                    </div>
                    <ul class="shortcut-list">
                      <li>
                        <span>Play or pause</span>
                        <kbd>Space</kbd>
                      </li>
                      <li>
                        <span>Search</span>
                        <kbd>/</kbd>
                      </li>
                      <li>
                        <span>Save the current song</span>
                        <kbd>L</kbd>
                      </li>
                      <li>
                        <span>Open the queue</span>
                        <kbd>Q</kbd>
                      </li>
                      <li>
                        <span>Close the player or a sheet</span>
                        <kbd>Esc</kbd>
                      </li>
                    </ul>
                    <p class="shortcut-foot">
                      <ListMusic size={15} aria-hidden="true" />
                      <span>Shortcuts pause while you’re typing or a sheet is open.</span>
                    </p>
                  </section>
                </div>
              </Match>

              {/* ============================================================ LYRICS */}
              <Match when={screen() === 'lyrics'}>
                <div class="hub-stack">
                  <div class="hub-tabs" role="tablist" aria-label="Lyrics settings">
                    <button
                      type="button"
                      role="tab"
                      class="hub-tab"
                      classList={{ active: lyricsTab() === 'reading' }}
                      aria-selected={lyricsTab() === 'reading'}
                      onClick={() => setLyricsTab('reading')}
                    >
                      <BookOpen size={16} />
                      Reading
                    </button>
                    <button
                      type="button"
                      role="tab"
                      class="hub-tab"
                      classList={{ active: lyricsTab() === 'sources' }}
                      aria-selected={lyricsTab() === 'sources'}
                      onClick={() => setLyricsTab('sources')}
                    >
                      <Database size={16} />
                      Sources
                    </button>
                    <button
                      type="button"
                      role="tab"
                      class="hub-tab"
                      classList={{ active: lyricsTab() === 'language' }}
                      aria-selected={lyricsTab() === 'language'}
                      onClick={() => setLyricsTab('language')}
                    >
                      <Languages size={16} />
                      Language
                    </button>
                  </div>

                  <Show when={lyricsTab() === 'reading'}>
                    <div class="hub-stack" role="tabpanel" aria-label="Lyrics reading">
                      <section
                        class="v2-set-card"
                        classList={{ 'is-highlight': hl('hub-lyrics-text-size') }}
                        id="hub-lyrics-text-size"
                        aria-labelledby="hub-lyrics-size-heading"
                      >
                        <div class="v2-set-head">
                          <div>
                            <h4 id="hub-lyrics-size-heading">Lyrics text size</h4>
                            <p>Scale the lines to whatever feels comfortable to read.</p>
                          </div>
                          <span class="v2-set-value">{scaleDraft()}%</span>
                        </div>
                        <div class="v2-scale-row">
                          <span class="v2-scale-a" aria-hidden="true">
                            A
                          </span>
                          <input
                            type="range"
                            class="v2-range"
                            min="70"
                            max="200"
                            step="5"
                            value={scaleDraft()}
                            aria-label="Lyrics text size"
                            style={`--range-pct:${scalePct()}%`}
                            onInput={(event) => {
                              const value = Number(event.currentTarget.value);
                              setScaleDraft(value);
                              previewLyricsSettings({ font_scale: value });
                            }}
                            onChange={(event) => {
                              const value = Number(event.currentTarget.value);
                              setScaleDraft(value);
                              void saveLyricsSettingsPatch({ font_scale: value }, { silent: true });
                            }}
                          />
                          <span class="v2-scale-a v2-scale-a-lg" aria-hidden="true">
                            A
                          </span>
                        </div>
                        <button
                          type="button"
                          class="btn btn-ghost btn-sm v2-set-reset"
                          disabled={lyricsSettings().font_scale === 100}
                          onClick={resetScale}
                        >
                          <RotateCcw size={14} />
                          Reset to 100%
                        </button>
                      </section>

                      <section
                        class="v2-set-card"
                        classList={{ 'is-highlight': hl('hub-lyrics-reading-options') }}
                        id="hub-lyrics-reading-options"
                        aria-label="Lyrics reading options"
                      >
                        <div class="v2-set-head">
                          <div>
                            <h4>While reading</h4>
                            <p>Keep the screen awake and bring the current line into the mini player.</p>
                          </div>
                        </div>
                        <button
                          type="button"
                          class="v2-set-row"
                          classList={{ 'is-highlight': hl('hub-lyrics-keep-screen') }}
                          id="hub-lyrics-keep-screen"
                          role="switch"
                          aria-checked={lyricsSettings().keep_screen_on}
                          onClick={() =>
                            void saveLyricsSettingsPatch({ keep_screen_on: !lyricsSettings().keep_screen_on })
                          }
                        >
                          <span class="v2-set-copy">
                            <strong>Keep screen on while viewing lyrics</strong>
                            <small>Stop the display from sleeping while lyrics are open — even when the song is paused.</small>
                          </span>
                          <span class="switch" classList={{ on: lyricsSettings().keep_screen_on }} aria-hidden="true">
                            <span class="switch-thumb" />
                          </span>
                        </button>

                        <button
                          type="button"
                          class="v2-set-row"
                          classList={{ 'is-highlight': hl('hub-lyrics-line-in-player') }}
                          id="hub-lyrics-line-in-player"
                          role="switch"
                          aria-checked={lyricsSettings().line_in_player}
                          onClick={() =>
                            void saveLyricsSettingsPatch({ line_in_player: !lyricsSettings().line_in_player })
                          }
                        >
                          <span class="v2-set-copy">
                            <strong>Lyric line in player</strong>
                            <small>Show the current lyric line under the title in the mini player and now-playing bar.</small>
                          </span>
                          <span class="switch" classList={{ on: lyricsSettings().line_in_player }} aria-hidden="true">
                            <span class="switch-thumb" />
                          </span>
                        </button>
                      </section>

                      <section
                        class="v2-set-card"
                        classList={{ 'is-highlight': hl('hub-lyrics-global') }}
                        id="hub-lyrics-global"
                        aria-labelledby="hub-lyrics-global-heading"
                      >
                        <div class="v2-set-head">
                          <div>
                            <h4 id="hub-lyrics-global-heading">Default lyrics timing for all songs</h4>
                            <p>The starting timing for every song without an adjustment of its own.</p>
                          </div>
                          <span class="v2-set-value">{formatLyricsOffset(globalDraft())}</span>
                        </div>
                        <div class="hub-slider-row">
                          <span class="hub-slider-end" aria-hidden="true">
                            Earlier
                          </span>
                          <input
                            type="range"
                            class="v2-range"
                            min="-30000"
                            max="30000"
                            step="250"
                            value={globalDraft()}
                            aria-label="Default lyrics timing offset in milliseconds"
                            style={`--range-pct:${globalPct()}%`}
                            onInput={(event) => {
                              const value = Number(event.currentTarget.value);
                              setGlobalDraft(value);
                              previewLyricsSettings({ global_offset_ms: value });
                            }}
                            onChange={(event) => {
                              const value = Number(event.currentTarget.value);
                              setGlobalDraft(value);
                              void saveLyricsSettingsPatch({ global_offset_ms: value });
                            }}
                          />
                          <span class="hub-slider-end" aria-hidden="true">
                            Later
                          </span>
                        </div>
                        <p class="hub-hint">Positive values show lyrics later; negative values show them earlier. Up to ±30 seconds.</p>
                        <button
                          type="button"
                          class="btn btn-ghost btn-sm v2-set-reset"
                          disabled={globalDraft() === 0}
                          onClick={resetGlobalOffset}
                        >
                          <RotateCcw size={14} />
                          Reset to 0.00s
                        </button>
                      </section>

                      <section
                        class="v2-set-card"
                        classList={{ 'is-highlight': hl('hub-lyrics-timing') }}
                        id="hub-lyrics-timing"
                        aria-labelledby="hub-lyrics-timing-heading"
                      >
                        <div class="v2-set-head">
                          <div>
                            <h4 id="hub-lyrics-timing-heading">Lyrics timing for this song</h4>
                            <p>
                              {hasSong()
                                ? `Show synced lyrics later or earlier for “${activeSongTitle()}”.`
                                : 'Show synced lyrics later or earlier for the song that’s playing.'}
                            </p>
                          </div>
                          <Show when={hasSong()}>
                            <span class="v2-set-value">{formatLyricsOffset(effectiveOffsetMs())}</span>
                          </Show>
                        </div>

                        <Show
                          when={hasSong()}
                          fallback={
                            <p class="hub-hint">
                              Play a song to set timing for that track. The default timing above still applies to every song.
                            </p>
                          }
                        >
                          <div class="hub-slider-row">
                            <span class="hub-slider-end" aria-hidden="true">
                              Earlier
                            </span>
                            <input
                              type="range"
                              class="v2-range"
                              min="-30000"
                              max="30000"
                              step="250"
                              value={effectiveOffsetMs()}
                              aria-label="Lyrics timing offset for this song in milliseconds"
                              style={`--range-pct:${trackTimingPct()}%`}
                              onInput={(event) => setTrackOffsetMs(Number(event.currentTarget.value), { sync: false })}
                              onChange={(event) => setTrackOffsetMs(Number(event.currentTarget.value))}
                            />
                            <span class="hub-slider-end" aria-hidden="true">
                              Later
                            </span>
                          </div>
                          <p class="hub-hint">{trackTimingNote()}</p>
                          <button
                            type="button"
                            class="btn btn-ghost btn-sm v2-set-reset"
                            disabled={effectiveOffsetMs() === 0}
                            onClick={() => resetTrackOffset()}
                          >
                            <RotateCcw size={14} />
                            Reset this song to 0.00s
                          </button>
                        </Show>
                      </section>

                      <p class="v2-set-foot">
                        Lyrics settings sync to the lyrics engine when it’s reachable and are kept on this device either way.
                      </p>
                    </div>
                  </Show>

                  <Show when={lyricsTab() === 'sources'}>
                    <div class="hub-stack" role="tabpanel" aria-label="Lyrics sources">
                      <section
                        class="v2-set-card"
                        classList={{ 'is-highlight': hl('hub-lyrics-best-timing') }}
                        id="hub-lyrics-best-timing"
                      >
                        <button
                          type="button"
                          class="v2-set-row"
                          role="switch"
                          aria-checked={lyricsSettings().timing_mode !== 'provider_order'}
                          onClick={() =>
                            void saveLyricsSettingsPatch({
                              timing_mode:
                                lyricsSettings().timing_mode === 'provider_order' ? 'best_timing' : 'provider_order',
                            })
                          }
                        >
                          <span class="v2-set-copy">
                            <strong>Best timing first</strong>
                            <small>
                              {lyricsSettings().timing_mode !== 'provider_order'
                                ? 'Ask every enabled source and keep whichever returns the best-timed lyrics, including word-by-word sync.'
                                : 'Use the first enabled source in the list below that has lyrics.'}
                            </small>
                          </span>
                          <span
                            class="switch"
                            classList={{ on: lyricsSettings().timing_mode !== 'provider_order' }}
                            aria-hidden="true"
                          >
                            <span class="switch-thumb" />
                          </span>
                        </button>
                      </section>

                      <section
                        class="v2-set-card"
                        classList={{ 'is-highlight': hl('hub-lyrics-providers') }}
                        id="hub-lyrics-providers"
                        aria-labelledby="hub-lyrics-providers-heading"
                      >
                        <div class="v2-sources-head">
                          <div>
                            <h4 id="hub-lyrics-providers-heading">Lyrics sources</h4>
                            <p>
                              The first enabled source with a match wins when timing mode isn’t set to Best timing. Use the
                              arrows to change priority.
                            </p>
                          </div>
                          <button
                            type="button"
                            class="lyrics-tool-btn lyrics-tool-icon"
                            title="Refresh sources"
                            aria-label="Refresh lyrics sources"
                            onClick={() => void loadLyricsSettings(true)}
                          >
                            <RefreshCw size={14} />
                          </button>
                        </div>

                        <Show
                          when={sortedLyricsProviders().length > 0}
                          fallback={
                            <div class="v2-sources-empty">
                              <p>Lyrics sources are not available right now.</p>
                              <button
                                type="button"
                                class="btn btn-soft btn-sm"
                                onClick={() => void loadLyricsSettings(true)}
                              >
                                <RefreshCw size={14} />
                                Try again
                              </button>
                            </div>
                          }
                        >
                          <div class="v2-provider-list">
                            <For each={sortedLyricsProviders()}>
                              {(provider, index) => (
                                <div class="v2-provider-row" classList={{ 'is-disabled': !provider.enabled }}>
                                  <span class="v2-provider-rank" aria-hidden="true">
                                    {index() + 1}
                                  </span>
                                  <div class="v2-provider-copy">
                                    <div class="v2-provider-label">
                                      <strong>{provider.label || provider.id}</strong>
                                      <Show when={provider.kind}>
                                        <span class="v2-provider-kind">
                                          {String(provider.kind).replace(/-/g, ' ')}
                                        </span>
                                      </Show>
                                    </div>
                                    <Show when={provider.description}>
                                      <p>{provider.description}</p>
                                    </Show>
                                  </div>
                                  <div class="v2-provider-order">
                                    <button
                                      type="button"
                                      class="v2-provider-move"
                                      title="Higher priority"
                                      aria-label={`Move ${provider.label} up`}
                                      disabled={index() === 0}
                                      onClick={() => void moveLyricsProvider(provider.id, 'up')}
                                    >
                                      <ChevronUp size={14} />
                                    </button>
                                    <button
                                      type="button"
                                      class="v2-provider-move"
                                      title="Lower priority"
                                      aria-label={`Move ${provider.label} down`}
                                      disabled={index() === sortedLyricsProviders().length - 1}
                                      onClick={() => void moveLyricsProvider(provider.id, 'down')}
                                    >
                                      <ChevronDown size={14} />
                                    </button>
                                  </div>
                                  <button
                                    type="button"
                                    class="v2-switch-btn"
                                    role="switch"
                                    aria-checked={provider.enabled}
                                    aria-label={`Enable ${provider.label || provider.id}`}
                                    title={provider.enabled ? 'Enabled' : 'Disabled'}
                                    onClick={() => void toggleLyricsProvider(provider.id)}
                                  >
                                    <span class="v2-switch-thumb" />
                                  </button>
                                </div>
                              )}
                            </For>
                          </div>
                          <Show when={sourcesStatsText()}>
                            <p class="v2-sources-stats">{sourcesStatsText()}</p>
                          </Show>
                        </Show>

                        <Show when={lyricsProviders().length === 0 && !lyricsSettingsLoaded()}>
                          <p class="v2-sources-stats">Loading sources…</p>
                        </Show>
                        <p class="v2-set-foot">
                          The order and on/off switches are shared with the lyrics engine. At least one source always stays on.
                        </p>
                      </section>
                    </div>
                  </Show>

                  <Show when={lyricsTab() === 'language'}>
                    <div class="hub-stack" role="tabpanel" aria-label="Lyrics language">
                      <section
                        class="v2-set-card"
                        id="hub-lyrics-language"
                        aria-labelledby="hub-lyrics-language-heading"
                      >
                        <div class="v2-set-head">
                          <div>
                            <h4 id="hub-lyrics-language-heading">Language and speakers</h4>
                            <p>Speaker labels, translation and romanization come from the lyrics source.</p>
                          </div>
                        </div>
                        <button
                          type="button"
                          class="v2-set-row"
                          classList={{ 'is-highlight': hl('hub-lyrics-multi-person') }}
                          id="hub-lyrics-multi-person"
                          role="switch"
                          aria-checked={lyricsSettings().multi_person}
                          onClick={() =>
                            void saveLyricsSettingsPatch({ multi_person: !lyricsSettings().multi_person })
                          }
                        >
                          <span class="v2-set-copy">
                            <strong>Multiple singers</strong>
                            <small>Label each line with who sings it when a song has more than one voice.</small>
                          </span>
                          <span class="switch" classList={{ on: lyricsSettings().multi_person }} aria-hidden="true">
                            <span class="switch-thumb" />
                          </span>
                        </button>
                        <button
                          type="button"
                          class="v2-set-row"
                          classList={{ 'is-highlight': hl('hub-lyrics-translation') }}
                          id="hub-lyrics-translation"
                          role="switch"
                          aria-checked={lyricsSettings().show_translation}
                          onClick={() =>
                            void saveLyricsSettingsPatch({ show_translation: !lyricsSettings().show_translation })
                          }
                        >
                          <span class="v2-set-copy">
                            <strong>Show translation</strong>
                            <small>Show translated lines when the lyrics source provides them.</small>
                          </span>
                          <span class="switch" classList={{ on: lyricsSettings().show_translation }} aria-hidden="true">
                            <span class="switch-thumb" />
                          </span>
                        </button>
                        <button
                          type="button"
                          class="v2-set-row"
                          classList={{ 'is-highlight': hl('hub-lyrics-transliteration') }}
                          id="hub-lyrics-transliteration"
                          role="switch"
                          aria-checked={lyricsSettings().show_transliteration}
                          onClick={() =>
                            void saveLyricsSettingsPatch({ show_transliteration: !lyricsSettings().show_transliteration })
                          }
                        >
                          <span class="v2-set-copy">
                            <strong>Show transliteration</strong>
                            <small>Show romanized lines when the lyrics source provides them.</small>
                          </span>
                          <span class="switch" classList={{ on: lyricsSettings().show_transliteration }} aria-hidden="true">
                            <span class="switch-thumb" />
                          </span>
                        </button>
                      </section>
                      <p class="v2-set-foot">
                        Speaker labels only appear when a song has more than one voice. Translation and transliteration come
                        from the lyrics source.
                      </p>
                    </div>
                  </Show>
                </div>
              </Match>

              {/* ============================================================ SEARCH */}
              <Match when={screen() === 'search'}>
                <div class="hub-stack">
                  <section
                    class="hub-section"
                    classList={{ 'is-highlight': hl('hub-recent-searches') }}
                    id="hub-recent-searches"
                    aria-labelledby="hub-recent-searches-heading"
                  >
                    <div class="hub-section-head">
                      <h2 class="hub-section-title" id="hub-recent-searches-heading">
                        Recent searches
                      </h2>
                      <Show when={recents().length > 0}>
                        <button type="button" class="hub-text-btn" onClick={clearRecents}>
                          <Trash2 size={14} />
                          Clear all
                        </button>
                      </Show>
                    </div>
                    <Show
                      when={recents().length > 0}
                      fallback={
                        <div class="hub-card hub-empty-card">
                          <span class="hub-empty-icon" aria-hidden="true">
                            <Clock size={20} />
                          </span>
                          <p class="hub-empty-title">No recent searches yet</p>
                          <p class="hub-empty-sub">
                            Searches you run in SongBuddy show up here so you can pick them up again in one tap.
                          </p>
                        </div>
                      }
                    >
                      <div class="hub-list">
                        <For each={recents()}>
                          {(term) => (
                            <button type="button" class="hub-row" onClick={() => openSearch({ q: term })}>
                              <span class="hub-row-icon" aria-hidden="true">
                                <Clock size={17} />
                              </span>
                              <span class="hub-row-copy">
                                <strong>{term}</strong>
                                <small>Search again</small>
                              </span>
                              <ChevronRight size={17} class="hub-chevron" aria-hidden="true" />
                            </button>
                          )}
                        </For>
                      </div>
                    </Show>
                  </section>

                  <section
                    class="hub-card hub-note-card"
                    classList={{ 'is-highlight': hl('hub-search-note') }}
                    id="hub-search-note"
                    aria-labelledby="hub-search-note-heading"
                  >
                    <span class="hub-card-icon" aria-hidden="true">
                      <HardDrive size={18} />
                    </span>
                    <div class="hub-note-copy">
                      <h3 id="hub-search-note-heading">What stays on this device</h3>
                      <p>
                        Recent searches live only in this browser or app’s local storage and never leave the device. Pasted
                        links are not saved to recents, and there’s no persistent search-results cache to clear — lyrics
                        fetched during a session are cached in memory only and disappear when you close the app.
                      </p>
                    </div>
                  </section>
                </div>
              </Match>

              {/* ============================================================= ABOUT */}
              <Match when={screen() === 'about'}>
                <div class="hub-stack">
                  <div class="hub-about-hero">
                    <BrandMark />
                    <h2>SongBuddy</h2>
                    <span class="hub-pill">Version 2.0 preview</span>
                    <p>Your music, with a buddy who knows every word.</p>
                  </div>

                  <section
                    class="settings-card hub-panel"
                    classList={{ 'is-highlight': hl('hub-about-info') }}
                    id="hub-about-info"
                    aria-labelledby="hub-about-info-heading"
                  >
                    <div class="settings-card-head">
                      <span class="settings-card-icon" aria-hidden="true">
                        <Info size={20} />
                      </span>
                      <div>
                        <h2 id="hub-about-info-heading">About SongBuddy</h2>
                        <p>Version, build, platform and the server this device is talking to.</p>
                      </div>
                    </div>
                    <div class="hub-info-list">
                      <div class="hub-info-row">
                        <span class="hub-info-label">App build</span>
                        <span class="hub-info-value">2.0.0-preview</span>
                      </div>
                      <div class="hub-info-row">
                        <span class="hub-info-label">Platform</span>
                        <span class="hub-info-value">{PLATFORM_LABEL}</span>
                      </div>
                      <div class="hub-info-row">
                        <span class="hub-info-label">Server status</span>
                        <span class={`server-status-pill ${serverStatus().tone}`}>
                          <span class="server-dot" aria-hidden="true" />
                          {serverStatus().label}
                        </span>
                      </div>
                      <div class="hub-info-row">
                        <span class="hub-info-label">Streaming</span>
                        <span class="hub-info-value">Live only, by design</span>
                      </div>
                    </div>
                    <div class="settings-streaming-actions">
                      <button type="button" class="btn btn-soft btn-sm" onClick={() => replayWelcome()}>
                        <RotateCcw size={15} />
                        Replay welcome
                      </button>
                      <button type="button" class="btn btn-soft btn-sm" onClick={() => replayOnboarding()}>
                        <Sparkles size={15} />
                        Replay onboarding
                      </button>
                      <a class="btn btn-soft btn-sm" href="../">
                        <ExternalLink size={15} />
                        Classic SongBuddy
                      </a>
                      <button type="button" class="btn btn-ghost btn-sm" onClick={() => runAction('updates')}>
                        <RefreshCw size={15} />
                        Check for updates
                      </button>
                    </div>
                  </section>

                  <p class="hub-hint hub-note-copy">
                    SongBuddy streams every song and radio station live as you listen. There’s nothing to download, no
                    offline library to manage and no local files to scan — just play, queue, save and let AutoMix keep the
                    music going.
                  </p>
                  <p class="hub-footer">SongBuddy 2.0 preview</p>
                </div>
              </Match>

              {/* =========================================================== ACCOUNT */}
              <Match when={screen() === 'account'}>
                <div class="hub-stack">
                  <ProfileHero
                    ringFilled={profileSummary().ringFilled}
                    ringTotal={profileSummary().ringTotal}
                    photo={profileIdentity().photo}
                    heading={profileIdentity().heading}
                    onEdit={() => setEditOpen(true)}
                    highlighted={hl('prof-name')}
                  />

                  <ProfileBadges summary={profileSummary()} highlighted={hl('prof-steps-title')} />

                  <div class="hub-stat-grid" aria-label="Library on this device">
                    <div class="hub-stat">
                      <strong>{likedTracks().length}</strong>
                      <span>Liked songs</span>
                    </div>
                    <div class="hub-stat">
                      <strong>{playlists().length}</strong>
                      <span>Playlists</span>
                    </div>
                    <div class="hub-stat">
                      <strong>{historyTracks().length}</strong>
                      <span>Recently played</span>
                    </div>
                  </div>

                  <div class="hub-list">
                    <button type="button" class="hub-row" onClick={() => navigate('library')}>
                      <span class="hub-row-icon" aria-hidden="true">
                        <Heart size={17} />
                      </span>
                      <span class="hub-row-copy">
                        <strong>Open Liked Songs</strong>
                        <small>Jump into everything you’ve saved</small>
                      </span>
                      <ChevronRight size={17} class="hub-chevron" aria-hidden="true" />
                    </button>
                    <button type="button" class="hub-row" onClick={() => runAction('export')}>
                      <span class="hub-row-icon" aria-hidden="true">
                        <Download size={17} />
                      </span>
                      <span class="hub-row-copy">
                        <strong>Export Library JSON</strong>
                        <small>Download playlists, favourites and history as a JSON backup</small>
                      </span>
                      <ChevronRight size={17} class="hub-chevron" aria-hidden="true" />
                    </button>
                    <button type="button" class="hub-row" onClick={() => runAction('clearHistory')}>
                      <span class="hub-row-icon" aria-hidden="true">
                        <Trash2 size={17} />
                      </span>
                      <span class="hub-row-copy">
                        <strong>Clear listening history</strong>
                        <small>Forget recently played songs on this device</small>
                      </span>
                      <ChevronRight size={17} class="hub-chevron" aria-hidden="true" />
                    </button>
                    <button type="button" class="hub-row" onClick={() => replayOnboarding()}>
                      <span class="hub-row-icon" aria-hidden="true">
                        <Sparkles size={17} />
                      </span>
                      <span class="hub-row-copy">
                        <strong>Replay onboarding</strong>
                        <small>Walk through the four SongBuddy tips again</small>
                      </span>
                      <ChevronRight size={17} class="hub-chevron" aria-hidden="true" />
                    </button>
                    <a class="hub-row" href="../">
                      <span class="hub-row-icon" aria-hidden="true">
                        <ExternalLink size={17} />
                      </span>
                      <span class="hub-row-copy">
                        <strong>Classic SongBuddy</strong>
                        <small>Open the original SongBuddy player</small>
                      </span>
                      <ChevronRight size={17} class="hub-chevron" aria-hidden="true" />
                    </a>
                  </div>

                  <section
                    class="settings-card hub-panel"
                    classList={{ 'is-highlight': hl('hub-account-server') }}
                    id="hub-account-server"
                    aria-labelledby="hub-account-server-heading"
                  >
                    <div class="settings-card-head">
                      <span class="settings-card-icon" aria-hidden="true">
                        <Server size={20} />
                      </span>
                      <div>
                        <h2 id="hub-account-server-heading">Server Connection</h2>
                        <p>Streaming, search and lyrics all come from here.</p>
                      </div>
                      <span class={`server-status-pill ${serverStatus().tone}`}>
                        <span class="server-dot" aria-hidden="true" />
                        {serverStatus().label}
                      </span>
                    </div>

                    <form class="server-form" onSubmit={submitServer}>
                      <label class="field-label" for="server-url-input">
                        Server address
                      </label>
                      <div class="inline-field">
                        <input
                          id="server-url-input"
                          class="text-field"
                          type="url"
                          inputmode="url"
                          autocomplete="off"
                          spellcheck={false}
                          placeholder={HOSTED_BACKEND_URL}
                          value={draft()}
                          onInput={(event) => {
                            setDraft(event.currentTarget.value);
                            setTestResult(null);
                          }}
                        />
                        <button type="submit" class="btn btn-primary" disabled={saving()}>
                          <Show when={saving()} fallback={<Save size={16} />}>
                            <LoaderCircle size={16} class="spin" />
                          </Show>
                          Save
                        </button>
                      </div>
                      <p class="field-help">
                        Leave this blank to stream from the server that served this app (
                        <code>{currentServerLabel()}</code>). Use another address to point SongBuddy at a different backend.
                      </p>

                      <div class="server-actions">
                        <button
                          type="button"
                          class="btn btn-soft btn-sm"
                          disabled={testing() || saving()}
                          onClick={() => void testConnection()}
                        >
                          <Show when={testing()} fallback={<Wifi size={15} />}>
                            <LoaderCircle size={15} class="spin" />
                          </Show>
                          {testing() ? 'Testing…' : 'Test connection'}
                        </button>
                        <Show when={customSaved() || draft().trim() !== ''}>
                          <button
                            type="button"
                            class="btn btn-ghost btn-sm"
                            disabled={saving()}
                            onClick={() => {
                              setDraft('');
                              void saveServer('');
                            }}
                          >
                            Use default server
                          </button>
                        </Show>
                      </div>

                      <Show when={testResult()}>
                        {(result) => (
                          <div class="server-test-result" classList={{ ok: result().ok, bad: !result().ok }} role="status">
                            <Show when={result().ok} fallback={<WifiOff size={17} />}>
                              <Wifi size={17} />
                            </Show>
                            <span>
                              {result().ok
                                ? `Server answered in ${result().latency} ms. Streaming and search should work.`
                                : result().error || 'Could not reach this server.'}
                            </span>
                          </div>
                        )}
                      </Show>
                    </form>
                  </section>

                  <p class="hub-footer">SongBuddy 2.0 preview</p>
                </div>
              </Match>
            </Switch>
          }
        >
          {/* ======================================================= SEARCH RESULTS */}
          <div class="hub-search-results" aria-live="polite">
            <Show when={!searchQuery().trim()}>
              <div class="hub-empty">
                <span class="hub-empty-icon" aria-hidden="true">
                  <Search size={24} />
                </span>
                <p class="hub-empty-title">Search SongBuddy</p>
                <p class="hub-empty-sub">
                  Find a setting, a screen or an action. Try <strong>lyrics</strong>, <strong>player</strong> or{' '}
                  <strong>updates</strong>.
                </p>
              </div>
            </Show>

            <Show when={searchQuery().trim()}>
              <Show
                when={searchResultCount() > 0}
                fallback={
                  <>
                    <p class="hub-search-summary">
                      No matches for “{searchQuery().trim()}”
                    </p>
                    <div class="hub-empty">
                      <span class="hub-empty-icon" aria-hidden="true">
                        <Search size={24} />
                      </span>
                      <p class="hub-empty-title">No settings found</p>
                      <p class="hub-empty-sub">
                        Nothing matches <strong>{searchQuery().trim()}</strong>. Try a shorter word like{' '}
                        <strong>lyrics</strong> or <strong>player</strong>.
                      </p>
                    </div>
                  </>
                }
              >
                <p class="hub-search-summary">
                  {searchResultCount()} result{searchResultCount() === 1 ? '' : 's'} for “{searchQuery().trim()}”
                </p>
                <For each={searchGroups()}>
                  {(group) => (
                    <section class="hub-result-group">
                      <p class="hub-result-group-title">{group.section}</p>
                      <For each={group.items}>
                        {(item) => (
                          <button
                            type="button"
                            class="hub-result"
                            classList={{ 'is-action': Boolean(item.action) }}
                            onClick={() => selectResult(item)}
                          >
                            <span class="hub-result-icon" aria-hidden="true">
                              <Dynamic component={HUB_ICONS[item.icon]} size={17} />
                            </span>
                            <span class="hub-result-copy">
                              <span class="hub-result-title">
                                <Highlight text={item.label} tokens={searchTokens()} />
                              </span>
                              <span class="hub-result-sub">
                                <Highlight text={item.sub} tokens={searchTokens()} />
                              </span>
                            </span>
                            <span class="hub-result-tag">
                              {item.action
                                ? 'Action'
                                : item.tab === 'sources'
                                  ? 'Sources'
                                  : item.tab === 'language'
                                    ? 'Language'
                                    : 'Setting'}
                            </span>
                          </button>
                        )}
                      </For>
                    </section>
                  )}
                </For>
              </Show>
            </Show>
          </div>
        </Show>
      </div>

      <EditProfileDialog
        open={editOpen()}
        initialName={profileIdentity().profile.name}
        initialPhoto={profileIdentity().photo}
        onClose={() => setEditOpen(false)}
        onSaved={handleProfileSaved}
      />
    </div>
  );
}
