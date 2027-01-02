import type { Station } from '../types';
import { hashString } from './format';

export const RADIO_BROWSER_ENDPOINT =
  'https://all.api.radio-browser.info/json/stations/search?limit=80&hidebroken=true&order=clickcount&reverse=true&is_https=true';

export const FALLBACK_STATIONS: Station[] = [
  {
    id: 'fb-soma-groove-salad',
    name: 'SomaFM Groove Salad',
    url: 'https://ice1.somafm.com/groovesalad-128-mp3',
    favicon: 'https://somafm.com/img3/groovesalad-400.jpg',
    tags: ['ambient', 'downtempo', 'chill', 'electronic'],
    country: 'US',
    codec: 'MP3',
    bitrate: 128,
    homepage: 'https://somafm.com/groovesalad/',
  },
  {
    id: 'fb-soma-lush',
    name: 'SomaFM Lush',
    url: 'https://ice1.somafm.com/lush-128-mp3',
    favicon: 'https://somafm.com/img3/lush-400.jpg',
    tags: ['chill', 'dreamy', 'electronic', 'vocal'],
    country: 'US',
    codec: 'MP3',
    bitrate: 128,
    homepage: 'https://somafm.com/lush/',
  },
  {
    id: 'fb-radio-paradise',
    name: 'Radio Paradise',
    url: 'https://stream.radioparadise.com/aac-320',
    favicon: 'https://radioparadise.com/graphics/logo_400.png',
    tags: ['eclectic', 'rock', 'world', 'indie'],
    country: 'US',
    codec: 'AAC',
    bitrate: 320,
    homepage: 'https://radioparadise.com/',
  },
  {
    id: 'fb-fip',
    name: 'FIP',
    url: 'https://icecast.radiofrance.fr/fip-hifi.aac',
    favicon: 'https://www.radiofrance.fr/s3/cruiser-production/2020/06/2f5b0e0a-2e0f-4a6e-a6a4-1c5e1f8b0e65/1200x1200_fip.png',
    tags: ['jazz', 'eclectic', 'world', 'electronic'],
    country: 'FR',
    codec: 'AAC',
    bitrate: 192,
    homepage: 'https://www.radiofrance.fr/fip',
  },
  {
    id: 'fb-kexp',
    name: 'KEXP 90.3 FM',
    url: 'https://kexp-mp3-128.streamguys1.com/kexp128.mp3',
    favicon: 'https://www.kexp.org/static/assets/img/favicon/apple-touch-icon.png',
    tags: ['indie', 'alternative', 'rock', 'electronic'],
    country: 'US',
    codec: 'MP3',
    bitrate: 128,
    homepage: 'https://www.kexp.org/',
  },
  {
    id: 'fb-jazz24',
    name: 'Jazz24',
    url: 'https://live.wostreaming.net/direct/ppm-jazz24aac-ibc1',
    favicon: 'https://www.jazz24.org/favicon.ico',
    tags: ['jazz', 'smooth jazz', 'public radio'],
    country: 'US',
    codec: 'AAC',
    bitrate: 64,
    homepage: 'https://www.jazz24.org/',
  },
  {
    id: 'fb-classic-vinyl',
    name: 'Classic Vinyl HD',
    url: 'https://icecast.walmradio.com:8443/classic',
    favicon: 'https://icecast.walmradio.com:8443/classic.jpg',
    tags: ['classic hits', 'oldies', 'jazz', 'big band'],
    country: 'US',
    codec: 'MP3',
    bitrate: 320,
    homepage: 'https://walmradio.com/classic',
  },
  {
    id: 'fb-anon-fm',
    name: 'Anon.FM',
    url: 'https://icecast.anon.fm/radio',
    favicon: 'https://icecast.anon.fm/favicon.png',
    tags: ['electronic', 'experimental', 'downtempo', 'jazz'],
    country: 'US',
    codec: 'MP3',
    bitrate: 192,
    homepage: 'https://anon.fm/',
  },
  {
    id: 'fb-kusc',
    name: 'Classical KUSC',
    url: 'https://playerservices.streamtheworld.com/api/livestream-redirect/KUSCMP128.mp3',
    favicon: 'https://www.kusc.org/wp-content/uploads/2020/04/cropped-kusc-favicon-192x192.png',
    tags: ['classical', 'public radio', 'orchestra'],
    country: 'US',
    codec: 'MP3',
    bitrate: 128,
    homepage: 'https://www.kusc.org/',
  },
  {
    id: 'fb-nightride',
    name: 'Nightride FM',
    url: 'https://stream.nightride.fm/nightride.m4a',
    favicon: 'https://nightride.fm/img/logo.png',
    tags: ['synthwave', 'electronic', 'retrowave', 'chill'],
    country: 'US',
    codec: 'AAC',
    bitrate: 192,
    homepage: 'https://nightride.fm/',
  },
  {
    id: 'fb-soma-drone-zone',
    name: 'SomaFM Drone Zone',
    url: 'https://ice1.somafm.com/dronezone-128-mp3',
    favicon: 'https://somafm.com/img3/dronezone-400.jpg',
    tags: ['ambient', 'focus', 'space', 'chill'],
    country: 'US',
    codec: 'MP3',
    bitrate: 128,
    homepage: 'https://somafm.com/dronezone/',
  },
  {
    id: 'fb-soma-u80s',
    name: 'SomaFM Underground 80s',
    url: 'https://ice1.somafm.com/u80s-128-mp3',
    favicon: 'https://somafm.com/img3/u80s-400.jpg',
    tags: ['80s', 'synth', 'new wave', 'electronic'],
    country: 'US',
    codec: 'MP3',
    bitrate: 128,
    homepage: 'https://somafm.com/u80s/',
  },
  {
    id: 'fb-soma-fluid',
    name: 'SomaFM Fluid',
    url: 'https://ice1.somafm.com/fluid-128-mp3',
    favicon: 'https://somafm.com/img3/fluid-400.jpg',
    tags: ['hip hop', 'instrumental', 'rap', 'electronic'],
    country: 'US',
    codec: 'MP3',
    bitrate: 128,
    homepage: 'https://somafm.com/fluid/',
  },
  {
    id: 'fb-soma-metal',
    name: 'SomaFM Metal Detector',
    url: 'https://ice1.somafm.com/metal-128-mp3',
    favicon: 'https://somafm.com/img3/metal-400.jpg',
    tags: ['metal', 'rock', 'heavy metal', 'doom'],
    country: 'US',
    codec: 'MP3',
    bitrate: 128,
    homepage: 'https://somafm.com/metal/',
  },
];

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function parseTags(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const tag = part.trim().toLowerCase();
    if (!tag || tag.length > 26 || /^\d+$/.test(tag) || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= 6) break;
  }
  return out;
}

