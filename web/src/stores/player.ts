import { createMemo, createSignal } from 'solid-js';
import type { PlaybackMode, RepeatMode, SleepMode, Station, Track } from '../types';
import { apiUrl, fetchAutoMixQueue } from '../lib/api';
import { clamp, formatTime, trackDuration } from '../lib/format';
import { readJson, readText, writeJson, writeText } from '../lib/storage';
import { sanitizeTrack, sanitizeTrackArray } from '../lib/tracks';
import { addHistory } from './library';
import { settings } from './settings';
import { stationToTrack } from './radio';
import { ui } from './ui';
import { beginListeningSession, listeningResume, listeningSuspend } from './profile';

const QUEUE_KEY = 'songbuddy_v2_queue';
const PLAYBACK_KEY = 'songbuddy_v2_playback';
const SLEEP_KEY = 'songbuddy_v2_sleep_until';
const SLEEP_END_KEY = 'songbuddy_v2_sleep_end';

interface StoredPlayback {
  shuffle?: boolean;
  repeat?: RepeatMode;
  volume?: number;
  muted?: boolean;
}

const storedPlayback = readJson<Partial<StoredPlayback>>(PLAYBACK_KEY, {});

function initialVolume(): number {
  if (typeof storedPlayback.volume === 'number' && Number.isFinite(storedPlayback.volume)) {
    return clamp(storedPlayback.volume, 0, 1);
  }
  const legacyRaw = readText('songbuddy_volume', '');
  if (legacyRaw !== '') {
    const legacy = Number(legacyRaw);
    if (Number.isFinite(legacy)) return clamp(legacy, 0, 1);
  }
  return 0.8;
}

function initialRepeat(): RepeatMode {
  return storedPlayback.repeat === 'all' || storedPlayback.repeat === 'one' || storedPlayback.repeat === 'off'
    ? storedPlayback.repeat
    : 'off';
}

const restored = readJson<{ queue?: unknown; index?: unknown }>(QUEUE_KEY, {});
const restoredQueue = sanitizeTrackArray(restored.queue, { dedupe: false, limit: 120 });
const restoredIndex = restoredQueue.length
  ? clamp(Math.floor(Number(restored.index) || 0), 0, restoredQueue.length - 1)
  : -1;

const [queue, setQueue] = createSignal<Track[]>(restoredQueue);
const [index, setIndex] = createSignal<number>(restoredIndex);
const [mode, setMode] = createSignal<PlaybackMode>('track');
const [station, setStation] = createSignal<Station | null>(null);
const [isPlaying, setIsPlaying] = createSignal(false);
const [isLoading, setIsLoading] = createSignal(false);
const [currentTime, setCurrentTime] = createSignal(0);
const [duration, setDuration] = createSignal(restoredIndex >= 0 ? trackDuration(restoredQueue[restoredIndex]) : 0);
const [volume, setVolumeSignal] = createSignal(initialVolume());
const [muted, setMuted] = createSignal(Boolean(storedPlayback.muted));
const [shuffle, setShuffle] = createSignal(Boolean(storedPlayback.shuffle));
const [repeat, setRepeat] = createSignal<RepeatMode>(initialRepeat());
const [error, setError] = createSignal<string | null>(null);
const [mixActive, setMixActive] = createSignal(false);
const [mixLoading, setMixLoading] = createSignal(false);
const [mixExhausted, setMixExhausted] = createSignal(false);
const [sleepEndsAt, setSleepEndsAt] = createSignal<number | null>(null);
const [sleepRemaining, setSleepRemaining] = createSignal(0);
const [sleepMode, setSleepMode] = createSignal<SleepMode>('off');
const sleepActive = createMemo(() => sleepEndsAt() !== null || sleepMode() === 'end');

const currentTrack = createMemo<Track | null>(() => {
  if (mode() === 'radio') {
    const st = station();
    return st ? stationToTrack(st) : null;
  }
  const list = queue();
  const i = index();
  return i >= 0 && i < list.length ? list[i] : null;
});

