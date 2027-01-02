import { escapeXml, initialsOf } from './format';
import { rgba, paletteFromSeed } from './colors';

/** Generates a self-contained, on-brand cover for tracks without usable artwork. */
export function makeCoverDataUri(title: string, artist = ''): string {
  const pal = paletteFromSeed(`${title}::${artist}`);
  const initials = escapeXml(initialsOf(title, 2));
  const p = pal.primary;
  const s = pal.secondary;
  const bgA = `rgb(${Math.round(p[0] * 0.22)}, ${Math.round(p[1] * 0.2)}, ${Math.round(p[2] * 0.24)})`;
  const bgB = `rgb(${Math.round(s[0] * 0.16)}, ${Math.round(s[1] * 0.14)}, ${Math.round(s[2] * 0.22)})`;
  const pr = p.join(',');
  const sr = s.join(',');
  const bars = [18, 30, 22, 40, 26, 34, 16]
    .map((h, i) => {
      const x = 174 + i * 15;
      return `<rect x="${x}" y="${148 - h / 2}" width="8" height="${h}" rx="4" fill="rgba(255,255,255,${0.2 + (i % 3) * 0.12})"/>`;
    })
    .join('');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${bgA}"/>
      <stop offset="1" stop-color="${bgB}"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.78" cy="0.16" r="0.85">
      <stop offset="0" stop-color="rgba(${pr},0.92)"/>
      <stop offset="0.55" stop-color="rgba(${sr},0.32)"/>
      <stop offset="1" stop-color="rgba(${sr},0)"/>
    </radialGradient>
  </defs>
  <rect width="512" height="512" fill="url(#bg)"/>
  <rect width="512" height="512" fill="url(#glow)"/>
  <g fill="none" stroke="rgba(255,255,255,0.14)" stroke-width="2">
    <circle cx="392" cy="118" r="150"/>
    <circle cx="392" cy="118" r="112"/>
    <circle cx="392" cy="118" r="74"/>
  </g>
  <g opacity="0.9">${bars}</g>
  <text x="48" y="404" font-family="Manrope, Arial, sans-serif" font-weight="800" font-size="168" letter-spacing="-8" fill="#ffffff">${initials}</text>
  <rect x="48" y="430" width="64" height="6" rx="3" fill="rgba(${pr},1)"/>
  <circle cx="432" cy="433" r="14" fill="rgba(${pr},0.95)"/>
  <circle cx="432" cy="433" r="4" fill="${rgba([20, 14, 12], 0.85)}"/>
</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
