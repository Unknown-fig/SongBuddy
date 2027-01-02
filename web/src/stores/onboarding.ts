import { createSignal } from 'solid-js';
import type { NotifyState } from '../types';
import { readText, removeKey, writeText } from '../lib/storage';

export const WELCOME_SEEN_KEY = 'songbuddy_v2_welcome_seen';
export const ONBOARDING_KEY = 'songbuddy_v2_onboarding_v1';
export const ONBOARDING_STEP_COUNT = 4;

function seenBefore(): boolean {
  return readText(WELCOME_SEEN_KEY) === '1';
}

function onboardingCompleted(): boolean {
  return readText(ONBOARDING_KEY, '') === 'done';
}

function clampStep(step: number): number {
  const n = Number(step);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(ONBOARDING_STEP_COUNT - 1, Math.round(n)));
}

const [welcomeOpen, setWelcomeOpen] = createSignal(!seenBefore());
// First run: welcome shows first, then onboarding opens once it is dismissed.
// Returning visitors who already saw the welcome but never finished onboarding get it right away.
const [onboardingOpen, setOnboardingOpen] = createSignal(seenBefore() && !onboardingCompleted());
const [onboardingStep, setOnboardingStep] = createSignal(0);
const [notifyState, setNotifyState] = createSignal<NotifyState>('off');

let notifyReqId = 0;

export { welcomeOpen, onboardingOpen, onboardingStep, notifyState };

/** First run is done (Get Started, sign-in link, or Esc). Never shown automatically again. */
export function dismissWelcome(): void {
  writeText(WELCOME_SEEN_KEY, '1');
  setWelcomeOpen(false);
  if (!onboardingCompleted()) {
    setOnboardingStep(0);
    setOnboardingOpen(true);
  }
}

/** Re-open the welcome overlay from Settings without clearing the stored flag. */
export function replayWelcome(): void {
  setWelcomeOpen(true);
}

// ---- Onboarding ------------------------------------------------------------

export function openOnboarding(step = 0): void {
  setOnboardingStep(clampStep(step));
  setOnboardingOpen(true);
}

export function completeOnboarding(): void {
  writeText(ONBOARDING_KEY, 'done');
  setOnboardingOpen(false);
  setNotifyState((current) => (current === 'requesting' ? 'off' : current));
}

export function skipOnboarding(): void {
  completeOnboarding();
}

export function nextOnboarding(): boolean {
  if (!onboardingOpen()) return false;
  if (onboardingStep() >= ONBOARDING_STEP_COUNT - 1) {
    completeOnboarding();
    return false;
  }
  setOnboardingStep(onboardingStep() + 1);
  return true;
}

export function backOnboarding(): void {
  if (onboardingStep() <= 0) return;
  setOnboardingStep(onboardingStep() - 1);
}

export function goToOnboardingStep(step: number): void {
  setOnboardingStep(clampStep(step));
}

export function isOnboardingCompleted(): boolean {
  return onboardingCompleted();
}

/** Replay from Settings: clears the completed flag and opens on page 0. */
export function replayOnboarding(): void {
  removeKey(ONBOARDING_KEY);
  openOnboarding(0);
}

// ---- Notification permission ----------------------------------------------

interface NativePlaybackPlugin {
  getStatus?: () => Promise<{ notificationPermission?: boolean } | null> | { notificationPermission?: boolean } | null;
  requestNotificationPermission?: () => Promise<{ granted?: boolean } | null> | { granted?: boolean } | null;
}

function nativePlaybackPlugin(): NativePlaybackPlugin | null {
  if (typeof window === 'undefined') return null;
  const cap = (
    window as unknown as {
      Capacitor?: { isNativePlatform?: () => boolean; Plugins?: Record<string, unknown> };
    }
  ).Capacitor;
  if (!cap || typeof cap.isNativePlatform !== 'function' || !cap.isNativePlatform()) return null;
  const plugin = cap.Plugins?.Playback as NativePlaybackPlugin | undefined;
  if (!plugin || typeof plugin.getStatus !== 'function' || typeof plugin.requestNotificationPermission !== 'function') {
    return null;
  }
  return plugin;
}

async function detectNotificationState(): Promise<NotifyState> {
  const plugin = nativePlaybackPlugin();
  if (plugin?.getStatus) {
    try {
      const status = await plugin.getStatus();
      return status && status.notificationPermission === true ? 'granted' : 'off';
    } catch {
      return 'off';
    }
  }
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission === 'granted') return 'granted';
  if (Notification.permission === 'denied') return 'denied';
  return 'off';
}

export async function refreshNotificationState(): Promise<NotifyState> {
  if (notifyState() === 'requesting') return notifyState();
  const reqId = ++notifyReqId;
  try {
    const state = await detectNotificationState();
    if (reqId !== notifyReqId) return notifyState();
    if (notifyState() === 'requesting') return notifyState();
    setNotifyState(state);
    return state;
  } catch {
    return notifyState();
  }
}

export async function requestNotifications(): Promise<NotifyState> {
  const current = notifyState();
  if (current === 'requesting' || current === 'granted') return current;

  const plugin = nativePlaybackPlugin();
  if (plugin?.requestNotificationPermission) {
    setNotifyState('requesting');
    const reqId = ++notifyReqId;
    try {
      const res = await plugin.requestNotificationPermission();
      if (reqId === notifyReqId && notifyState() === 'requesting') {
        setNotifyState(res && res.granted ? 'granted' : 'denied');
      }
    } catch {
      if (reqId === notifyReqId && notifyState() === 'requesting') setNotifyState('denied');
    }
    return notifyState();
  }

  if (typeof Notification === 'undefined') {
    setNotifyState('unsupported');
    return 'unsupported';
  }
  if (Notification.permission === 'granted') {
    setNotifyState('granted');
    return 'granted';
  }
  if (Notification.permission === 'denied') {
    setNotifyState('denied');
    return 'denied';
  }

  setNotifyState('requesting');
  const reqId = ++notifyReqId;
  return new Promise<NotifyState>((resolve) => {
    let settled = false;
    const finish = (permission: string) => {
      if (settled) return;
      settled = true;
      if (reqId === notifyReqId && notifyState() === 'requesting') {
        setNotifyState(permission === 'granted' ? 'granted' : permission === 'denied' ? 'denied' : 'off');
      }
      resolve(notifyState());
    };
    try {
      const maybe = Notification.requestPermission(finish);
      if (maybe && typeof (maybe as Promise<NotificationPermission>).then === 'function') {
        (maybe as Promise<NotificationPermission>)
          .then((permission) => finish(permission))
          .catch(() => finish(Notification.permission));
      }
    } catch {
      finish(Notification.permission);
    }
  });
}
