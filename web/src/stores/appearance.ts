import { createSignal } from 'solid-js';
import type { Track } from '../types';
import {
  DEFAULT_PALETTE,
  extractPalette,
  getCachedImagePalette,
  paletteFromSeed,
  type Palette,
} from '../lib/colors';

const [artworkPalette, setArtworkPalette] = createSignal<Palette>(DEFAULT_PALETTE);

let activeKey = '';
let syncSeq = 0;

export { artworkPalette };

/** Updates the artwork-derived palette for the active track. Safe to call repeatedly. */
export async function syncArtworkPalette(track: Track | null): Promise<void> {
  const key = track ? `${track.id}|${track.thumbnail || ''}|${track.title}` : 'none';
  if (key === activeKey) return;
  activeKey = key;
  const seq = ++syncSeq;
  if (!track) {
    setArtworkPalette(DEFAULT_PALETTE);
    return;
  }
  const seedPalette = paletteFromSeed(`${track.title}|${track.artist}`);
  setArtworkPalette(seedPalette);
  if (track.id.startsWith('radio:') || !track.thumbnail) return;
  const cached = getCachedImagePalette(track.thumbnail);
  if (cached) {
    if (seq === syncSeq && activeKey === key) setArtworkPalette(cached);
    return;
  }
  const extracted = await extractPalette(track.thumbnail);
  if (extracted && seq === syncSeq && activeKey === key) setArtworkPalette(extracted);
}
