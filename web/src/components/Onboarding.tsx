import { createEffect, createSignal, For, onCleanup, onMount, Show, Switch, Match } from 'solid-js';
import {
  ArrowLeft,
  ArrowRight,
  Bell,
  Check,
  ListMusic,
  LoaderCircle,
  Lock,
  MicVocal,
  Pause,
  Play,
  Search,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Sparkles,
  Zap,
} from 'lucide-solid';
import type { NotifyState } from '../types';
import { lockScroll, unlockScroll } from '../lib/scrollLock';
import {
  backOnboarding,
  completeOnboarding,
  nextOnboarding,
  notifyState,
  onboardingOpen,
  onboardingStep,
  ONBOARDING_STEP_COUNT,
  refreshNotificationState,
  requestNotifications,
} from '../stores/onboarding';

interface StepMeta {
  eyebrow: string;
  title: string;
  desc: string;
}

const STEPS: StepMeta[] = [
  {
    eyebrow: 'Welcome to SongBuddy',
    title: 'Your music, with a buddy who knows every word.',
    desc: 'Search a song, paste a link or explore the feed — SongBuddy queues the rest, keeps lyrics in time and mixes what comes next.',
  },
  {
    eyebrow: 'Stay in the loop',
    title: 'Let the music keep playing in the background.',
    desc: 'Allow notifications so SongBuddy can show playback controls on your lock screen and in your notification shade.',
  },
  {
    eyebrow: 'How playback works',
    title: 'Tap a song. Your queue does the rest.',
    desc: 'Playback starts right away and keeps rolling with a radio queue built around what you’re listening to.',
  },
  {
    eyebrow: 'Lyrics that keep up',
    title: 'Every word, right on time.',
    desc: 'SongBuddy finds synced lyrics for the track that’s playing, highlights each line as it lands, and lets you nudge timing whenever a song drifts.',
  },
];

const NOTIFY_COPY: Record<NotifyState, string> = {
  off: "Notifications are off. Turn them on to see what's playing.",
  requesting: 'Waiting for your answer…',
  granted: 'Notifications are on. Playback controls will show up on your lock screen and in the notification shade.',
  denied: 'Notifications are blocked for SongBuddy right now. You can still allow them later in your device settings.',
  unsupported: "This device can't show system notifications — playback still works inside the app.",
};

function isFocusableVisible(el: HTMLElement | null): el is HTMLElement {
  if (!el) return false;
  if ((el as HTMLButtonElement).disabled) return false;
  if (el.getAttribute('aria-hidden') === 'true') return false;
  if (el.hasAttribute('hidden')) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  return el.getClientRects().length > 0;
}

export default function Onboarding() {
  return (
    <Show when={onboardingOpen()}>
      <OnboardingLayer />
    </Show>
  );
}

