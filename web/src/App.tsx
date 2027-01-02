import { createEffect, createMemo, createSignal, ErrorBoundary, Match, onCleanup, onMount, Switch } from 'solid-js';
import { getApiBase, testServerConnection } from './lib/api';
import { ACCENT_PRESETS, applyPaletteToDocument, DEFAULT_PALETTE } from './lib/colors';
import { isRadioTrack } from './lib/tracks';
import { artworkPalette, syncArtworkPalette } from './stores/appearance';
import { toggleLike } from './stores/library';
import { onboardingOpen, welcomeOpen } from './stores/onboarding';
import { player } from './stores/player';
import { playerUiSettings } from './stores/playerPrefs';
import { settings } from './stores/settings';
import {
  navigate,
  openQueueDrawer,
  openSearch,
  toast,
  ui,
} from './stores/ui';
import ActionSheet from './components/ActionSheet';
import AddToPlaylistSheet from './components/AddToPlaylistSheet';
import BrandMark from './components/BrandMark';
import MiniPlayer from './components/MiniPlayer';
import MobileHeader from './components/MobileHeader';
import MobileNav from './components/MobileNav';
import Onboarding from './components/Onboarding';
import QueueDrawer from './components/QueueDrawer';
import Sidebar from './components/Sidebar';
import SleepTimerSheet from './components/SleepTimerSheet';
import Stage from './components/Stage';
import ToastHost from './components/ToastHost';
import Welcome from './components/Welcome';
import Home from './screens/Home';
import Library from './screens/Library';
import Playlist from './screens/Playlist';
import Radio from './screens/Radio';
import Search from './screens/Search';
import Settings from './screens/Settings';

const VIEW_TITLES: Record<string, string> = {
  home: 'SongBuddy',
  search: 'Search · SongBuddy',
  library: 'Your Library · SongBuddy',
  playlist: 'Playlist · SongBuddy',
  radio: 'Radio · SongBuddy',
  settings: 'Settings · SongBuddy',
};

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('input, textarea, select, [contenteditable="true"]'));
}

function overlayOpen(): boolean {
  return Boolean(
    welcomeOpen() ||
      onboardingOpen() ||
      ui.stageOpen() ||
      ui.queueOpen() ||
      ui.actionRequest() ||
      ui.playlistSheetTrack() ||
      ui.sleepSheetOpen() ||
      document.querySelector('.sheet-layer'),
  );
}

