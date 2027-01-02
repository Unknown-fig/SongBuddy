import type { Track } from '../types';
import { toast } from '../stores/ui';
import { isRadioTrack } from './tracks';

export type ShareOutcome = 'shared' | 'copied' | 'cancelled' | 'failed';

/**
 * Shares a track using the native share sheet where available and falls back
 * to copying a link. Nothing about the audio stream itself leaves the app.
 */
export async function shareTrack(track: Track): Promise<ShareOutcome> {
  if (typeof window === 'undefined') return 'failed';
  const pageUrl = `${window.location.origin}${window.location.pathname}`;
  const radio = isRadioTrack(track);
  const text = radio
    ? `Listening to ${track.title} live on SongBuddy Radio`
    : `Listening to ${track.title} by ${track.artist} on SongBuddy`;
  const payload = {
    title: `SongBuddy — ${track.title}`,
    text,
    url: pageUrl,
  };

  if (typeof navigator.share === 'function') {
    try {
      await navigator.share(payload);
      return 'shared';
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return 'cancelled';
      // Permission or platform failure: fall through to clipboard.
    }
  }

  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(`${text} — ${pageUrl}`);
      return 'copied';
    } catch {
      // Clipboard permission denied: report gracefully below.
    }
  }
  return 'failed';
}

export async function shareTrackWithFeedback(track: Track): Promise<ShareOutcome> {
  const outcome = await shareTrack(track);
  if (outcome === 'copied') toast('Link copied to clipboard');
  else if (outcome === 'failed') toast('Sharing isn’t available in this browser.', { tone: 'error' });
  return outcome;
}