export function mapRadioBrowserStation(raw: unknown, index = 0): Station | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  const url = cleanText(data.url_resolved);
  if (!url.startsWith('https://')) return null;
  const name = cleanText(data.name).slice(0, 72);
  if (!name) return null;
  const faviconRaw = cleanText(data.favicon);
  const favicon = faviconRaw.startsWith('https://') ? faviconRaw : '';
  const bitrate = Number(data.bitrate);
  return {
    id: cleanText(data.stationuuid) || `rb-${hashString(url)}-${index}`,
    name,
    url,
    favicon,
    tags: parseTags(data.tags),
    country: cleanText(data.countrycode).toUpperCase().slice(0, 2) || cleanText(data.country).slice(0, 32),
    codec: cleanText(data.codec).toUpperCase().slice(0, 12),
    bitrate: Number.isFinite(bitrate) && bitrate > 0 ? Math.round(bitrate) : undefined,
    homepage: cleanText(data.homepage).startsWith('https://') ? cleanText(data.homepage) : undefined,
  };
}

export async function fetchRadioStations(signal?: AbortSignal): Promise<Station[]> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 9000);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const response = await fetch(RADIO_BROWSER_ENDPOINT, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Radio Browser answered ${response.status}`);
    const data = await response.json();
    if (!Array.isArray(data)) throw new Error('Unexpected station payload');
    const out: Station[] = [];
    const seen = new Set<string>();
    data.forEach((entry, index) => {
      const station = mapRadioBrowserStation(entry, index);
      if (!station) return;
      const dedupeKey = station.url;
      if (seen.has(dedupeKey) || seen.has(station.id)) return;
      seen.add(dedupeKey);
      seen.add(station.id);
      out.push(station);
    });
    return out;
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export interface RadioGenre {
  id: string;
  label: string;
  keywords: string[];
}

export const RADIO_GENRES: RadioGenre[] = [
  { id: 'all', label: 'All stations', keywords: [] },
  { id: 'chill', label: 'Chill', keywords: ['chill', 'ambient', 'downtempo', 'lounge', 'easy', 'relax', 'dreamy', 'lo-fi', 'lofi', 'downtempo', 'space'] },
  { id: 'jazz', label: 'Jazz & Soul', keywords: ['jazz', 'swing', 'bossa', 'blues', 'soul', 'funk', 'fusion'] },
  { id: 'electronic', label: 'Electronic', keywords: ['electronic', 'synth', 'techno', 'house', 'trance', 'edm', 'dnb', 'dance', 'electro', 'idm', 'retrowave'] },
  { id: 'rock', label: 'Rock', keywords: ['rock', 'metal', 'punk', 'alternative', 'indie', 'grunge', 'hardcore', 'new wave', '80s'] },
  { id: 'classical', label: 'Classical', keywords: ['classical', 'orchestra', 'opera', 'symphony', 'baroque', 'piano', 'chamber'] },
  { id: 'hiphop', label: 'Hip-Hop', keywords: ['hip hop', 'hip-hop', 'rap', 'r&b', 'rnb', 'urban', 'instrumental'] },
  { id: 'news', label: 'News & Talk', keywords: ['news', 'talk', 'public radio', 'politics', 'sport', 'sports'] },
];

export function stationMatchesGenre(station: Station, genreId: string): boolean {
  if (genreId === 'all') return true;
  const genre = RADIO_GENRES.find((g) => g.id === genreId);
  if (!genre) return true;
  const haystack = `${station.name} ${station.tags.join(' ')}`.toLowerCase();
  return genre.keywords.some((keyword) => haystack.includes(keyword));
}