const audio = new Audio();
audio.preload = 'metadata';
audio.volume = volume();
audio.muted = muted();

let audioSessionKey = '';
let wantPlay = false;
let contextVersion = 0;
let mixSeq = 0;
let mixInFlight: { id: number; version: number } | null = null;
let lastErrorToastKey = '';
let rafId: number | null = null;
let lastPositionTick = 0;

function autoExtendActive(): boolean {
  return mixActive() || settings().autoplayMix;
}

function expectedSessionKey(): string {
  const t = currentTrack();
  return t ? `${mode()}:${t.id}` : '';
}

function persistSession(): void {
  const list = queue();
  const i = index();
  if (!list.length) {
    writeJson(QUEUE_KEY, { queue: [], index: -1 });
    return;
  }
  if (list.length > 60) {
    const start = Math.max(0, i - 10);
    const trimmed = list.slice(start, i + 40);
    writeJson(QUEUE_KEY, { queue: trimmed, index: Math.max(0, i - start) });
    return;
  }
  writeJson(QUEUE_KEY, { queue: list, index: i });
}

function persistPlayback(): void {
  writeJson(PLAYBACK_KEY, {
    shuffle: shuffle(),
    repeat: repeat(),
    volume: Math.round(volume() * 100) / 100,
    muted: muted(),
  });
  writeText('songbuddy_volume', String(Math.round(volume() * 100) / 100));
}

function buildStreamUrl(track: Track): string {
  const quality = settings().quality || 'high';
  return apiUrl(`/api/stream?id=${encodeURIComponent(track.id)}&quality=${quality}`);
}

function updateMediaMetadata(track: Track | null): void {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  try {
    if (!track) {
      navigator.mediaSession.metadata = null;
      return;
    }
    const artwork = track.thumbnail
      ? [{ src: track.thumbnail, sizes: '512x512', type: track.thumbnail.endsWith('.png') ? 'image/png' : 'image/jpeg' }]
      : [];
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artist,
      album: track.album || (mode() === 'radio' ? 'Live radio' : 'SongBuddy'),
      artwork,
    });
  } catch {
    // Media Session is best-effort metadata only.
  }
}

function updatePlaybackState(): void {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.playbackState = currentTrack() ? (isPlaying() ? 'playing' : 'paused') : 'none';
  } catch {
    // ignore
  }
}

function updatePositionState(): void {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  try {
    const d = duration();
    if (mode() === 'track' && Number.isFinite(d) && d > 0) {
      navigator.mediaSession.setPositionState({
        duration: d,
        playbackRate: 1,
        position: clamp(currentTime(), 0, d),
      });
    }
  } catch {
    // ignore
  }
}

function stopTicker(): void {
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
}

function startTicker(): void {
  if (rafId !== null) return;
  const tick = () => {
    rafId = requestAnimationFrame(tick);
    if (!audio.paused) {
      const t = audio.currentTime;
      if (Number.isFinite(t)) setCurrentTime(t);
      const now = performance.now();
      if (now - lastPositionTick > 1000) {
        lastPositionTick = now;
        updatePositionState();
      }
    }
  };
  rafId = requestAnimationFrame(tick);
}

function describeMediaError(code?: number): string {
  switch (code) {
    case 2:
      return 'Network hiccup while streaming. Check your connection and try again.';
    case 3:
      return 'This stream couldn’t be decoded on this device.';
    case 4:
      return 'This track isn’t available right now. Try another one.';
    default:
      return 'Playback ran into a problem. Tap retry.';
  }
}

function failPlayback(message: string): void {
  listeningSuspend();
  setIsLoading(false);
  setIsPlaying(false);
  setError(message);
  stopTicker();
  updatePlaybackState();
  const key = audioSessionKey;
  if (lastErrorToastKey !== key) {
    lastErrorToastKey = key;
    ui.toast(message, { tone: 'error' });
  }
}

