import { createSignal } from 'solid-js';
import type { Playlist, Track } from '../types';
import { readJson, writeJson } from '../lib/storage';
import { sanitizeTrack, sanitizeTrackArray } from '../lib/tracks';
import { hashString } from '../lib/format';

const LIKED_KEY = 'songbuddy_liked_tracks';
const HISTORY_KEY = 'songbuddy_history';
const PLAYLISTS_KEY = 'songbuddy_custom_playlists';

function cleanText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function normalizePlaylists(raw: unknown): Playlist[] {
  if (!Array.isArray(raw)) return [];
  const out: Playlist[] = [];
  const seenIds = new Set<string>();
  raw.forEach((entry, index) => {
    if (typeof entry === 'string') {
      const name = entry.trim() || 'Untitled playlist';
      const id = `legacy_${index}_${hashString(name)}`;
      out.push({ id, name, tracks: [], trackCount: 0, createdAt: new Date().toISOString(), type: 'custom' });
      seenIds.add(id);
      return;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
    const data = entry as Record<string, unknown>;
    const name = (cleanText(data.name) || cleanText(data.title) || 'Untitled playlist').slice(0, 80);
    let id = cleanText(data.id) || `pl_${index}_${hashString(name)}`;
    if (seenIds.has(id)) id = `${id}_${index}`;
    const tracks = sanitizeTrackArray(data.tracks, { limit: 500 });
    const createdAt = cleanText(data.createdAt) || new Date().toISOString();
    const playlist: Playlist = {
      id,
      name,
      tracks,
      trackCount: tracks.length,
      createdAt,
      type: cleanText(data.type) || 'custom',
    };
    if (typeof data.cover === 'string' && data.cover.trim()) playlist.cover = data.cover.trim();
    out.push(playlist);
    seenIds.add(id);
  });
  return out.slice(0, 100);
}

function persistLiked(list: Track[]): void {
  writeJson(LIKED_KEY, list);
}

function persistHistory(list: Track[]): void {
  writeJson(HISTORY_KEY, list);
}

function persistPlaylists(list: Playlist[]): void {
  writeJson(PLAYLISTS_KEY, list);
}

const [likedTracks, setLikedTracks] = createSignal<Track[]>(
  sanitizeTrackArray(readJson<unknown>(LIKED_KEY, []), { limit: 500 }),
);
const [historyTracks, setHistoryTracks] = createSignal<Track[]>(
  sanitizeTrackArray(readJson<unknown>(HISTORY_KEY, []), { limit: 50 }),
);
const [playlists, setPlaylists] = createSignal<Playlist[]>(normalizePlaylists(readJson<unknown>(PLAYLISTS_KEY, [])));

export { likedTracks, historyTracks, playlists };

export function isLiked(id: string): boolean {
  if (!id) return false;
  return likedTracks().some((track) => track.id === id);
}

export function toggleLike(track: Track): boolean {
  const clean = sanitizeTrack(track);
  if (!clean) return false;
  const exists = likedTracks().some((entry) => entry.id === clean.id);
  const next = exists ? likedTracks().filter((entry) => entry.id !== clean.id) : [clean, ...likedTracks()].slice(0, 500);
  setLikedTracks(next);
  persistLiked(next);
  return !exists;
}

export function addHistory(track: Track): void {
  const clean = sanitizeTrack(track);
  if (!clean || clean.streamUrl || clean.id.startsWith('radio:')) return;
  const next = [clean, ...historyTracks().filter((entry) => entry.id !== clean.id)].slice(0, 50);
  setHistoryTracks(next);
  persistHistory(next);
}

export function removeFromHistory(id: string): void {
  const next = historyTracks().filter((entry) => entry.id !== id);
  setHistoryTracks(next);
  persistHistory(next);
}

export function clearHistory(): void {
  setHistoryTracks([]);
  persistHistory([]);
}

export function getPlaylist(id: string | null | undefined): Playlist | undefined {
  if (!id) return undefined;
  return playlists().find((entry) => entry.id === id);
}

export function createPlaylist(name: string): Playlist {
  const cleanName = (name || '').trim().slice(0, 80) || 'New playlist';
  const playlist: Playlist = {
    id: `pl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: cleanName,
    tracks: [],
    trackCount: 0,
    createdAt: new Date().toISOString(),
    type: 'custom',
  };
  const next = [playlist, ...playlists()].slice(0, 100);
  setPlaylists(next);
  persistPlaylists(next);
  return playlist;
}

export function renamePlaylist(id: string, name: string): void {
  const cleanName = (name || '').trim().slice(0, 80);
  if (!cleanName) return;
  const next = playlists().map((entry) => (entry.id === id ? { ...entry, name: cleanName } : entry));
  setPlaylists(next);
  persistPlaylists(next);
}

export function deletePlaylist(id: string): void {
  const next = playlists().filter((entry) => entry.id !== id);
  setPlaylists(next);
  persistPlaylists(next);
}

export function isInPlaylist(playlistId: string, trackId: string): boolean {
  const playlist = getPlaylist(playlistId);
  return Boolean(playlist && playlist.tracks.some((track) => track.id === trackId));
}

export function addTrackToPlaylist(playlistId: string, track: Track): 'added' | 'exists' | null {
  const clean = sanitizeTrack(track);
  const playlist = getPlaylist(playlistId);
  if (!clean || !playlist) return null;
  if (playlist.tracks.some((entry) => entry.id === clean.id)) return 'exists';
  const next = playlists().map((entry) => {
    if (entry.id !== playlistId) return entry;
    const tracks = [...entry.tracks, clean];
    return { ...entry, tracks, trackCount: tracks.length, cover: tracks[0]?.thumbnail };
  });
  setPlaylists(next);
  persistPlaylists(next);
  return 'added';
}

export function removeTrackFromPlaylist(playlistId: string, trackId: string): void {
  const next = playlists().map((entry) => {
    if (entry.id !== playlistId) return entry;
    const tracks = entry.tracks.filter((track) => track.id !== trackId);
    return { ...entry, tracks, trackCount: tracks.length, cover: tracks[0]?.thumbnail };
  });
  setPlaylists(next);
  persistPlaylists(next);
}

export function togglePlaylistTrack(playlistId: string, track: Track): 'added' | 'removed' | null {
  const playlist = getPlaylist(playlistId);
  if (!playlist) return null;
  if (isInPlaylist(playlistId, track.id)) {
    removeTrackFromPlaylist(playlistId, track.id);
    return 'removed';
  }
  return addTrackToPlaylist(playlistId, track) === 'added' ? 'added' : null;
}

export const library = {
  likedTracks,
  historyTracks,
  playlists,
  isLiked,
  toggleLike,
  addHistory,
  removeFromHistory,
  clearHistory,
  getPlaylist,
  createPlaylist,
  renamePlaylist,
  deletePlaylist,
  isInPlaylist,
  addTrackToPlaylist,
  removeTrackFromPlaylist,
  togglePlaylistTrack,
};
