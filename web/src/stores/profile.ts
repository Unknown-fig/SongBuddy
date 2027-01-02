import { createMemo, createSignal } from 'solid-js';
import type { Track } from '../types';
import { readJson, writeJson } from '../lib/storage';

// Shared with the legacy SongBuddy app so listening stats and the local profile
// carry across both interfaces on the same device.
export const LISTENING_STATS_KEY = 'songbuddy_listening_stats';
export const PROFILE_KEY = 'songbuddy_profile_v1';

const MAX_TRACKS = 5000;
const MAX_DAYS = 800;
const NAME_MAX = 40;
const PHOTO_MAX_CHARS = 900000;
const PHOTO_MAX_BYTES = 12 * 1024 * 1024;
const PHOTO_PX = 256;
export const RING_DOTS = 48;
export const RING_MINUTES_PER_DOT = 10;

export const PROFILE_ERROR_SAVE = 'Could not save your profile. Please try again.';
export const PROFILE_ERROR_LARGE = 'Profile photo is too large';
export const PROFILE_ERROR_READ = 'Could not read that photo. Try another image.';
export const PROFILE_ERROR_TYPE = 'Choose an image file to use as your photo.';

export interface LocalProfile {
  name: string;
  photo: string;
  updatedAt: number;
}

export interface ListeningTrackEntry {
  id: string;
  title: string;
  artist: string;
  thumbnail: string;
  seconds: number;
  plays: number;
  lastPlayedAt: number;
}

export interface ListeningDayEntry {
  seconds: number;
  plays: number;
}

export interface ListeningStats {
  totalSeconds: number;
  totalPlays: number;
  tracks: Record<string, ListeningTrackEntry>;
  days: Record<string, ListeningDayEntry>;
}

export interface ProfileIdentity {
  profile: LocalProfile;
  displayName: string;
  heading: string;
  photo: string;
  hasProfile: boolean;
}

export interface ProfileSummary {
  totalSeconds: number;
  totalPlays: number;
  artistsPlayed: number;
  listeningDays: number;
  currentStreak: number;
  longestStreak: number;
  ringFilled: number;
  ringTotal: number;
}

// ---- Storage sanitising -----------------------------------------------------

function createEmptyLocalProfile(): LocalProfile {
  return { name: '', photo: '', updatedAt: 0 };
}