function attemptPlay(): void {
  if (!audioSessionKey) return;
  wantPlay = true;
  let promise: Promise<void> | undefined;
  try {
    promise = audio.play();
  } catch {
    failPlayback('Playback could not start. Tap retry.');
    return;
  }
  if (promise && typeof promise.then === 'function') {
    promise.catch((err: { name?: string }) => {
      if (err?.name === 'AbortError') return;
      if (!audioSessionKey || !wantPlay) return;
      if (err?.name === 'NotAllowedError') {
        wantPlay = false;
        setIsLoading(false);
        setIsPlaying(false);
        setError('Tap play to start listening.');
        return;
      }
      failPlayback(describeMediaError(audio.error?.code));
    });
  }
}

function syncDurationFromAudio(): void {
  if (mode() === 'radio') return;
  const d = audio.duration;
  if (Number.isFinite(d) && d > 0) {
    setDuration(d);
  } else {
    const t = currentTrack();
    const fallback = trackDuration(t);
    if (fallback > 0) setDuration(fallback);
  }
}

async function loadAndPlay(track: Track, autoplay = true): Promise<void> {
  const playMode = mode();
  const src = playMode === 'radio' ? track.streamUrl || '' : buildStreamUrl(track);
  if (!src) {
    failPlayback('This station doesn’t have a playable stream address.');
    return;
  }
  audioSessionKey = `${playMode}:${track.id}`;
  beginListeningSession(track);
  lastErrorToastKey = '';
  wantPlay = autoplay;
  setError(null);
  setCurrentTime(0);
  setDuration(playMode === 'radio' ? 0 : trackDuration(track));
  setIsLoading(autoplay);
  if (!autoplay) setIsPlaying(false);
  try {
    audio.pause();
  } catch {
    // ignore
  }
  audio.src = src;
  try {
    audio.load();
  } catch {
    // ignore
  }
  updateMediaMetadata(track);
  updatePlaybackState();
  if (autoplay) {
    attemptPlay();
  } else {
    stopTicker();
  }
}

function pauseInternal(): void {
  wantPlay = false;
  try {
    audio.pause();
  } catch {
    // ignore
  }
  setIsPlaying(false);
  setIsLoading(false);
  stopTicker();
  updatePlaybackState();
  listeningSuspend();
}

function togglePlay(): void {
  const track = currentTrack();
  if (!track) return;
  const loaded = Boolean(audioSessionKey) && audioSessionKey === expectedSessionKey();
  if (isPlaying() || (loaded && !audio.paused && !audio.ended)) {
    pauseInternal();
    return;
  }
  if (!loaded) {
    void loadAndPlay(track, true);
    return;
  }
  if (error()) {
    retry();
    return;
  }
  wantPlay = true;
  setError(null);
  setIsLoading(true);
  attemptPlay();
}

function retry(): void {
  const track = currentTrack();
  if (!track) return;
  lastErrorToastKey = '';
  void loadAndPlay(track, true);
}

function seek(seconds: number): void {
  if (mode() !== 'track' || !audioSessionKey) return;
  const knownDuration =
    Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : duration();
  if (!Number.isFinite(knownDuration) || knownDuration <= 0) return;
  const target = clamp(seconds, 0, Math.max(0, knownDuration - 0.05));
  try {
    audio.currentTime = target;
    setCurrentTime(target);
    updatePositionState();
  } catch {
    // Seeking is not available until the stream has metadata.
  }
}

function seekBy(delta: number): void {
  seek(currentTime() + delta);
}

function resetTransientMix(): void {
  mixInFlight = null;
  setMixLoading(false);
}

function resetMixState(): void {
  resetTransientMix();
  setMixExhausted(false);
  setMixActive(false);
}

