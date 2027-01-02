import type { Track } from '../types';

export function hashString(input: string): number {
  let hash = 5381;
  const str = String(input || '');
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash + str.charCodeAt(i)) | 0;
  }
  return hash >>> 0;
}

export function escapeXml(input: string): string {
  return String(input ?? '').replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&apos;';
    }
  });
}

export function initialsOf(text: string, maxChars = 2): string {
  const clean = String(text || '').trim();
  if (!clean) return 'SB';
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return words
      .slice(0, maxChars)
      .map((w) => Array.from(w)[0] || '')
      .join('')
      .toUpperCase();
  }
  return Array.from(clean).slice(0, maxChars).join('').toUpperCase();
}

export function formatTime(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function parseDurationLabel(label: string | undefined | null): number {
  if (!label) return 0;
  const parts = String(label).split(':').map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

export function trackDuration(track: Track | null | undefined): number {
  if (!track) return 0;
  if (typeof track.duration === 'number' && Number.isFinite(track.duration) && track.duration > 0) return track.duration;
  return parseDurationLabel(track.duration_formatted);
}

export function trackDurationLabel(track: Track | null | undefined): string {
  if (!track) return '0:00';
  const secs = trackDuration(track);
  if (secs > 0) return formatTime(secs);
  return track.duration_formatted || '—';
}

export function formatTotalDuration(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return '0 min';
  const mins = Math.round(totalSeconds / 60);
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h} hr ${m} min` : `${h} hr`;
}

export function pluralize(count: number, singular: string, plural?: string): string {
  return `${count} ${count === 1 ? singular : plural || `${singular}s`}`;
}

export function greetingForNow(date = new Date()): string {
  const hour = date.getHours();
  if (hour < 5) return 'Still up?';
  if (hour < 12) return 'Good morning';
  if (hour < 17) return 'Good afternoon';
  if (hour < 22) return 'Good evening';
  return 'Late-night listening';
}

export function dateEyebrow(date = new Date()): string {
  try {
    return new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' })
      .format(date)
      .toUpperCase();
  } catch {
    return '';
  }
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function artistFirst(artist: string): string {
  return String(artist || '').split(/,|&| ft\.? | feat\.? /i)[0].trim() || 'Artist';
}
