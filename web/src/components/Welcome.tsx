import { createSignal, onCleanup, onMount, Show } from 'solid-js';
import { prefersReducedMotion } from '../lib/motion';
import { lockScroll, unlockScroll } from '../lib/scrollLock';
import { dismissWelcome, welcomeOpen } from '../stores/onboarding';
import { navigate, toast } from '../stores/ui';
import WelcomeShapes from './WelcomeShapes';

const LEAVE_MS = 190;
const LEAVE_MS_REDUCED = 0;

function WelcomeLayer() {
  let layerEl: HTMLDivElement | undefined;
  let linkEl: HTMLButtonElement | undefined;
  let ctaEl: HTMLButtonElement | undefined;
  let leaveTimer = 0;
  let signInTimer = 0;
  let previousFocus: HTMLElement | null = null;
  let previousAriaHidden: string | null = null;
  const [leaving, setLeaving] = createSignal(false);

  const leave = (after?: () => void) => {
    if (leaving()) return;
    setLeaving(true);
    const delay = prefersReducedMotion() ? LEAVE_MS_REDUCED : LEAVE_MS;
    leaveTimer = window.setTimeout(() => {
      dismissWelcome();
      after?.();
    }, delay);
  };

  const getStarted = () => leave();

  const goToSignIn = () => {
    leave(() => {
      navigate('settings');
      toast('Sign in from classic SongBuddy — the link is in Settings.', { duration: 4800 });
      signInTimer = window.setTimeout(() => {
        document.getElementById('settings-streaming-card')?.scrollIntoView({
          block: 'center',
          behavior: prefersReducedMotion() ? 'auto' : 'smooth',
        });
      }, 60);
    });
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      leave();
      return;
    }
    if (event.key !== 'Tab' || !layerEl) return;

    const focusables: HTMLElement[] = [];
    if (linkEl) focusables.push(linkEl);
    if (ctaEl) focusables.push(ctaEl);
    if (!focusables.length) return;

    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    const inside = active instanceof Node && layerEl.contains(active);

    if (event.shiftKey) {
      if (!inside || active === first || active === layerEl) {
        event.preventDefault();
        last.focus();
      }
    } else if (!inside || active === last || active === layerEl) {
      event.preventDefault();
      first.focus();
    }
  };

  onMount(() => {
    const appShell = document.querySelector<HTMLElement>('.app-shell');
    const themeMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (appShell) {
      previousAriaHidden = appShell.getAttribute('aria-hidden');
      appShell.setAttribute('aria-hidden', 'true');
      appShell.inert = true;
    }
    themeMeta?.setAttribute('content', '#241a56');
    lockScroll();
    layerEl?.focus({ preventScroll: true });
    window.addEventListener('keydown', onKeyDown, true);

    onCleanup(() => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.clearTimeout(leaveTimer);
      window.clearTimeout(signInTimer);
      themeMeta?.setAttribute(
        'content',
        document.documentElement.dataset.theme === 'light' ? '#edf0f5' : '#0c0d11',
      );
      unlockScroll();
      if (appShell) {
        appShell.inert = false;
        if (previousAriaHidden === null) appShell.removeAttribute('aria-hidden');
        else appShell.setAttribute('aria-hidden', previousAriaHidden);
      }
      if (previousFocus && previousFocus !== document.body && document.contains(previousFocus)) {
        previousFocus.focus({ preventScroll: true });
      }
    });
  });

  return (
    <div
      ref={layerEl}
      class="welcome-layer"
      classList={{ 'is-leaving': leaving() }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="welcome-title"
      aria-describedby="welcome-subtitle"
      tabIndex={-1}
    >
      <div class="welcome-inner">
        <header class="welcome-heading">
          <h1 class="welcome-title" id="welcome-title">
            <span>Welcome to</span>{' '}
            <span>SongBuddy</span>
          </h1>
          <p class="welcome-subtitle" id="welcome-subtitle">
            Let’s get your music ready.
          </p>
        </header>

        <div class="welcome-stage">
          <WelcomeShapes />
        </div>

        <footer class="welcome-footer">
          <button type="button" class="welcome-link" ref={linkEl} onClick={goToSignIn}>
            Already use SongBuddy? Sign in
          </button>
          <button type="button" class="welcome-cta" ref={ctaEl} onClick={getStarted}>
            Get Started
          </button>
        </footer>
      </div>
    </div>
  );
}

export default function Welcome() {
  return (
    <Show when={welcomeOpen()}>
      <WelcomeLayer />
    </Show>
  );
}