function createEmptyListeningStats(): ListeningStats {
  return { totalSeconds: 0, totalPlays: 0, tracks: {}, days: {} };
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function sanitizeProfilePhoto(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const photo = raw.trim();
  if (!photo || photo.length > PHOTO_MAX_CHARS) return '';
  return /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(photo) ? photo : '';
}

function loadLocalProfile(): LocalProfile {
  const raw = readJson<unknown>(PROFILE_KEY, null);
  const profile = createEmptyLocalProfile();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return profile;
  const source = raw as Record<string, unknown>;
  if (typeof source.name === 'string') {
    profile.name = source.name.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
  }
  profile.photo = sanitizeProfilePhoto(source.photo);
  const updatedAt = Number(source.updatedAt);
  profile.updatedAt = Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : 0;
  return profile;
}

function getLocalDateKey(ts: number): string {
  const d = new Date(Number.isFinite(ts) ? ts : Date.now());
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${month}-${day}`;
}

function parseLocalDateKey(key: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isNaN(date.getTime()) ? null : date;
}

function shiftLocalDateKey(key: string, deltaDays: number): string {
  const date = parseLocalDateKey(key);
  if (!date) return '';
  date.setDate(date.getDate() + deltaDays);
  return getLocalDateKey(date.getTime());
}

function sanitizeListeningDayEntry(raw: unknown): ListeningDayEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const seconds = Number(source.seconds);
  const plays = Number(source.plays);
  const cleanSeconds = Number.isFinite(seconds) && seconds > 0 ? roundMs(seconds) : 0;
  const cleanPlays = Number.isFinite(plays) && plays > 0 ? Math.floor(plays) : 0;
  if (cleanSeconds <= 0 && cleanPlays <= 0) return null;
  return { seconds: cleanSeconds, plays: cleanPlays };
}

function sanitizeListeningDays(raw: unknown): Record<string, ListeningDayEntry> {
  const days: Record<string, ListeningDayEntry> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return days;
  const source = raw as Record<string, unknown>;
  Object.keys(source)
    .filter((key) => /^\d{4}-\d{2}-\d{2}$/.test(key))
    .sort()
    .slice(-MAX_DAYS)
    .forEach((key) => {
      const entry = sanitizeListeningDayEntry(source[key]);
      if (entry) days[key] = entry;
    });
  return days;
}

function sanitizeListeningTrackEntry(raw: unknown): ListeningTrackEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const seconds = Number(source.seconds);
  const plays = Number(source.plays);
  const lastPlayedAt = Number(source.lastPlayedAt);
  const id = source.id !== undefined && source.id !== null ? String(source.id).slice(0, 128) : '';
  const title = source.title !== undefined && source.title !== null ? String(source.title).slice(0, 300) : '';
  const artist = source.artist !== undefined && source.artist !== null ? String(source.artist).slice(0, 300) : '';
  const thumbnail = typeof source.thumbnail === 'string' ? source.thumbnail.slice(0, 1000) : '';
  if (!title && !id && !(Number.isFinite(seconds) && seconds > 0)) return null;
  return {
    id,
    title: title || 'Unknown Title',
    artist: artist || 'Unknown Artist',
    thumbnail,
    seconds: Number.isFinite(seconds) && seconds > 0 ? seconds : 0,
    plays: Number.isFinite(plays) && plays > 0 ? Math.floor(plays) : 0,
    lastPlayedAt: Number.isFinite(lastPlayedAt) && lastPlayedAt > 0 ? lastPlayedAt : 0,
  };
}

function sanitizeListeningStats(raw: unknown): ListeningStats {
  const stats = createEmptyListeningStats();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return stats;
  const source = raw as Record<string, unknown>;
  const totalSeconds = Number(source.totalSeconds);
  const totalPlays = Number(source.totalPlays);
  stats.totalSeconds = Number.isFinite(totalSeconds) && totalSeconds > 0 ? totalSeconds : 0;
  stats.totalPlays = Number.isFinite(totalPlays) && totalPlays > 0 ? Math.floor(totalPlays) : 0;
  const rawTracks = source.tracks && typeof source.tracks === 'object' && !Array.isArray(source.tracks)
    ? (source.tracks as Record<string, unknown>)
    : {};
  Object.keys(rawTracks)
    .slice(0, MAX_TRACKS)
    .forEach((key) => {
      const entry = sanitizeListeningTrackEntry(rawTracks[key]);
      if (entry) stats.tracks[key] = entry;
    });
  stats.days = sanitizeListeningDays(source.days);
  return stats;
}

// ---- Reactive state ---------------------------------------------------------

let stats: ListeningStats = sanitizeListeningStats(readJson<unknown>(LISTENING_STATS_KEY, null));

const [listeningStats, setListeningStatsSignal] = createSignal<ListeningStats>(stats);
const [localProfile, setLocalProfile] = createSignal<LocalProfile>(loadLocalProfile());

export { listeningStats, localProfile };

function publishListeningStats(): void {
  setListeningStatsSignal({ ...stats });
}

function pruneListeningDaysIfNeeded(): void {
  const keys = Object.keys(stats.days).sort();
  if (keys.length <= MAX_DAYS) return;
  keys.slice(0, keys.length - MAX_DAYS).forEach((key) => {
    delete stats.days[key];
  });
}

function pruneListeningStatsIfNeeded(): void {
  const keys = Object.keys(stats.tracks);
  if (keys.length <= MAX_TRACKS) return;
  keys.sort((a, b) => (Number(stats.tracks[a].lastPlayedAt) || 0) - (Number(stats.tracks[b].lastPlayedAt) || 0));
  const removeCount = keys.length - MAX_TRACKS;
  for (let i = 0; i < removeCount; i++) {
    delete stats.tracks[keys[i]];
  }
}

// ---- Listening tracker (mirrors the legacy SongBuddy tracker) ---------------

interface TrackerState {
  sessionKey: string;
  sessionTrack: ListeningTrackEntry | null;
  sessionSeconds: number;
  playCounted: boolean;
  lastTickAt: number;
  lastPersistAt: number;
  active: boolean;
}

const tracker: TrackerState = {
  sessionKey: '',
  sessionTrack: null,
  sessionSeconds: 0,
  playCounted: false,
  lastTickAt: 0,
  lastPersistAt: 0,
  active: false,
};

function persistListeningStats(force = false): void {
  const now = Date.now();
  if (!force && tracker.lastPersistAt && now - tracker.lastPersistAt < 3000) return;
  tracker.lastPersistAt = now;
  writeJson(LISTENING_STATS_KEY, stats);
}

function getListeningTrackKey(track: Track): string {
  const id = track.id !== undefined && track.id !== null ? String(track.id).trim() : '';
  if (id) return `id:${id.slice(0, 160)}`;
  const title = String(track.title !== undefined && track.title !== null ? track.title : 'Unknown Title').trim().toLowerCase();
  const artist = String(track.artist !== undefined && track.artist !== null ? track.artist : 'Unknown Artist').trim().toLowerCase();
  return `ta:${title.slice(0, 200)}|${artist.slice(0, 200)}`;
}

function getListeningTrackSnapshot(track: Track): ListeningTrackEntry | null {
  if (!track || typeof track !== 'object') return null;
  const rawId = track.id !== undefined && track.id !== null ? String(track.id) : '';
  const rawTitle = track.title !== undefined && track.title !== null && String(track.title).trim() !== ''
    ? String(track.title)
    : 'Unknown Title';
  const rawArtist = track.artist !== undefined && track.artist !== null && String(track.artist).trim() !== ''
    ? String(track.artist)
    : 'Unknown Artist';
  return {
    id: rawId,
    title: rawTitle,
    artist: rawArtist,
    thumbnail: typeof track.thumbnail === 'string' ? track.thumbnail : '',
    seconds: 0,
    plays: 0,
    lastPlayedAt: 0,
  };
}

function accrueListeningDelta(now: number): void {
  if (!tracker.active || !tracker.sessionKey || !tracker.sessionTrack) return;
  const last = tracker.lastTickAt;
  tracker.lastTickAt = now;
  if (!last || now <= last) return;
  const maxDelta = typeof document !== 'undefined' && document.hidden ? 15 : 5;
  let delta = (now - last) / 1000;
  if (delta > maxDelta) delta = maxDelta;
  if (!(delta > 0)) return;

  const key = tracker.sessionKey;
  const snap = tracker.sessionTrack;
  let entry = stats.tracks[key];
  if (!entry) {
    const sanitized = sanitizeListeningTrackEntry(snap);
    if (!sanitized) return;
    entry = sanitized;
    stats.tracks[key] = entry;
    pruneListeningStatsIfNeeded();
  } else {
    if (snap.title) entry.title = snap.title;
    if (snap.artist) entry.artist = snap.artist;
    if (snap.thumbnail) entry.thumbnail = snap.thumbnail;
  }

  const roundedDelta = roundMs(delta);
  stats.totalSeconds = roundMs(Number(stats.totalSeconds || 0) + roundedDelta);
  entry.seconds = roundMs(Number(entry.seconds || 0) + roundedDelta);
  tracker.sessionSeconds = roundMs(tracker.sessionSeconds + roundedDelta);

  // Daily rollup powers Listening days and streaks on the profile.
  const dayKey = getLocalDateKey(now);
  const dayEntry = stats.days[dayKey] || { seconds: 0, plays: 0 };
  dayEntry.seconds = roundMs(Number(dayEntry.seconds || 0) + roundedDelta);
  stats.days[dayKey] = dayEntry;
  pruneListeningDaysIfNeeded();

  if (!tracker.playCounted && tracker.sessionSeconds >= 1) {
    tracker.playCounted = true;
    stats.totalPlays = Math.floor(Number(stats.totalPlays || 0)) + 1;
    entry.plays = Math.floor(Number(entry.plays || 0)) + 1;
    entry.lastPlayedAt = now;
    dayEntry.plays = Math.floor(Number(dayEntry.plays || 0)) + 1;
    persistListeningStats(true);
  }
  publishListeningStats();
}

function listeningTick(): void {
  if (!tracker.sessionKey || !tracker.active) return;
  accrueListeningDelta(Date.now());
  persistListeningStats(false);
}

let tickTimer: number | null = null;

function ensureTickTimer(): void {
  if (tickTimer !== null || typeof window === 'undefined') return;
  tickTimer = window.setInterval(listeningTick, 500);
}

function flushListeningStats(): void {
  if (!tracker.active) {
    if (tracker.sessionKey) persistListeningStats(true);
    return;
  }
  accrueListeningDelta(Date.now());
  tracker.active = false;
  tracker.lastTickAt = 0;
  persistListeningStats(true);
}

/** Start tracking a newly loaded track; flushes the previous session first. */
export function beginListeningSession(track: Track): void {
  ensureTickTimer();
  flushListeningStats();
  const snap = getListeningTrackSnapshot(track);
  if (!snap) {
    tracker.sessionKey = '';
    tracker.sessionTrack = null;
    tracker.sessionSeconds = 0;
    tracker.playCounted = false;
    tracker.active = false;
    tracker.lastTickAt = 0;
    return;
  }
  tracker.sessionKey = getListeningTrackKey(track);
  tracker.sessionTrack = snap;
  tracker.sessionSeconds = 0;
  tracker.playCounted = false;
  tracker.active = false;
  tracker.lastTickAt = 0;
}

/** Audio is producing sound: start billing wall-clock time to the session. */
export function listeningResume(): void {
  ensureTickTimer();
  if (!tracker.sessionKey || !tracker.sessionTrack) return;
  if (!tracker.active || !tracker.lastTickAt) {
    tracker.active = true;
    tracker.lastTickAt = Date.now();
  }
}

/** Audio paused, buffering, ended or failed: stop billing and persist. */
export function listeningSuspend(): void {
  if (!tracker.active) {
    if (tracker.sessionKey) persistListeningStats(true);
    return;
  }
  flushListeningStats();
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (!tracker.sessionKey) return;
    const now = Date.now();
    if (tracker.active) {
      accrueListeningDelta(now);
      persistListeningStats(true);
      tracker.lastTickAt = now;
    }
  });
}

// ---- Identity & profile rollups --------------------------------------------

export function saveLocalProfile(input: { name: string; photo: string }): LocalProfile {
  const next: LocalProfile = {
    name: String(input.name || '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX),
    photo: sanitizeProfilePhoto(input.photo),
    updatedAt: Date.now(),
  };
  if (!writeJson(PROFILE_KEY, next)) throw new Error(PROFILE_ERROR_SAVE);
  setLocalProfile(next);
  return next;
}

export function processProfilePhotoFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!file || !/^image\//i.test(String(file.type || ''))) {
      reject(new Error(PROFILE_ERROR_TYPE));
      return;
    }
    if (Number(file.size) > PHOTO_MAX_BYTES) {
      reject(new Error(PROFILE_ERROR_LARGE));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(PROFILE_ERROR_READ));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error(PROFILE_ERROR_READ));
      img.onload = () => {
        try {
          const sw = img.naturalWidth || img.width;
          const sh = img.naturalHeight || img.height;
          if (!sw || !sh) throw new Error('empty image');
          const canvas = document.createElement('canvas');
          canvas.width = PHOTO_PX;
          canvas.height = PHOTO_PX;
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('no canvas');
          const side = Math.min(sw, sh);
          ctx.drawImage(img, (sw - side) / 2, (sh - side) / 2, side, side, 0, 0, PHOTO_PX, PHOTO_PX);
          let dataUrl = '';
          try {
            dataUrl = canvas.toDataURL('image/webp', 0.82);
          } catch {
            dataUrl = '';
          }
          if (!/^data:image\/webp;base64,/.test(dataUrl)) dataUrl = canvas.toDataURL('image/jpeg', 0.84);
          if (!/^data:image\/(png|jpeg|webp);base64,/.test(dataUrl) || dataUrl.length > PHOTO_MAX_CHARS) {
            reject(new Error(PROFILE_ERROR_LARGE));
            return;
          }
          resolve(dataUrl);
        } catch {
          reject(new Error(PROFILE_ERROR_READ));
        }
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}

export const profileIdentity = createMemo<ProfileIdentity>(() => {
  const profile = localProfile();
  const displayName = profile.name;
  return {
    profile,
    displayName,
    heading: displayName || 'Set up your profile',
    photo: profile.photo,
    hasProfile: Boolean(profile.name || profile.photo),
  };
});

export function formatProfileListeningTime(seconds: number): string {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  if (total <= 0) return '0m';
  if (total < 60) return `${total}s`;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

export function computeProfileSummary(source: ListeningStats): ProfileSummary {
  const tracks = source.tracks && typeof source.tracks === 'object' ? source.tracks : {};
  const artistKeys = new Set<string>();
  Object.keys(tracks).forEach((key) => {
    const entry = tracks[key];
    if (!entry) return;
    const seconds = Number(entry.seconds) || 0;
    const plays = Number(entry.plays) || 0;
    if (seconds < 1 && plays <= 0) return;
    const artist = String(entry.artist || '').trim().toLowerCase();
    if (artist) artistKeys.add(artist);
  });

  const days = source.days && typeof source.days === 'object' ? source.days : {};
  const activeDays = new Set<string>();
  Object.keys(days).forEach((key) => {
    const entry = days[key];
    if (!entry || !parseLocalDateKey(key)) return;
    if ((Number(entry.seconds) || 0) >= 1 || (Number(entry.plays) || 0) > 0) activeDays.add(key);
  });

  const sortedDays = Array.from(activeDays).sort();
  let longestStreak = 0;
  let run = 0;
  let prevKey = '';
  sortedDays.forEach((key) => {
    run = prevKey && shiftLocalDateKey(prevKey, 1) === key ? run + 1 : 1;
    if (run > longestStreak) longestStreak = run;
    prevKey = key;
  });

  const todayKey = getLocalDateKey(Date.now());
  const yesterdayKey = shiftLocalDateKey(todayKey, -1);
  let cursorKey = activeDays.has(todayKey) ? todayKey : activeDays.has(yesterdayKey) ? yesterdayKey : '';
  let currentStreak = 0;
  while (cursorKey && activeDays.has(cursorKey)) {
    currentStreak += 1;
    cursorKey = shiftLocalDateKey(cursorKey, -1);
  }

  const totalSeconds = Math.max(0, Number(source.totalSeconds) || 0);
  const totalPlays = Math.max(0, Math.floor(Number(source.totalPlays) || 0));
  const filledDots = Math.floor(totalSeconds / 60 / RING_MINUTES_PER_DOT);
  return {
    totalSeconds,
    totalPlays,
    artistsPlayed: artistKeys.size,
    listeningDays: sortedDays.length,
    currentStreak,
    longestStreak,
    ringFilled: Math.max(0, Math.min(RING_DOTS, filledDots)),
    ringTotal: RING_DOTS,
  };
}

export const profileSummary = createMemo<ProfileSummary>(() => computeProfileSummary(listeningStats()));

/** Relative cluster of dots that should be highlighted on the profile ring. */
export function ringDotPositions(filled: number): Array<{ x: number; y: number; filled: boolean }> {
  const count = Math.max(0, Math.min(RING_DOTS, Math.floor(Number(filled) || 0)));
  const dots: Array<{ x: number; y: number; filled: boolean }> = [];
  for (let i = 0; i < RING_DOTS; i++) {
    const angle = (-90 + (360 / RING_DOTS) * i) * (Math.PI / 180);
    dots.push({
      x: Number((60 + 51 * Math.cos(angle)).toFixed(2)),
      y: Number((60 + 51 * Math.sin(angle)).toFixed(2)),
      filled: i < count,
    });
  }
  return dots;
}
