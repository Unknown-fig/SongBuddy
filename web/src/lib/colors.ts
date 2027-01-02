import { clamp, hashString } from './format';

export type RGB = [number, number, number];

export interface Palette {
  primary: RGB;
  secondary: RGB;
  /** Keep the exact colours in light mode instead of tuning them for contrast. */
  exact?: boolean;
}

export const DEFAULT_PALETTE: Palette = {
  primary: [66, 85, 123],
  secondary: [124, 140, 198],
  exact: true,
};

const HASH_PALETTES: Palette[] = [
  { primary: [66, 85, 123], secondary: [124, 140, 198] },
  { primary: [64, 126, 255], secondary: [38, 208, 196] },
  { primary: [245, 166, 35], secondary: [255, 99, 72] },
  { primary: [124, 92, 255], secondary: [255, 99, 180] },
  { primary: [34, 197, 94], secondary: [45, 212, 191] },
  { primary: [244, 63, 94], secondary: [251, 146, 60] },
  { primary: [6, 182, 212], secondary: [96, 165, 250] },
  { primary: [232, 121, 249], secondary: [251, 191, 36] },
  { primary: [163, 230, 53], secondary: [34, 211, 238] },
  { primary: [99, 102, 241], secondary: [251, 113, 133] },
];

export const ACCENT_PRESETS: Record<string, { label: string; palette: Palette }> = {
  indigo: { label: 'Indigo', palette: { primary: [66, 85, 123], secondary: [124, 140, 198], exact: true } },
  ember: { label: 'Ember', palette: { primary: [255, 107, 61], secondary: [255, 84, 138] } },
  tide: { label: 'Tide', palette: { primary: [47, 125, 246], secondary: [34, 211, 238] } },
  citrus: { label: 'Citrus', palette: { primary: [236, 184, 54], secondary: [255, 126, 76] } },
  berry: { label: 'Berry', palette: { primary: [229, 72, 124], secondary: [168, 85, 247] } },
};

export function paletteFromSeed(seed: string): Palette {
  const hash = hashString(seed || 'songbuddy');
  return HASH_PALETTES[hash % HASH_PALETTES.length];
}

export function rgba(rgb: RGB, alpha: number): string {
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

export function rgbToHsl(rgb: RGB): [number, number, number] {
  const r = rgb[0] / 255;
  const g = rgb[1] / 255;
  const b = rgb[2] / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r:
        h = (g - b) / d + (g < b ? 6 : 0);
        break;
      case g:
        h = (b - r) / d + 2;
        break;
      default:
        h = (r - g) / d + 4;
    }
    h /= 6;
  }
  return [h, s, l];
}