function OnboardingLayer() {
  let layerEl: HTMLDivElement | undefined;
  let stageEl: HTMLDivElement | undefined;
  let nextBtn: HTMLButtonElement | undefined;
  let backBtn: HTMLButtonElement | undefined;
  let notifyBtn: HTMLButtonElement | undefined;

  let previousFocus: HTMLElement | null = null;
  let previousAriaHidden: string | null = null;
  const [announce, setAnnounce] = createSignal('');

  const step = () => onboardingStep();
  const meta = () => STEPS[step()] || STEPS[0];
  const isLast = () => step() >= ONBOARDING_STEP_COUNT - 1;
  const notify = () => notifyState();
  const showNotifyButton = () => {
    const state = notify();
    return state === 'off' || state === 'denied' || state === 'requesting';
  };
  const notifyButtonLabel = () => {
    const state = notify();
    if (state === 'requesting') return 'Waiting for permission…';
    if (state === 'denied') return 'Try again';
    return 'Allow notifications';
  };

  function focusNext() {
    try {
      nextBtn?.focus({ preventScroll: true });
    } catch {
      // Focus is best-effort.
    }
  }

  function getFocusables(): HTMLElement[] {
    if (!layerEl) return [];
    const nodes = Array.from(
      layerEl.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'),
    );
    return nodes.filter((el) => isFocusableVisible(el));
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (!onboardingOpen()) return;
    if (event.key === 'Escape') {
      if (event.repeat) return;
      event.preventDefault();
      event.stopPropagation();
      completeOnboarding();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusables = getFocusables();
    if (!focusables.length) {
      event.preventDefault();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (!active || !(active instanceof HTMLElement) || !focusables.includes(active)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus({ preventScroll: true });
      return;
    }
    if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus({ preventScroll: true });
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus({ preventScroll: true });
    }
  };

  function goNext() {
    if (isLast()) {
      completeOnboarding();
      return;
    }
    nextOnboarding();
    if (stageEl) stageEl.scrollTop = 0;
    announceStep(step());
    // Moving to page 1 from a hidden Back button: keep focus on Next.
    window.setTimeout(() => {
      const active = document.activeElement;
      if (!active || active === document.body || !layerEl?.contains(active)) focusNext();
    }, 0);
  }

  function goBack() {
    if (step() <= 0) return;
    backOnboarding();
    if (stageEl) stageEl.scrollTop = 0;
    announceStep(step());
    window.setTimeout(() => {
      if (step() === 0) focusNext();
      else if (!layerEl?.contains(document.activeElement)) focusNext();
    }, 0);
  }

  function announceStep(index: number) {
    const info = STEPS[index] || STEPS[0];
    setAnnounce(`Page ${index + 1} of ${ONBOARDING_STEP_COUNT}: ${info.title}`);
  }

  // If the permission button disappears or disables while focused, land keyboard
  // users on Next instead of dropping focus to <body>.
  createEffect(() => {
    const state = notify();
    if (!notifyBtn) return;
    if (document.activeElement !== notifyBtn) return;
    if (state === 'requesting' || state === 'granted' || state === 'unsupported') {
      window.setTimeout(() => {
        if (document.activeElement === notifyBtn) focusNext();
      }, 0);
    }
  });

  onMount(() => {
    const appShell = document.querySelector<HTMLElement>('.app-shell');
    previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (appShell) {
      previousAriaHidden = appShell.getAttribute('aria-hidden');
      appShell.setAttribute('aria-hidden', 'true');
      appShell.inert = true;
    }
    lockScroll();
    document.body.classList.add('v2-onboard-open');
    announceStep(step());
    void refreshNotificationState();
    focusNext();

    const onWindowFocus = () => {
      if (onboardingOpen() && notifyState() !== 'requesting') void refreshNotificationState();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && onboardingOpen() && notifyState() !== 'requesting') {
        void refreshNotificationState();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('focus', onWindowFocus);
    document.addEventListener('visibilitychange', onVisibility);

    onCleanup(() => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('focus', onWindowFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      document.body.classList.remove('v2-onboard-open');
      unlockScroll();
      if (appShell) {
        appShell.inert = false;
        if (previousAriaHidden === null) appShell.removeAttribute('aria-hidden');
        else appShell.setAttribute('aria-hidden', previousAriaHidden);
      }
      let target: HTMLElement | null =
        previousFocus && previousFocus !== document.body && document.contains(previousFocus) && isFocusableVisible(previousFocus)
          ? previousFocus
          : null;
      if (!target) {
        const fallback = Array.from(
          document.querySelectorAll<HTMLElement>(
            '#main-content button, #main-content a[href], .mobile-nav button, .sidebar button, .mini-player button',
          ),
        ).find((el) => isFocusableVisible(el));
        target = fallback || null;
      }
      if (target) {
        try {
          target.focus({ preventScroll: true });
        } catch {
          // ignore
        }
      }
    });
  });

  return (
    <div
      ref={layerEl}
      id="v2-onboarding-overlay"
      class="v2-onboard-overlay"
      data-step={step()}
      role="dialog"
      aria-modal="true"
      aria-labelledby={`v2-onboard-title-${step()}`}
      aria-describedby={`v2-onboard-desc-${step()}`}
      tabIndex={-1}
    >
      <div class="v2-onboard-shell">
        <header class="v2-onboard-top">
          <div class="v2-onboard-top-left">
            <button
              type="button"
              class="v2-onboard-back"
              classList={{ 'is-hidden': step() === 0 }}
              id="v2-onboard-back"
              ref={backBtn}
              aria-label="Previous page"
              disabled={step() === 0}
              onClick={goBack}
            >
              <ArrowLeft size={18} />
            </button>
            <span class="v2-onboard-brand" aria-hidden="true">
              <span class="v2-onboard-brand-mark">
                <svg viewBox="0 0 64 64" fill="none">
                  <path
                    d="M13 36.5c5.2 0 5-12.5 10.2-12.5s4.8 18.5 10 18.5 5-25 10.2-25 4.8 12.5 10 12.5"
                    stroke="currentColor"
                    stroke-width="5.6"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  />
                </svg>
              </span>
              <span>SongBuddy</span>
            </span>
          </div>
          <div class="v2-onboard-top-right">
            <span class="v2-onboard-count" id="v2-onboard-count" aria-hidden="true">
              {step() + 1} / {ONBOARDING_STEP_COUNT}
            </span>
            <button type="button" class="v2-onboard-skip" id="v2-onboard-skip" onClick={() => completeOnboarding()}>
              Skip
            </button>
          </div>
        </header>

        <div class="v2-onboard-stage" id="v2-onboard-stage" ref={stageEl}>
          <Switch>
            <Match when={step() === 0}>
              <section class="v2-onboard-step" data-onboard-step="0">
                <div class="v2-onboard-copy">
                  <p class="v2-onboard-eyebrow">{STEPS[0].eyebrow}</p>
                  <h2 class="v2-onboard-title" id="v2-onboard-title-0">
                    {STEPS[0].title}
                  </h2>
                  <p class="v2-onboard-desc" id="v2-onboard-desc-0">
                    {STEPS[0].desc}
                  </p>
                </div>
                <div class="v2-onboard-visual">
                  <div class="v2-onboard-hero" aria-hidden="true">
                    <div class="v2-onboard-hero-card">
                      <div class="v2-onboard-hero-art">
                        <span class="v2-onboard-hero-note">
                          <MicVocal size={26} />
                        </span>
                        <span class="v2-onboard-eq">
                          <i />
                          <i />
                          <i />
                          <i />
                          <i />
                        </span>
                      </div>
                      <div class="v2-onboard-hero-meta">
                        <span class="v2-onboard-kicker">Now playing</span>
                        <strong>SongBuddy Radio</strong>
                        <span>Up next · AutoMix queued</span>
                      </div>
                      <div class="v2-onboard-hero-progress">
                        <span />
                      </div>
                      <div class="v2-onboard-hero-controls">
                        <span class="v2-onboard-hero-ctrl">
                          <SkipBack size={16} />
                        </span>
                        <span class="v2-onboard-hero-ctrl is-main">
                          <Pause size={18} />
                        </span>
                        <span class="v2-onboard-hero-ctrl">
                          <SkipForward size={16} />
                        </span>
                      </div>
                    </div>
                    <span class="v2-onboard-float v2-onboard-float-a">
                      <MicVocal size={12} />
                      Synced lyrics
                    </span>
                    <span class="v2-onboard-float v2-onboard-float-b">
                      <Zap size={12} />
                      AutoMix
                    </span>
                    <span class="v2-onboard-float v2-onboard-float-c">
                      <ListMusic size={12} />
                      Queue ready
                    </span>
                  </div>
                </div>
                <ul class="v2-onboard-points">
                  <li class="v2-onboard-point">
                    <span class="v2-onboard-point-icon" aria-hidden="true">
                      <Search size={16} />
                    </span>
                    <span class="v2-onboard-point-copy">
                      <strong>Find it your way</strong>
                      <span>Search by name, paste a link, or start from the Home feed.</span>
                    </span>
                  </li>
                  <li class="v2-onboard-point">
                    <span class="v2-onboard-point-icon" aria-hidden="true">
                      <Zap size={16} />
                    </span>
                    <span class="v2-onboard-point-copy">
                      <strong>Built for long sessions</strong>
                      <span>Queue, Save, Share and AutoMix stay one tap away.</span>
                    </span>
                  </li>
                </ul>
              </section>
            </Match>

            <Match when={step() === 1}>
              <section class="v2-onboard-step" data-onboard-step="1">
                <div class="v2-onboard-copy">
                  <p class="v2-onboard-eyebrow">{STEPS[1].eyebrow}</p>
                  <h2 class="v2-onboard-title" id="v2-onboard-title-1">
                    {STEPS[1].title}
                  </h2>
                  <p class="v2-onboard-desc" id="v2-onboard-desc-1">
                    {STEPS[1].desc}
                  </p>
                </div>
                <div class="v2-onboard-visual">
                  <div class="v2-onboard-perm-card" data-notify-state={notify()}>
                    <div class="v2-onboard-perm-top">
                      <span class="v2-onboard-perm-bell" aria-hidden="true">
                        <Bell size={20} />
                      </span>
                      <span class="v2-onboard-perm-copy">
                        <strong>SongBuddy notifications</strong>
                        <span>Playback controls · Lock screen &amp; shade</span>
                      </span>
                    </div>
                    <div class="v2-onboard-perm-preview" aria-hidden="true">
                      <span class="v2-onboard-perm-art">
                        <MicVocal size={18} />
                      </span>
                      <span class="v2-onboard-perm-lines">
                        <i />
                        <i />
                      </span>
                      <span class="v2-onboard-perm-play">
                        <Pause size={14} />
                      </span>
                    </div>
                    <p class="v2-onboard-perm-status" id="v2-onboard-notify-status" aria-live="polite">
                      {NOTIFY_COPY[notify()] || NOTIFY_COPY.off}
                    </p>
                    <div class="v2-onboard-perm-actions">
                      <Show when={showNotifyButton()}>
                        <button
                          type="button"
                          class="v2-onboard-notify-btn"
                          id="v2-onboard-notify-btn"
                          ref={notifyBtn}
                          disabled={notify() === 'requesting'}
                          aria-busy={notify() === 'requesting' ? 'true' : 'false'}
                          onClick={() => void requestNotifications()}
                        >
                          <Show when={notify() === 'requesting'} fallback={<Bell size={17} />}>
                            <LoaderCircle size={17} class="spin" />
                          </Show>
                          <span id="v2-onboard-notify-btn-label">{notifyButtonLabel()}</span>
                        </button>
                      </Show>
                      <Show when={notify() === 'granted'}>
                        <span class="v2-onboard-notify-done" id="v2-onboard-notify-done" role="status">
                          <Check size={17} />
                          Notifications on
                        </span>
                      </Show>
                    </div>
                    <p class="v2-onboard-perm-foot">
                      Skip for now if you'd rather not — you can turn this on later in your device settings.
                    </p>
                  </div>
                </div>
                <ul class="v2-onboard-points">
                  <li class="v2-onboard-point">
                    <span class="v2-onboard-point-icon" aria-hidden="true">
                      <Lock size={16} />
                    </span>
                    <span class="v2-onboard-point-copy">
                      <strong>Lock-screen &amp; shade controls</strong>
                      <span>Play, pause and skip without reopening SongBuddy.</span>
                    </span>
                  </li>
                  <li class="v2-onboard-point">
                    <span class="v2-onboard-point-icon" aria-hidden="true">
                      <Bell size={16} />
                    </span>
                    <span class="v2-onboard-point-copy">
                      <strong>Now-playing at a glance</strong>
                      <span>See the current track and artwork while you use other apps.</span>
                    </span>
                  </li>
                </ul>
              </section>
            </Match>

            <Match when={step() === 2}>
              <section class="v2-onboard-step" data-onboard-step="2">
                <div class="v2-onboard-copy">
                  <p class="v2-onboard-eyebrow">{STEPS[2].eyebrow}</p>
                  <h2 class="v2-onboard-title" id="v2-onboard-title-2">
                    {STEPS[2].title}
                  </h2>
                  <p class="v2-onboard-desc" id="v2-onboard-desc-2">
                    {STEPS[2].desc}
                  </p>
                </div>
                <div class="v2-onboard-visual">
                  <div class="v2-onboard-player" aria-hidden="true">
                    <div class="v2-onboard-player-head">
                      <div class="v2-onboard-player-art">
                        <MicVocal size={22} />
                      </div>
                      <div class="v2-onboard-player-meta">
                        <span class="v2-onboard-kicker">Now playing</span>
                        <strong>SongBuddy Radio</strong>
                        <span>Up next · AutoMix queued</span>
                      </div>
                      <div class="v2-onboard-eq v2-onboard-eq-sm">
                        <i />
                        <i />
                        <i />
                        <i />
                      </div>
                    </div>
                    <div class="v2-onboard-player-track">
                      <span />
                    </div>
                    <div class="v2-onboard-player-controls">
                      <span class="v2-onboard-ctrl">
                        <SkipBack size={15} />
                      </span>
                      <span class="v2-onboard-ctrl is-main">
                        <Pause size={17} />
                      </span>
                      <span class="v2-onboard-ctrl">
                        <SkipForward size={15} />
                      </span>
                      <span class="v2-onboard-player-chip">
                        <ListMusic size={13} />
                        Queue
                      </span>
                    </div>
                  </div>
                </div>
                <ul class="v2-onboard-points">
                  <li class="v2-onboard-point">
                    <span class="v2-onboard-point-icon" aria-hidden="true">
                      <Play size={16} />
                    </span>
                    <span class="v2-onboard-point-copy">
                      <strong>Stream instantly</strong>
                      <span>Pick a song and it starts playing right in the app.</span>
                    </span>
                  </li>
                  <li class="v2-onboard-point">
                    <span class="v2-onboard-point-icon" aria-hidden="true">
                      <SlidersHorizontal size={16} />
                    </span>
                    <span class="v2-onboard-point-copy">
                      <strong>Controls everywhere</strong>
                      <span>Mini-player, notification and lock-screen controls stay in sync.</span>
                    </span>
                  </li>
                  <li class="v2-onboard-point">
                    <span class="v2-onboard-point-icon" aria-hidden="true">
                      <ListMusic size={16} />
                    </span>
                    <span class="v2-onboard-point-copy">
                      <strong>Queue, Save, Share, AutoMix</strong>
                      <span>Line up what's next, keep favourites and blend tracks seamlessly.</span>
                    </span>
                  </li>
                </ul>
              </section>
            </Match>

            <Match when={step() === 3}>
              <section class="v2-onboard-step" data-onboard-step="3">
                <div class="v2-onboard-copy">
                  <p class="v2-onboard-eyebrow">{STEPS[3].eyebrow}</p>
                  <h2 class="v2-onboard-title" id="v2-onboard-title-3">
                    {STEPS[3].title}
                  </h2>
                  <p class="v2-onboard-desc" id="v2-onboard-desc-3">
                    {STEPS[3].desc}
                  </p>
                </div>
                <div class="v2-onboard-visual">
                  <div class="v2-onboard-lyrics" aria-hidden="true">
                    <div class="v2-onboard-lyrics-top">
                      <span class="v2-onboard-lyrics-pill">Synced lyrics</span>
                      <span class="v2-onboard-lyrics-time">0:42</span>
                    </div>
                    <div class="v2-onboard-lyrics-lines">
                      <p class="is-past">Lights are low, the city hums along</p>
                      <p class="is-active">
                        Every beat lands right where it <mark>belongs</mark>
                      </p>
                      <p class="is-next">Hold the moment, let the chorus rise</p>
                      <p class="is-far">We can take our time tonight</p>
                    </div>
                    <div class="v2-onboard-lyrics-tools">
                      <span class="v2-onboard-lyric-chip">Tap a line to jump</span>
                      <span class="v2-onboard-lyric-chip is-ink">+0.5s timing</span>
                    </div>
                  </div>
                </div>
                <ul class="v2-onboard-points">
                  <li class="v2-onboard-point">
                    <span class="v2-onboard-point-icon" aria-hidden="true">
                      <MicVocal size={16} />
                    </span>
                    <span class="v2-onboard-point-copy">
                      <strong>Word-by-word sync</strong>
                      <span>Line and word highlights move with the vocal, not just the clock.</span>
                    </span>
                  </li>
                  <li class="v2-onboard-point">
                    <span class="v2-onboard-point-icon" aria-hidden="true">
                      <Play size={16} />
                    </span>
                    <span class="v2-onboard-point-copy">
                      <strong>Tap a line to jump</strong>
                      <span>Tap any lyric to move playback straight to that moment.</span>
                    </span>
                  </li>
                  <li class="v2-onboard-point">
                    <span class="v2-onboard-point-icon" aria-hidden="true">
                      <Sparkles size={16} />
                    </span>
                    <span class="v2-onboard-point-copy">
                      <strong>Your timing &amp; sources</strong>
                      <span>Adjust offset, text size and lyric providers in Settings → Lyrics.</span>
                    </span>
                  </li>
                </ul>
              </section>
            </Match>
          </Switch>
        </div>

        <footer class="v2-onboard-footer">
          <div
            class="v2-onboard-dots"
            id="v2-onboard-dots"
            role="progressbar"
            aria-label="Onboarding progress"
            aria-valuemin="1"
            aria-valuemax={ONBOARDING_STEP_COUNT}
            aria-valuenow={step() + 1}
            aria-valuetext={`Page ${step() + 1} of ${ONBOARDING_STEP_COUNT}`}
          >
            <For each={Array.from({ length: ONBOARDING_STEP_COUNT })}>
              {(_, i) => (
                <span
                  class="v2-onboard-dot"
                  classList={{ 'is-active': i() === step(), 'is-done': i() < step() }}
                  aria-hidden="true"
                />
              )}
            </For>
          </div>
          <button
            type="button"
            class="v2-onboard-next"
            id="v2-onboard-next"
            ref={nextBtn}
            aria-label={isLast() ? 'Start listening' : `Next page, ${step() + 2} of ${ONBOARDING_STEP_COUNT}`}
            onClick={goNext}
          >
            <span id="v2-onboard-next-label">{isLast() ? 'Start listening' : 'Next'}</span>
            <Show when={!isLast()} fallback={<Check size={17} />}>
              <ArrowRight size={17} />
            </Show>
          </button>
        </footer>

        <div class="v2-onboard-live" id="v2-onboard-live" aria-live="polite" aria-atomic="true">
          {announce()}
        </div>
      </div>
    </div>
  );
}
