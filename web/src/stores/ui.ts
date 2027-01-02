import { createSignal } from 'solid-js';
import type { ToastItem, Track, ViewName } from '../types';

export interface SearchRequest {
  q: string;
  auto: boolean;
  focus: boolean;
  nonce: number;
}

export interface ActionRequest {
  track: Track;
  context: Track[];
}

export interface SettingsRequest {
  screen: 'home' | 'account';
  nonce: number;
}

const [view, setView] = createSignal<ViewName>('home');
const [playlistId, setPlaylistId] = createSignal<string | null>(null);
const [stageOpen, setStageOpen] = createSignal(false);
const [stageTab, setStageTab] = createSignal<'lyrics' | 'queue'>('lyrics');
const [stagePage, setStagePage] = createSignal<'now' | 'queue' | 'lyrics'>('now');
const [queueOpen, setQueueOpen] = createSignal(false);
const [actionRequest, setActionRequest] = createSignal<ActionRequest | null>(null);
const [playlistSheetTrack, setPlaylistSheetTrack] = createSignal<Track | null>(null);
const [sleepSheetOpen, setSleepSheetOpen] = createSignal(false);
const [toasts, setToasts] = createSignal<ToastItem[]>([]);
const [serverOnline, setServerOnline] = createSignal<boolean | null>(null);
const [searchRequest, setSearchRequest] = createSignal<SearchRequest | null>(null);
const [lastSearchQuery, setLastSearchQuery] = createSignal('');
const [settingsRequest, setSettingsRequest] = createSignal<SettingsRequest | null>(null);

let searchNonce = 0;
let settingsNonce = 0;
let toastSeq = 0;

function scrollTop(): void {
  if (typeof window === 'undefined') return;
  window.scrollTo({ top: 0, left: 0 });
}

export function navigate(next: ViewName): void {
  if (next !== 'playlist') setPlaylistId(null);
  setView(next);
  scrollTop();
}

export function openPlaylist(id: string): void {
  setPlaylistId(id);
  setView('playlist');
  scrollTop();
}

export function openSearch(options: { q?: string; focus?: boolean } = {}): void {
  if (options.q !== undefined) {
    const q = options.q.trim();
    setLastSearchQuery(q);
    setSearchRequest({ q, auto: true, focus: false, nonce: ++searchNonce });
  } else if (options.focus) {
    setSearchRequest({ q: lastSearchQuery(), auto: false, focus: true, nonce: ++searchNonce });
  }
  setView('search');
  scrollTop();
}

export function consumeSearchRequest(): SearchRequest | null {
  return searchRequest();
}

export function clearSearchRequest(): void {
  setSearchRequest(null);
}

export function rememberSearchQuery(q: string): void {
  setLastSearchQuery(q.trim());
}

export function openSettings(screen: SettingsRequest['screen'] = 'home'): void {
  setSettingsRequest({ screen, nonce: ++settingsNonce });
  setView('settings');
  scrollTop();
}

export function consumeSettingsRequest(): SettingsRequest | null {
  return settingsRequest();
}

export function clearSettingsRequest(): void {
  setSettingsRequest(null);
}

export function openStage(tab?: 'lyrics' | 'queue'): void {
  if (tab) setStageTab(tab);
  setStagePage(tab === 'queue' ? 'queue' : tab === 'lyrics' ? 'lyrics' : 'now');
  setQueueOpen(false);
  setStageOpen(true);
}

export function closeStage(): void {
  setStageOpen(false);
}

export function setStageTabValue(tab: 'lyrics' | 'queue'): void {
  setStageTab(tab);
  setStagePage(tab === 'queue' ? 'queue' : 'lyrics');
}

export function setStagePageValue(page: 'now' | 'queue' | 'lyrics'): void {
  setStagePage(page);
  if (page === 'queue') setStageTab('queue');
  else if (page === 'lyrics') setStageTab('lyrics');
}

export function openQueueDrawer(): void {
  setQueueOpen(true);
}

export function closeQueueDrawer(): void {
  setQueueOpen(false);
}

export function openActions(track: Track, context: Track[] = []): void {
  setActionRequest({ track, context });
}

export function closeActions(): void {
  setActionRequest(null);
}

export function openAddToPlaylist(track: Track): void {
  setActionRequest(null);
  setPlaylistSheetTrack(track);
}

export function closeAddToPlaylist(): void {
  setPlaylistSheetTrack(null);
}

export function openSleepSheet(): void {
  setSleepSheetOpen(true);
}

export function closeSleepSheet(): void {
  setSleepSheetOpen(false);
}

export function dismissToast(id: number): void {
  setToasts((list) => list.filter((item) => item.id !== id));
}

export function toast(
  message: string,
  options: { tone?: ToastItem['tone']; actionLabel?: string; onAction?: () => void; duration?: number } = {},
): number {
  const id = ++toastSeq;
  const tone = options.tone || 'default';
  const item: ToastItem = {
    id,
    message,
    tone,
    actionLabel: options.actionLabel,
    onAction: options.onAction,
  };
  setToasts((list) => [...list.filter((entry) => entry.message !== message).slice(-2), item]);
  const duration = options.duration ?? (tone === 'error' ? 4600 : options.actionLabel ? 5200 : 3000);
  window.setTimeout(() => dismissToast(id), duration);
  return id;
}

export const ui = {
  view,
  playlistId,
  stageOpen,
  stageTab,
  stagePage,
  queueOpen,
  actionRequest,
  playlistSheetTrack,
  sleepSheetOpen,
  toasts,
  serverOnline,
  searchRequest,
  lastSearchQuery,
  settingsRequest,
  setServerOnline,
  toast,
};
