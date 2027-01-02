import { createSignal } from 'solid-js';
import type { Station, Track } from '../types';
import { FALLBACK_STATIONS, fetchRadioStations, RADIO_GENRES, stationMatchesGenre } from '../lib/radio';
import { readJson, writeJson } from '../lib/storage';
import { hashString } from '../lib/format';

const FAVORITES_KEY = 'songbuddy_v2_favorite_stations';

function normalizeFavorites(raw: unknown): Station[] {
  if (!Array.isArray(raw)) return [];
  const out: Station[] = [];
  const seen = new Set<string>();
  raw.forEach((entry, index) => {
    const station = mapStation(entry, index);
    if (!station || seen.has(station.id)) return;
    seen.add(station.id);
    out.push(station);
  });
  return out.slice(0, 60);
}

function mapStation(raw: unknown, index = 0): Station | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  const url = typeof data.url === 'string' ? data.url.trim() : '';
  const name = typeof data.name === 'string' ? data.name.trim().slice(0, 78) : '';
  if (!url.startsWith('https://') || !name) return null;
  const tags = Array.isArray(data.tags)
    ? data.tags.map((tag) => String(tag).trim().toLowerCase()).filter(Boolean).slice(0, 6)
    : [];
  const favicon = typeof data.favicon === 'string' && data.favicon.startsWith('https://') ? data.favicon : '';
  const id = typeof data.id === 'string' && data.id.trim() ? data.id.trim() : `st-${hashString(url)}-${index}`;
  const bitrate = Number(data.bitrate);
  return {
    id,
    name,
    url,
    favicon,
    tags,
    country: typeof data.country === 'string' ? data.country.slice(0, 32) : '',
    codec: typeof data.codec === 'string' ? data.codec.slice(0, 12) : '',
    bitrate: Number.isFinite(bitrate) && bitrate > 0 ? Math.round(bitrate) : undefined,
    homepage: typeof data.homepage === 'string' && data.homepage.startsWith('https://') ? data.homepage : undefined,
  };
}

export function stationToTrack(station: Station): Track {
  const tagLine = station.tags.slice(0, 2).join(' · ');
  const track: Track = {
    id: `radio:${station.id}`,
    title: station.name,
    artist: tagLine || 'Live radio',
    duration_formatted: 'LIVE',
    streamUrl: station.url,
  };
  if (station.favicon) track.thumbnail = station.favicon;
  return track;
}

const [stations, setStations] = createSignal<Station[]>([]);
const [stationsLoading, setStationsLoading] = createSignal(false);
const [stationsLoaded, setStationsLoaded] = createSignal(false);
const [usingFallback, setUsingFallback] = createSignal(false);
const [favoriteStations, setFavoriteStations] = createSignal<Station[]>(
  normalizeFavorites(readJson<unknown>(FAVORITES_KEY, [])),
);

let loadToken = 0;

export async function loadStations(force = false): Promise<void> {
  if (!force && (stationsLoaded() || stationsLoading())) return;
  const token = ++loadToken;
  setStationsLoading(true);
  try {
    const fresh = await fetchRadioStations();
    if (token !== loadToken) return;
    if (fresh.length >= 6) {
      setStations(fresh);
      setUsingFallback(false);
    } else {
      setStations(FALLBACK_STATIONS);
      setUsingFallback(true);
    }
  } catch {
    if (token !== loadToken) return;
    setStations(FALLBACK_STATIONS);
    setUsingFallback(true);
  } finally {
    if (token === loadToken) {
      setStationsLoading(false);
      setStationsLoaded(true);
    }
  }
}

export function isStationFavorite(stationOrId: Station | string): boolean {
  const id = typeof stationOrId === 'string' ? stationOrId : stationOrId.id;
  const url = typeof stationOrId === 'string' ? '' : stationOrId.url;
  return favoriteStations().some((entry) => entry.id === id || (url !== '' && entry.url === url));
}

export function toggleStationFavorite(station: Station): boolean {
  const exists = isStationFavorite(station);
  const next = exists
    ? favoriteStations().filter((entry) => entry.id !== station.id && entry.url !== station.url)
    : [station, ...favoriteStations()].slice(0, 60);
  setFavoriteStations(next);
  writeJson(FAVORITES_KEY, next);
  return !exists;
}

export const radioStore = {
  stations,
  stationsLoading,
  stationsLoaded,
  usingFallback,
  favoriteStations,
  loadStations,
  isStationFavorite,
  toggleStationFavorite,
  genres: RADIO_GENRES,
  matchesGenre: stationMatchesGenre,
  fallbackStations: FALLBACK_STATIONS,
};