function shuffleCopy<T>(list: T[]): T[] {
  const copy = list.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function pruneQueue(): void {
  const i = index();
  if (i > 32) {
    const drop = i - 20;
    setQueue((list) => list.slice(drop));
    setIndex(i - drop);
  }
}

function playFromQueue(nextQueue: Track[], targetIndex: number): void {
  contextVersion++;
  resetMixState();
  setMode('track');
  setStation(null);
  setQueue(nextQueue);
  setIndex(targetIndex);
  const track = nextQueue[targetIndex];
  if (!track) return;
  addHistory(track);
  persistSession();
  void loadAndPlay(track, true);
  if (autoExtendActive() && nextQueue.length - targetIndex <= 2) {
    void ensureExtended();
  }
}

function playTrack(track: Track, context?: Track[]): void {
  const clean = sanitizeTrack(track);
  if (!clean) return;
  let list = (context && context.length ? context : [clean]).slice();
  let idx = list.findIndex((entry) => entry.id === clean.id);
  if (idx < 0) {
    list = [clean, ...list];
    idx = 0;
  }
  if (shuffle() && list.length > 1) {
    const chosen = list[idx];
    const rest = shuffleCopy(list.filter((_, i) => i !== idx));
    list = [chosen, ...rest];
    idx = 0;
  }
  playFromQueue(list, idx);
}

function playOrToggle(track: Track, context?: Track[]): void {
  if (mode() === 'track' && currentTrack()?.id === track.id) {
    togglePlay();
    return;
  }
  playTrack(track, context);
}

function playContext(tracks: Track[], startIndex = 0, forceShuffle = false): void {
  const list = tracks.map((t) => sanitizeTrack(t)).filter((t): t is Track => Boolean(t));
  if (!list.length) return;
  let next = list.slice();
  let idx = clamp(startIndex, 0, list.length - 1);
  if (forceShuffle || shuffle()) {
    const chosen = next[idx];
    const rest = shuffleCopy(next.filter((_, i) => i !== idx));
    next = [chosen, ...rest];
    idx = 0;
  }
  playFromQueue(next, idx);
}

function playIndex(i: number): void {
  const list = queue();
  if (mode() !== 'track') {
    setMode('track');
    setStation(null);
  }
  if (i < 0 || i >= list.length) return;
  contextVersion++;
  resetTransientMix();
  setIndex(i);
  const track = list[i];
  addHistory(track);
  persistSession();
  void loadAndPlay(track, true);
  if (autoExtendActive() && !mixExhausted() && list.length - i <= 2) {
    void ensureExtended();
  }
}

function playStation(st: Station): void {
  contextVersion++;
  resetMixState();
  setMode('radio');
  setStation(st);
  const pseudo = stationToTrack(st);
  void loadAndPlay(pseudo, true);
}

function toggleStation(st: Station): void {
  if (mode() === 'radio' && station()?.id === st.id) {
    togglePlay();
    return;
  }
  playStation(st);
}

async function ensureExtended(): Promise<boolean> {
  if (!autoExtendActive() || mixExhausted()) return false;
  const ver = contextVersion;
  if (mixInFlight && mixInFlight.version === ver) return false;
  const list = queue();
  if (!list.length) return false;
  const seed = list[list.length - 1];
  const exclude = list.map((t) => t.id);
  const myId = ++mixSeq;
  mixInFlight = { id: myId, version: ver };
  setMixLoading(true);
  try {
    const raw = await fetchAutoMixQueue(seed, exclude);
    if (ver !== contextVersion) return false;
    const existing = new Set(queue().map((t) => t.id));
    const fresh = sanitizeTrackArray(raw, { limit: 25 }).filter((t) => !existing.has(t.id));
    if (!fresh.length) {
      setMixExhausted(true);
      return false;
    }
    setQueue((prev) => [...prev, ...fresh]);
    pruneQueue();
    persistSession();
    return true;
  } catch {
    if (ver === contextVersion) setMixExhausted(true);
    return false;
  } finally {
    if (mixInFlight && mixInFlight.id === myId) {
      mixInFlight = null;
      if (ver === contextVersion) setMixLoading(false);
    }
  }
}

async function startAutoMix(seed: Track): Promise<void> {
  const clean = sanitizeTrack(seed);
  if (!clean) return;
  contextVersion++;
  resetMixState();
  setMode('track');
  setStation(null);
  setQueue([clean]);
  setIndex(0);
  setMixActive(true);
  setMixExhausted(false);
  setError(null);
  addHistory(clean);
  persistSession();
  void loadAndPlay(clean, true);
  const ver = contextVersion;
  const ok = await ensureExtended();
  if (ver === contextVersion && !ok) {
    ui.toast('AutoMix couldn’t find more tracks for this song right now.', { tone: 'error' });
  }
}

async function handleEnded(): Promise<void> {
  if (mode() === 'radio') {
    if (station() && wantPlay) {
      try {
        audio.load();
        attemptPlay();
      } catch {
        // ignore
      }
    }
    return;
  }
  if (sleepMode() === 'end') {
    clearSleepTimer(false);
    setIsPlaying(false);
    setIsLoading(false);
    stopTicker();
    updatePlaybackState();
    ui.toast('Sleep timer ended — playback paused.', { tone: 'success' });
    return;
  }
  if (repeat() === 'one' && currentTrack()) {
    seek(0);
    wantPlay = true;
    attemptPlay();
    return;
  }
  const list = queue();
  const i = index();
  if (i + 1 < list.length) {
    playIndex(i + 1);
    return;
  }
  if (autoExtendActive() && !mixExhausted()) {
    const ver = contextVersion;
    const added = await ensureExtended();
    if (ver !== contextVersion) return;
    if (added && index() + 1 < queue().length) {
      playIndex(index() + 1);
      return;
    }
  }
  if (repeat() === 'all' && list.length > 0) {
    playIndex(0);
    return;
  }
  setIsPlaying(false);
  setIsLoading(false);
  stopTicker();
  updatePlaybackState();
}

async function next(): Promise<void> {
  if (mode() !== 'track') return;
  const list = queue();
  const i = index();
  if (i < 0) return;
  if (i + 1 < list.length) {
    playIndex(i + 1);
    return;
  }
  if (autoExtendActive() && !mixExhausted()) {
    const ver = contextVersion;
    const added = await ensureExtended();
    if (ver !== contextVersion) return;
    if (added && index() + 1 < queue().length) {
      playIndex(index() + 1);
      return;
    }
  }
  if (repeat() === 'all' && list.length > 0) {
    playIndex(0);
    return;
  }
  ui.toast('You’ve reached the end of the queue.');
}

function prev(): void {
  if (mode() !== 'track') return;
  const i = index();
  if (i < 0) return;
  if (currentTime() > 3 || i <= 0) {
    seek(0);
    return;
  }
  playIndex(i - 1);
}

function addToQueue(track: Track): void {
  const clean = sanitizeTrack(track);
  if (!clean) return;
  const list = queue();
  if (!list.length && mode() === 'track') {
    contextVersion++;
    resetMixState();
    setQueue([clean]);
    setIndex(0);
    persistSession();
    void loadAndPlay(clean, false);
    return;
  }
  setQueue([...list, clean]);
  persistSession();
}

function playNext(track: Track): void {
  const clean = sanitizeTrack(track);
  if (!clean) return;
  const list = queue();
  if (!list.length && mode() === 'track') {
    playTrack(clean, [clean]);
    return;
  }
  const i = index();
  const insertAt = mode() === 'track' && i >= 0 ? i + 1 : list.length;
  const nextList = [...list.slice(0, insertAt), clean, ...list.slice(insertAt)];
  setQueue(nextList);
  persistSession();
}

function removeFromQueue(globalIndex: number): void {
  const list = queue();
  const i = index();
  if (globalIndex < 0 || globalIndex >= list.length) return;
  if (globalIndex < i) {
    setQueue(list.filter((_, idx) => idx !== globalIndex));
    setIndex(i - 1);
    persistSession();
    return;
  }
  if (globalIndex > i) {
    setQueue(list.filter((_, idx) => idx !== globalIndex));
    persistSession();
    return;
  }
  const remaining = list.filter((_, idx) => idx !== globalIndex);
  if (!remaining.length) {
    contextVersion++;
    resetMixState();
    setQueue([]);
    setIndex(-1);
    pauseInternal();
    audioSessionKey = '';
    try {
      audio.removeAttribute('src');
      audio.load();
    } catch {
      // ignore
    }
    setCurrentTime(0);
    setDuration(0);
    setError(null);
    updateMediaMetadata(null);
    updatePlaybackState();
    persistSession();
    return;
  }
  const nextIdx = Math.min(globalIndex, remaining.length - 1);
  setQueue(remaining);
  setIndex(nextIdx);
  persistSession();
  if (mode() === 'track') {
    const resume = wantPlay || isPlaying();
    addHistory(remaining[nextIdx]);
    void loadAndPlay(remaining[nextIdx], resume);
  }
}

function clearUpNext(): void {
  if (mode() !== 'track') return;
  const list = queue();
  const i = index();
  if (i < 0) return;
  setQueue(list.slice(0, i + 1));
  setMixExhausted(true);
  persistSession();
}

function toggleShuffle(): void {
  const nextValue = !shuffle();
  setShuffle(nextValue);
  if (nextValue) {
    const list = queue();
    const i = index();
    if (mode() === 'track' && list.length > 2 && i >= 0) {
      setQueue([...list.slice(0, i + 1), ...shuffleCopy(list.slice(i + 1))]);
      persistSession();
    }
  }
  persistPlayback();
  ui.toast(`Shuffle ${nextValue ? 'on' : 'off'}`);
}

function cycleRepeat(): void {
  const current = repeat();
  const nextMode: RepeatMode = current === 'off' ? 'all' : current === 'all' ? 'one' : 'off';
  setRepeat(nextMode);
  persistPlayback();
  ui.toast(nextMode === 'off' ? 'Repeat off' : nextMode === 'all' ? 'Repeat queue' : 'Repeat this song');
}

function setVolume(value: number): void {
  const v = clamp(value, 0, 1);
  setVolumeSignal(v);
  audio.volume = v;
  if (muted() && v > 0) {
    setMuted(false);
    audio.muted = false;
  }
  persistPlayback();
}

function toggleMute(): void {
  const nextValue = !muted();
  setMuted(nextValue);
  audio.muted = nextValue;
  persistPlayback();
}

let sleepTimer: number | null = null;

function clearSleepInterval(): void {
  if (sleepTimer !== null) {
    window.clearInterval(sleepTimer);
    sleepTimer = null;
  }
}

function tickSleep(): void {
  const end = sleepEndsAt();
  if (!end) {
    setSleepRemaining(0);
    clearSleepInterval();
    return;
  }
  const ms = end - Date.now();
  if (ms <= 0) {
    setSleepEndsAt(null);
    setSleepRemaining(0);
    setSleepMode('off');
    writeText(SLEEP_KEY, '');
    clearSleepInterval();
    if (isPlaying() || !audio.paused) pauseInternal();
    ui.toast('Sleep timer ended — playback paused.', { tone: 'success' });
  } else {
    setSleepRemaining(Math.ceil(ms / 1000));
  }
}

function beginSleepInterval(): void {
  clearSleepInterval();
  tickSleep();
  if (sleepEndsAt()) sleepTimer = window.setInterval(tickSleep, 1000);
}

function setSleepTimer(minutes: number): void {
  if (!Number.isFinite(minutes) || minutes <= 0) {
    clearSleepTimer(false);
    return;
  }
  const end = Date.now() + minutes * 60_000;
  setSleepMode('minutes');
  writeText(SLEEP_END_KEY, '');
  setSleepEndsAt(end);
  writeText(SLEEP_KEY, String(end));
  beginSleepInterval();
}

/** Stop playback when the current song finishes (before repeat-one or the next track). */
function setSleepEndOfTrack(): void {
  clearSleepInterval();
  setSleepEndsAt(null);
  setSleepRemaining(0);
  writeText(SLEEP_KEY, '');
  writeText(SLEEP_END_KEY, '1');
  setSleepMode('end');
}

function clearSleepTimer(notify = true): void {
  clearSleepInterval();
  setSleepEndsAt(null);
  setSleepRemaining(0);
  setSleepMode('off');
  writeText(SLEEP_KEY, '');
  writeText(SLEEP_END_KEY, '');
  if (notify) ui.toast('Sleep timer turned off');
}

function sleepRemainingLabel(): string {
  const secs = sleepRemaining();
  return secs > 0 ? formatTime(secs) : '';
}

// --- Audio element wiring -------------------------------------------------

audio.addEventListener('playing', () => {
  wantPlay = true;
  setIsLoading(false);
  setIsPlaying(true);
  setError(null);
  startTicker();
  updatePlaybackState();
  listeningResume();
});

audio.addEventListener('play', () => {
  if (wantPlay) setIsPlaying(true);
  updatePlaybackState();
});

audio.addEventListener('pause', () => {
  listeningSuspend();
  setIsPlaying(false);
  if (!wantPlay) setIsLoading(false);
  updatePlaybackState();
});

audio.addEventListener('waiting', () => {
  listeningSuspend();
  if (!audio.paused) setIsLoading(true);
});

audio.addEventListener('canplay', () => {
  if (wantPlay) setIsLoading(false);
});

audio.addEventListener('loadedmetadata', syncDurationFromAudio);
audio.addEventListener('durationchange', syncDurationFromAudio);

audio.addEventListener('timeupdate', () => {
  if (audioSessionKey && audioSessionKey !== expectedSessionKey()) return;
  if (mode() !== 'track') return;
  const t = audio.currentTime;
  if (Number.isFinite(t)) setCurrentTime(t);
});

audio.addEventListener('ended', () => {
  listeningSuspend();
  void handleEnded();
});

audio.addEventListener('error', () => {
  if (!audio.src || !audioSessionKey) return;
  const code = audio.error?.code;
  if (code === 1) return;
  failPlayback(describeMediaError(code));
});

// --- Media Session wiring ------------------------------------------------

function bindMediaSession(): void {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession;
  const bind = (action: MediaSessionAction, handler: MediaSessionActionHandler) => {
    try {
      ms.setActionHandler(action, handler);
    } catch {
      // Action not supported in this browser.
    }
  };
  bind('play', () => {
    const track = currentTrack();
    if (!track) return;
    if (audioSessionKey !== expectedSessionKey()) void loadAndPlay(track, true);
    else if (error()) retry();
    else attemptPlay();
  });
  bind('pause', () => pauseInternal());
  bind('previoustrack', () => prev());
  bind('nexttrack', () => {
    void next();
  });
  bind('seekto', (details) => {
    if (typeof details.seekTime === 'number') seek(details.seekTime);
  });
  bind('seekbackward', (details) => seekBy(-(details.seekOffset || 10)));
  bind('seekforward', (details) => seekBy(details.seekOffset || 10));
  bind('stop', () => pauseInternal());
}

bindMediaSession();

const savedSleepUntil = Number(readText(SLEEP_KEY, ''));
if (Number.isFinite(savedSleepUntil) && savedSleepUntil > Date.now()) {
  setSleepEndsAt(savedSleepUntil);
  setSleepMode('minutes');
  beginSleepInterval();
} else if (savedSleepUntil) {
  writeText(SLEEP_KEY, '');
}
if (sleepMode() !== 'minutes' && readText(SLEEP_END_KEY, '') === '1') {
  setSleepMode('end');
}

export const player = {
  queue,
  index,
  mode,
  station,
  currentTrack,
  isPlaying,
  isLoading,
  currentTime,
  duration,
  volume,
  muted,
  shuffle,
  repeat,
  error,
  mixActive,
  mixLoading,
  mixExhausted,
  sleepEndsAt,
  sleepRemaining,
  sleepMode,
  sleepActive,
  sleepRemainingLabel,
  playTrack,
  playOrToggle,
  playContext,
  playIndex,
  playStation,
  toggleStation,
  startAutoMix,
  togglePlay,
  pause: pauseInternal,
  retry,
  next,
  prev,
  seek,
  seekBy,
  toggleShuffle,
  cycleRepeat,
  setVolume,
  toggleMute,
  addToQueue,
  playNext,
  removeFromQueue,
  clearUpNext,
  setSleepTimer,
  setSleepEndOfTrack,
  clearSleepTimer,
};