function Shell() {
  const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
  const [systemDark, setSystemDark] = createSignal(darkQuery.matches);

  const resolvedTheme = createMemo<'dark' | 'light'>(() => {
    const mode = settings().theme;
    if (mode === 'system') return systemDark() ? 'dark' : 'light';
    return mode;
  });

  // Theme: reflect the resolved mode on <html> and the browser chrome.
  createEffect(() => {
    const theme = resolvedTheme();
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'light' ? '#f7f7fc' : '#0c0d11');
  });

  // Accent: either a fixed preset or the palette pulled from the current artwork.
  createEffect(() => {
    const choice = settings().accent;
    const light = resolvedTheme() === 'light';
    const palette = choice === 'artwork' ? artworkPalette() : ACCENT_PRESETS[choice]?.palette || DEFAULT_PALETTE;
    applyPaletteToDocument(palette, light);
  });

  createEffect(() => {
    const track = player.currentTrack();
    void syncArtworkPalette(track);
  });

  createEffect(() => {
    document.title = VIEW_TITLES[ui.view()] || 'SongBuddy';
  });

  // Player surface prefs are expressed as body classes, mirroring the classic
  // shell so Stage, LyricsView, MiniPlayer and parity.css share one contract.
  createEffect(() => {
    const prefs = playerUiSettings();
    const body = document.body;
    body.classList.toggle('v2-cover-full', prefs.coverStyle === 'full');
    (['short', 'medium', 'long'] as const).forEach((fade) => {
      body.classList.toggle(`v2-cover-fade-${fade}`, prefs.coverFade === fade);
    });
    body.classList.toggle('v2-whole-cover', prefs.wholeCover);
    body.classList.toggle('v2-lyrics-art-beside', prefs.albumArtBesideLyrics);
    body.classList.toggle('v2-mini-compact', prefs.miniPlayer === 'compact');
    body.classList.toggle('v2-autohide-controls', prefs.autoHideControls);
  });

  onCleanup(() => {
    const body = document.body;
    [
      'v2-cover-full',
      'v2-cover-fade-short',
      'v2-cover-fade-medium',
      'v2-cover-fade-long',
      'v2-whole-cover',
      'v2-lyrics-art-beside',
      'v2-mini-compact',
      'v2-autohide-controls',
      'v2-controls-hidden',
    ].forEach((name) => body.classList.remove(name));
  });

  onMount(() => {
    const onSchemeChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    darkQuery.addEventListener('change', onSchemeChange);

    const checkServer = async () => {
      const result = await testServerConnection(getApiBase(), 6000);
      ui.setServerOnline(result.ok);
    };

    void checkServer();
    const poll = window.setInterval(() => {
      if (document.visibilityState === 'visible') void checkServer();
    }, 45000);

    const onOnline = () => void checkServer();
    const onOffline = () => ui.setServerOnline(false);
    const onServerChanged = () => void checkServer();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void checkServer();
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('songbuddy:server-changed', onServerChanged);
    document.addEventListener('visibilitychange', onVisibility);

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      if (isTypingTarget(event.target)) return;
      if (overlayOpen()) return;

      const key = event.key;

      if (key === ' ' || event.code === 'Space') {
        const target = event.target instanceof HTMLElement ? event.target : null;
        if (target?.closest('button, a, [role="button"], [role="switch"], [role="tab"]')) return;
        const track = player.currentTrack();
        if (!track) return;
        event.preventDefault();
        player.togglePlay();
        return;
      }

      if (key === '/') {
        event.preventDefault();
        openSearch({ focus: true });
        return;
      }

      if (key === 'l' || key === 'L') {
        const track = player.currentTrack();
        if (!track || player.mode() === 'radio' || isRadioTrack(track)) return;
        event.preventDefault();
        const saved = toggleLike(track);
        toast(saved ? 'Saved to Liked Songs' : 'Removed from Liked Songs');
        return;
      }

      if (key === 'q' || key === 'Q') {
        if (!player.currentTrack()) return;
        event.preventDefault();
        openQueueDrawer();
      }
    };
    window.addEventListener('keydown', onKeyDown);

    onCleanup(() => {
      darkQuery.removeEventListener('change', onSchemeChange);
      window.clearInterval(poll);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('songbuddy:server-changed', onServerChanged);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('keydown', onKeyDown);
    });
  });

  return (
    <div class="app-shell" classList={{ 'has-player': Boolean(player.currentTrack()) }}>
      <a class="skip-link" href="#main-content">
        Skip to content
      </a>

      <Sidebar />

      <div class="app-main">
        <MobileHeader />
        <main class="app-content" id="main-content">
          <Switch>
            <Match when={ui.view() === 'home'}>
              <Home />
            </Match>
            <Match when={ui.view() === 'search'}>
              <Search />
            </Match>
            <Match when={ui.view() === 'library'}>
              <Library />
            </Match>
            <Match when={ui.view() === 'playlist'}>
              <Playlist />
            </Match>
            <Match when={ui.view() === 'radio'}>
              <Radio />
            </Match>
            <Match when={ui.view() === 'settings'}>
              <Settings />
            </Match>
          </Switch>
        </main>
      </div>

      <MobileNav />
      <MiniPlayer />
      <Stage />
      <QueueDrawer />
      <ActionSheet />
      <AddToPlaylistSheet />
      <SleepTimerSheet />
      <ToastHost />
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary
      fallback={(error, reset) => (
        <div class="fatal-error" role="alert">
          <BrandMark />
          <h1>SongBuddy hit a wrong note</h1>
          <p>{error instanceof Error ? error.message : String(error)}</p>
          <div class="fatal-error-actions">
            <button type="button" class="btn btn-primary" onClick={reset}>
              Try again
            </button>
            <button
              type="button"
              class="btn btn-soft"
              onClick={() => {
                navigate('home');
                reset();
              }}
            >
              Back to home
            </button>
          </div>
        </div>
      )}
    >
      <Shell />
      <Welcome />
      <Onboarding />
    </ErrorBoundary>
  );
}