export function hslToRgb(h: number, s: number, l: number): RGB {
  const hue = ((h % 1) + 1) % 1;
  const sat = clamp(s, 0, 1);
  const lum = clamp(l, 0, 1);
  if (sat === 0) {
    const v = Math.round(lum * 255);
    return [v, v, v];
  }
  const q = lum < 0.5 ? lum * (1 + sat) : lum + sat - lum * sat;
  const p = 2 * lum - q;
  const channel = (t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return [
    Math.round(channel(hue + 1 / 3) * 255),
    Math.round(channel(hue) * 255),
    Math.round(channel(hue - 1 / 3) * 255),
  ];
}

function channelLuminance(v: number): number {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function relativeLuminance(rgb: RGB): number {
  return 0.2126 * channelLuminance(rgb[0]) + 0.7152 * channelLuminance(rgb[1]) + 0.0722 * channelLuminance(rgb[2]);
}

export function contrastRatio(a: RGB, b: RGB): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

function hueDelta(a: number, b: number): number {
  const d = Math.abs(a - b);
  return Math.min(d, 1 - d);
}

/** Shapes an arbitrary source color into an accessible UI accent for the active base theme. */
export function tuneAccent(rgb: RGB, isLight: boolean, role: 'primary' | 'secondary'): RGB {
  const [h, s0, l0] = rgbToHsl(rgb);
  const minSat = role === 'primary' ? 0.58 : 0.52;
  const s = clamp(Math.max(s0, minSat), minSat, 0.94);
  const targetL = isLight ? (role === 'primary' ? 0.44 : 0.5) : role === 'primary' ? 0.64 : 0.7;
  const l = clamp(targetL + (l0 - 0.55) * 0.16, isLight ? 0.36 : 0.56, isLight ? 0.54 : 0.76);
  return hslToRgb(h, s, l);
}

export interface AppliedAccent {
  primary: RGB;
  secondary: RGB;
  onAccent: string;
  onAccentRgb: RGB;
}

export function applyPaletteToDocument(palette: Palette, isLight: boolean): AppliedAccent {
  const exact = Boolean(palette.exact) && isLight;
  const primary = exact ? palette.primary : tuneAccent(palette.primary, isLight, 'primary');
  const secondary = exact ? palette.secondary : tuneAccent(palette.secondary, isLight, 'secondary');
  const ink: RGB = [27, 27, 31];
  const white: RGB = [255, 255, 255];
  const useWhite = contrastRatio(primary, white) >= contrastRatio(primary, ink);
  const onAccent = useWhite ? '#ffffff' : '#1b1b1f';
  const onAccentRgb: RGB = useWhite ? white : ink;

  const root = document.documentElement.style;
  const p = primary.join(', ');
  const s = secondary.join(', ');
  root.setProperty('--accent-rgb', p);
  root.setProperty('--accent-2-rgb', s);
  root.setProperty('--on-accent', onAccent);
  root.setProperty('--on-accent-rgb', onAccentRgb.join(', '));
  root.setProperty('--accent-soft', `rgba(${p}, ${isLight ? 0.12 : 0.16})`);
  root.setProperty('--accent-faint', `rgba(${p}, ${isLight ? 0.06 : 0.08})`);
  root.setProperty('--accent-ring', `rgba(${p}, ${isLight ? 0.34 : 0.42})`);
  root.setProperty('--accent-glow', `rgba(${s}, ${isLight ? 0.16 : 0.24})`);

  return { primary, secondary, onAccent, onAccentRgb };
}

const extractionCache = new Map<string, Palette | null>();
const extractionPending = new Map<string, Promise<Palette | null>>();

export function getCachedImagePalette(url: string): Palette | null | undefined {
  return extractionCache.get(url);
}

function analyzeImage(img: HTMLImageElement): Palette | null {
  if (typeof document === 'undefined') return null;
  const sw = img.naturalWidth || img.width;
  const sh = img.naturalHeight || img.height;
  if (!sw || !sh) return null;
  const size = 56;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  const side = Math.min(sw, sh);
  const sx = (sw - side) / 2;
  const sy = (sh - side) / 2;
  ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
  const data = ctx.getImageData(0, 0, size, size).data;

  interface Bucket {
    weight: number;
    r: number;
    g: number;
    b: number;
  }
  const buckets = new Map<number, Bucket>();
  let validPixels = 0;

  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 200) continue;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const [, sat, lum] = rgbToHsl([r, g, b]);
    if (sat < 0.2 || lum < 0.1 || lum > 0.9) continue;
    validPixels++;
    // Favor saturated mid-tones; de-emphasize near-white and near-black pixels.
    const weight = (0.3 + sat) * (1 - Math.abs(lum - 0.55) * 1.15);
    if (weight <= 0) continue;
    const key = ((r >> 5) << 10) | ((g >> 5) << 5) | (b >> 5);
    const existing = buckets.get(key);
    if (existing) {
      existing.weight += weight;
      existing.r += r * weight;
      existing.g += g * weight;
      existing.b += b * weight;
    } else {
      buckets.set(key, { weight, r: r * weight, g: g * weight, b: b * weight });
    }
  }

  if (validPixels < 24 || buckets.size === 0) return null;

  const ranked = Array.from(buckets.values())
    .map((bucket) => {
      const color: RGB = [
        Math.round(bucket.r / bucket.weight),
        Math.round(bucket.g / bucket.weight),
        Math.round(bucket.b / bucket.weight),
      ];
      const [h, s] = rgbToHsl(color);
      return { color, hue: h, sat: s, score: bucket.weight * (0.55 + s * 0.75) };
    })
    .sort((a, b) => b.score - a.score);

  const top = ranked[0];
  let second = ranked.find((entry) => hueDelta(entry.hue, top.hue) > 0.085 && entry.score >= top.score * 0.12);

  let secondaryColor: RGB;
  if (second) {
    secondaryColor = second.color;
  } else {
    const [h, s, l] = rgbToHsl(top.color);
    const shift = h > 0.5 ? -0.11 : 0.11;
    secondaryColor = hslToRgb(h + shift, clamp(Math.max(s, 0.6) + 0.06, 0.55, 0.95), clamp(l + 0.03, 0.35, 0.72));
  }

  return { primary: top.color, secondary: secondaryColor };
}

export function extractPalette(url: string): Promise<Palette | null> {
  if (!url) return Promise.resolve(null);
  if (extractionCache.has(url)) return Promise.resolve(extractionCache.get(url) ?? null);
  const queued = extractionPending.get(url);
  if (queued) return queued;

  const task = new Promise<Palette | null>((resolve) => {
    if (typeof Image === 'undefined') {
      extractionCache.set(url, null);
      resolve(null);
      return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    let settled = false;
    const finish = (value: Palette | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      extractionCache.set(url, value);
      extractionPending.delete(url);
      resolve(value);
    };
    const timer = window.setTimeout(() => finish(null), 7000);
    img.onload = () => {
      try {
        finish(analyzeImage(img));
      } catch {
        finish(null);
      }
    };
    img.onerror = () => finish(null);
    img.src = url;
  });

  extractionPending.set(url, task);
  return task;
}
