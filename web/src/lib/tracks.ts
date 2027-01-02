import type { Track } from '../types';

function cleanString(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function isSafeImageUrl(value: string): boolean {
  if (!value) return false;
  if (value.startsWith('data:image/')) return true;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

/** Live radio pseudo-tracks carry a direct stream URL and must not be queued or liked. */
export function isRadioTrack(track: Track | null | undefined): boolean {
  if (!track) return false;
  return Boolean(track.streamUrl) || track.id.startsWith('radio:');
}

export function sanitizeTrack(raw: unknown): Track | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  const id = cleanString(item.id ?? item.videoId ?? item.video_id);
  const streamUrl = cleanString(item.streamUrl ?? item.url);
  if (!id && !streamUrl) return null;

  const title = cleanString(item.title ?? item.name) || 'Unknown title';
  const artist = cleanString(item.artist ?? item.channel) || 'Unknown artist';
  const album = cleanString(item.album);
  const durationRaw = Number(item.duration);
  const duration = Number.isFinite(durationRaw) && durationRaw > 0 ? durationRaw : undefined;
  const durationFormatted = cleanString(item.duration_formatted ?? item.durationText);
  let thumbnail = cleanString(item.thumbnail ?? item.artwork ?? item.cover);
  if (thumbnail.includes('hq720.jpg')) thumbnail = thumbnail.replace('hq720.jpg', 'hqdefault.jpg');
  if (thumbnail && !isSafeImageUrl(thumbnail)) thumbnail = '';

  const track: Track = {
    id: id || `url:${streamUrl}`,
    title: title.slice(0, 300),
    artist: artist.slice(0, 200),
  };
  if (album) track.album = album.slice(0, 200);
  if (duration !== undefined) track.duration = duration;
  if (durationFormatted) track.duration_formatted = durationFormatted;
  if (thumbnail) track.thumbnail = thumbnail;
  if (streamUrl && streamUrl.startsWith('https://')) track.streamUrl = streamUrl;
  if (typeof item.hasSyncedLyrics === 'boolean') track.hasSyncedLyrics = item.hasSyncedLyrics;
  if (typeof item.lyricsStatus === 'string') track.lyricsStatus = item.lyricsStatus;
  else if (item.lyricsStatus === null) track.lyricsStatus = null;
  return track;
}

export function sanitizeTrackArray(raw: unknown, options: { dedupe?: boolean; limit?: number } = {}): Track[] {
  if (!Array.isArray(raw)) return [];
  const { dedupe = true, limit = 500 } = options;
  const out: Track[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const clean = sanitizeTrack(entry);
    if (!clean) continue;
    if (dedupe) {
      if (seen.has(clean.id)) continue;
      seen.add(clean.id);
    }
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}
