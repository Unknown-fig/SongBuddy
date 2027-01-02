import { createEffect, createSignal, onCleanup, Show } from 'solid-js';
import { Portal } from 'solid-js/web';
import {
  ChevronDown,
  CircleAlert,
  Disc3,
  Heart,
  ListMusic,
  LoaderCircle,
  MicVocal,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Share2,
  Shuffle,
  SkipBack,
  SkipForward,
  Sparkles,
  Timer,
} from 'lucide-solid';
import { player } from '../stores/player';
import { playerUiSettings } from '../stores/playerPrefs';
import { isLiked, toggleLike } from '../stores/library';
import {
  closeStage,
  openSleepSheet,
  setStagePageValue,
  setStageTabValue,
  toast,
  ui,
} from '../stores/ui';
import { formatTime } from '../lib/format';
import { shareTrackWithFeedback } from '../lib/share';
import { lockScroll, unlockScroll } from '../lib/scrollLock';
import Artwork from './Artwork';
import LyricsView from './LyricsView';
import QueueList from './QueueList';

export default function Stage() {
  let queuePanelRef: HTMLElement | undefined;
  const [controlsHidden, setControlsHidden] = createSignal(false);

  const isRadio = () => player.mode() === 'radio';

  createEffect(() => {
    if (!ui.stageOpen()) return;
    lockScroll();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeStage();
      }
    };
    window.addEventListener('keydown', onKey, true);
    onCleanup(() => {
      window.removeEventListener('keydown', onKey, true);
      unlockScroll();
    });
  });

  createEffect(() => {
    if (ui.stageOpen() && !player.currentTrack()) closeStage();
  });

  // ---- Auto-hide controls (mirrors the classic mobile player pager) --------
  let autoHideTimer: number | undefined;

  function clearAutoHideTimer() {
    if (autoHideTimer !== undefined) {
      window.clearTimeout(autoHideTimer);
      autoHideTimer = undefined;
    }
  }

  function schedulePlayerAutoHide() {
    clearAutoHideTimer();
    setControlsHidden(false);
    const prefs = playerUiSettings();
    if (!prefs.autoHideControls) return;
    if (!ui.stageOpen() || !player.isPlaying()) return;
    const page = ui.stagePage();
    if (page !== 'now' && page !== 'lyrics') return;
    const delay = Math.max(400, Number(prefs.autoHideDelay) || 5000);
    autoHideTimer = window.setTimeout(() => {
      autoHideTimer = undefined;
      const latest = playerUiSettings();
      if (!latest.autoHideControls || !ui.stageOpen() || !player.isPlaying()) return;
      const currentPage = ui.stagePage();
      if (currentPage !== 'now' && currentPage !== 'lyrics') return;
      setControlsHidden(true);
    }, delay);
  }

  function revealPlayerControls() {
    setControlsHidden(false);
    schedulePlayerAutoHide();
  }

  createEffect(() => {
    // Dependencies that should restart the idle countdown.
    ui.stageOpen();
    ui.stagePage();
    player.isPlaying();
    player.currentTrack()?.id;
    const prefs = playerUiSettings();
    prefs.autoHideControls;
    prefs.autoHideDelay;
    if (!ui.stageOpen()) {
      clearAutoHideTimer();
      setControlsHidden(false);
      return;
    }
    schedulePlayerAutoHide();
  });

  createEffect(() => {
    const hidden = ui.stageOpen() && controlsHidden();
    document.body.classList.toggle('v2-controls-hidden', hidden);
    onCleanup(() => document.body.classList.remove('v2-controls-hidden'));
  });

  onCleanup(() => {
    clearAutoHideTimer();
    document.body.classList.remove('v2-controls-hidden');
  });

  const progressPct = () => {
    const d = player.duration();
    if (!d || d <= 0) return 0;
    return Math.min(100, Math.max(0, (player.currentTime() / d) * 100));
  };

  const playLabel = () => (player.isPlaying() ? 'Pause' : 'Play');

  const showQueue = () => {
    setStageTabValue('queue');
    window.setTimeout(() => {
      queuePanelRef?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 40);
  };

  const sleepLabel = () => {
    if (player.sleepMode() === 'end') return 'Sleep · end of track';
    if (!player.sleepEndsAt()) return 'Sleep timer';
    const remaining = player.sleepRemainingLabel();
    return remaining ? `Sleep ${remaining}` : 'Sleep timer';
  };

  const repeatLabel = () =>
    player.repeat() === 'one' ? 'Repeat this song' : player.repeat() === 'all' ? 'Repeat queue' : 'Repeat off';

  const prefs = playerUiSettings;

  return (
    <Show when={ui.stageOpen() && player.currentTrack()}>
      {(track) => (
        <Portal>
          <div
            class="stage-layer"
            classList={{
              'is-controls-hidden': controlsHidden(),
              'is-cover-full': prefs().coverStyle === 'full',
              'is-whole-cover': prefs().wholeCover,
            }}
            data-stage-page={ui.stagePage()}
            role="dialog"
            aria-modal="true"
            aria-label="Now playing"
            onPointerDown={revealPlayerControls}
            onPointerMove={revealPlayerControls}
            onFocusIn={revealPlayerControls}
            onKeyDown={revealPlayerControls}
          >
            <div class="stage-backdrop" aria-hidden="true">
              <Artwork src={track().thumbnail} title={track().title} artist={track().artist} class="stage-bg-art" eager alt="" />
            </div>
            <div class="stage-veil" aria-hidden="true" />

            <div class="stage-stage">
              <header class="stage-top">
                <button type="button" class="stage-collapse" onClick={() => closeStage()} aria-label="Minimize player">
                  <ChevronDown size={24} />
                </button>
                <div class="stage-top-label">
                  <span class="stage-top-eyebrow">{isRadio() ? 'Live radio' : 'Now playing'}</span>
                  <Show when={!isRadio() && player.mixActive()}>
                    <span class="stage-mix-chip">
                      <Sparkles size={13} />
                      AutoMix on
                    </span>
                  </Show>
                </div>
                <div class="stage-top-actions">
                  <button
                    type="button"
                    class="stage-sleep-btn"
                    classList={{ active: player.sleepActive() }}
                    aria-label={sleepLabel()}
                    title="Sleep timer"
                    onClick={() => openSleepSheet()}
                  >
                    <Timer size={16} />
                    <span class="stage-sleep-label">{sleepLabel()}</span>
                  </button>
                </div>
              </header>

              <nav class="stage-mobile-pager" role="tablist" aria-label="Player pages">
                <button
                  type="button"
                  role="tab"
                  class="stage-pager-tab"
                  classList={{ active: ui.stagePage() === 'now' }}
                  aria-selected={ui.stagePage() === 'now'}
                  onClick={() => setStagePageValue('now')}
                >
                  <Disc3 size={16} />
                  <span>Now</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  class="stage-pager-tab"
                  classList={{ active: ui.stagePage() === 'queue' }}
                  aria-selected={ui.stagePage() === 'queue'}
                  onClick={() => setStagePageValue('queue')}
                >
                  <ListMusic size={16} />
                  <span>Queue</span>
                  <Show when={player.queue().length > 0}>
                    <span class="stage-pager-count">{player.queue().length}</span>
                  </Show>
                </button>
                <button
                  type="button"
                  role="tab"
                  class="stage-pager-tab"
                  classList={{ active: ui.stagePage() === 'lyrics' }}
                  aria-selected={ui.stagePage() === 'lyrics'}
                  onClick={() => setStagePageValue('lyrics')}
                >
                  <MicVocal size={16} />
                  <span>Lyrics</span>
                </button>
              </nav>

              <div class="stage-body">
                <section class="stage-left" aria-label="Now playing details">
                  <div class="stage-art-wrap">
                    <span class="stage-art-halo" aria-hidden="true" />
                    <Artwork
                      src={track().thumbnail}
                      title={track().title}
                      artist={track().artist}
                      class="stage-art"
                      eager
                    />
                    <Show when={isRadio()}>
                      <span class="stage-live-badge">
                        <span class="live-pulse" aria-hidden="true" />
                        LIVE
                      </span>
                    </Show>
                  </div>

                  <div class="stage-info">
                    <div class="stage-heading">
                      <div class="stage-heading-text">
                        <h1 class="stage-title">{track().title}</h1>
                        <p class="stage-artist">{track().artist}</p>
                        <Show when={track().album}>
                          <p class="stage-album">{track().album}</p>
                        </Show>
                      </div>
                      <Show when={!isRadio()}>
                        <button
                          type="button"
                          class="stage-heart like-btn"
                          classList={{ 'is-liked': isLiked(track().id) }}
                          aria-label={isLiked(track().id) ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
                          aria-pressed={isLiked(track().id)}
                          title={isLiked(track().id) ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
                          onClick={() => {
                            const saved = toggleLike(track());
                            toast(saved ? 'Saved to Liked Songs' : 'Removed from Liked Songs');
                          }}
                        >
                          <Heart size={22} />
                        </button>
                      </Show>
                    </div>

                    <Show
                      when={!isRadio()}
                      fallback={
                        <div class="stage-live-line">
                          <span class="live-pulse" aria-hidden="true" />
                          <span>You’re listening live — the broadcast never stops.</span>
                        </div>
                      }
                    >
                      <div class="stage-seek">
                        <input
                          type="range"
                          class="seek-slider seek-slider-lg"
                          min="0"
                          max={Math.max(player.duration(), 0.1)}
                          step="0.1"
                          value={Math.min(player.currentTime(), Math.max(player.duration(), 0))}
                          style={`--seek-pct:${progressPct()}%`}
                          aria-label="Seek"
                          disabled={player.duration() <= 0}
                          onInput={(event) => player.seek(Number(event.currentTarget.value))}
                        />
                        <div class="stage-seek-times">
                          <span>{formatTime(player.currentTime())}</span>
                          <span>{formatTime(player.duration())}</span>
                        </div>
                      </div>
                    </Show>

                    <div class="stage-transport" role="group" aria-label="Playback controls">
                      <button
                        type="button"
                        class="stage-ctrl stage-ctrl-side"
                        classList={{ active: player.shuffle() }}
                        disabled={isRadio()}
                        aria-label={`Shuffle ${player.shuffle() ? 'on' : 'off'}`}
                        aria-pressed={player.shuffle()}
                        title="Shuffle"
                        onClick={() => player.toggleShuffle()}
                      >
                        <Shuffle size={20} />
                      </button>
                      <button
                        type="button"
                        class="stage-ctrl"
                        disabled={isRadio()}
                        aria-label="Previous track"
                        title="Previous"
                        onClick={() => player.prev()}
                      >
                        <SkipBack size={26} fill="currentColor" />
                      </button>
                      <button
                        type="button"
                        class="stage-play"
                        aria-label={playLabel()}
                        title={playLabel()}
                        onClick={() => player.togglePlay()}
                      >
                        <Show
                          when={player.isLoading()}
                          fallback={
                            <Show when={player.isPlaying()} fallback={<Play size={30} fill="currentColor" />}>
                              <Pause size={30} fill="currentColor" />
                            </Show>
                          }
                        >
                          <LoaderCircle size={30} class="spin" />
                        </Show>
                      </button>
                      <button
                        type="button"
                        class="stage-ctrl"
                        disabled={isRadio()}
                        aria-label="Next track"
                        title="Next"
                        onClick={() => void player.next()}
                      >
                        <SkipForward size={26} fill="currentColor" />
                      </button>
                      <button
                        type="button"
                        class="stage-ctrl stage-ctrl-side"
                        classList={{ active: player.repeat() !== 'off' }}
                        disabled={isRadio()}
                        aria-label={repeatLabel()}
                        title={repeatLabel()}
                        onClick={() => player.cycleRepeat()}
                      >
                        <Show when={player.repeat() === 'one'} fallback={<Repeat size={20} />}>
                          <Repeat1 size={20} />
                        </Show>
                      </button>
                    </div>

                    <Show when={player.error()}>
                      <div class="player-error" role="alert">
                        <CircleAlert size={17} />
                        <span>{player.error()}</span>
                        <button
                          type="button"
                          class="player-error-retry"
                          onClick={() => player.retry()}
                        >
                          Retry
                        </button>
                      </div>
                    </Show>

                    <div class="stage-actions" role="group" aria-label="Track actions">
                      <Show when={!isRadio()}>
                        <button
                          type="button"
                          class="stage-action"
                          classList={{ active: isLiked(track().id) }}
                          aria-pressed={isLiked(track().id)}
                          onClick={() => {
                            const saved = toggleLike(track());
                            toast(saved ? 'Saved to Liked Songs' : 'Removed from Liked Songs');
                          }}
                        >
                          <Heart size={18} />
                          <span>{isLiked(track().id) ? 'Saved' : 'Save'}</span>
                        </button>
                        <button type="button" class="stage-action" onClick={showQueue}>
                          <ListMusic size={18} />
                          <span>Queue</span>
                        </button>
                      </Show>
                      <button
                        type="button"
                        class="stage-action"
                        onClick={() => void shareTrackWithFeedback(track())}
                      >
                        <Share2 size={18} />
                        <span>Share</span>
                      </button>
                      <Show when={!isRadio()}>
                        <button
                          type="button"
                          class="stage-action stage-action-mix"
                          classList={{ active: player.mixActive() }}
                          disabled={player.mixLoading()}
                          onClick={() => void player.startAutoMix(track())}
                        >
                          <Show when={player.mixLoading()} fallback={<Sparkles size={18} />}>
                            <LoaderCircle size={18} class="spin" />
                          </Show>
                          <span>Start AutoMix</span>
                        </button>
                      </Show>
                    </div>
                  </div>
                </section>

                <section class="stage-right" ref={queuePanelRef} aria-label="Lyrics and queue">
                  <div class="stage-tabs" role="tablist" aria-label="Now playing panels">
                    <button
                      type="button"
                      role="tab"
                      id="stage-tab-lyrics"
                      class="stage-tab"
                      classList={{ active: ui.stageTab() === 'lyrics' }}
                      aria-selected={ui.stageTab() === 'lyrics'}
                      aria-controls="stage-panel"
                      onClick={() => setStageTabValue('lyrics')}
                    >
                      <MicVocal size={17} />
                      Lyrics
                    </button>
                    <button
                      type="button"
                      role="tab"
                      id="stage-tab-queue"
                      class="stage-tab"
                      classList={{ active: ui.stageTab() === 'queue' }}
                      aria-selected={ui.stageTab() === 'queue'}
                      aria-controls="stage-panel"
                      onClick={() => setStageTabValue('queue')}
                    >
                      <ListMusic size={17} />
                      Up next
                      <span class="stage-tab-count">{player.queue().length}</span>
                    </button>
                  </div>
                  <div
                    class="stage-panel"
                    id="stage-panel"
                    role="tabpanel"
                    aria-labelledby={ui.stageTab() === 'lyrics' ? 'stage-tab-lyrics' : 'stage-tab-queue'}
                  >
                    <Show when={ui.stageTab() === 'lyrics'} fallback={<QueueList />}>
                      <LyricsView />
                    </Show>
                  </div>
                </section>
              </div>
            </div>
          </div>
        </Portal>
      )}
    </Show>
  );
}
