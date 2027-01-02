import { Show } from 'solid-js';
import { BookOpen, Ellipsis, Heart, MicVocal, X } from 'lucide-solid';
import type { Track } from '../types';
import { player } from '../stores/player';
import { isLiked, toggleLike } from '../stores/library';
import { openActions, toast } from '../stores/ui';
import { trackDurationLabel } from '../lib/format';
import { lyricsStatusOf } from '../lib/lyrics';
import { isRadioTrack } from '../lib/tracks';
import Artwork from './Artwork';
import EqualizerBars from './EqualizerBars';

interface TrackRowProps {
  track: Track;
  context?: Track[];
  index?: number;
  showIndex?: boolean;
  showArtwork?: boolean;
  showAlbum?: boolean;
  showLyricsBadge?: boolean;
  onRemove?: () => void;
  removeLabel?: string;
  class?: string;
}

export default function TrackRow(props: TrackRowProps) {
  const active = () => player.mode() === 'track' && player.currentTrack()?.id === props.track.id;
  const liked = () => isLiked(props.track.id);
  const context = () => (props.context && props.context.length ? props.context : [props.track]);
  const lyricsStatus = () => (props.showLyricsBadge ? lyricsStatusOf(props.track) : null);

  const play = () => {
    player.playOrToggle(props.track, context());
  };

  const like = (event: MouseEvent) => {
    event.stopPropagation();
    const saved = toggleLike(props.track);
    toast(saved ? 'Saved to Liked Songs' : 'Removed from Liked Songs');
  };

  const more = (event: MouseEvent) => {
    event.stopPropagation();
    openActions(props.track, context());
  };

  const remove = (event: MouseEvent) => {
    event.stopPropagation();
    props.onRemove?.();
  };

  return (
    <div class={`track-row ${props.class || ''}`} classList={{ active: active() }}>
      <button
        type="button"
        class="track-row-hit"
        onClick={play}
        aria-label={`${active() && player.isPlaying() ? 'Pause' : 'Play'} ${props.track.title} by ${props.track.artist}`}
      >
        <Show when={props.showIndex}>
          <span class="track-row-index" aria-hidden="true">
            <Show when={active()} fallback={props.index !== undefined ? props.index + 1 : ''}>
              <EqualizerBars paused={!player.isPlaying()} />
            </Show>
          </span>
        </Show>
        <Show when={props.showArtwork !== false}>
          <Artwork
            src={props.track.thumbnail}
            title={props.track.title}
            artist={props.track.artist}
            class="track-row-art"
            alt=""
          />
        </Show>
        <span class="track-row-text">
          <span class="track-row-title-row">
            <span class="track-row-title">{props.track.title}</span>
            <Show when={lyricsStatus()}>
              {(status) => (
                <span class="v2-sync-badge" classList={{ 'is-plain': status() === 'plain' }}>
                  <Show when={status() !== 'plain'} fallback={<BookOpen size={11} aria-hidden="true" />}>
                    <MicVocal size={11} aria-hidden="true" />
                  </Show>
                  {status() === 'plain' ? 'Lyrics' : 'Synced lyrics'}
                </span>
              )}
            </Show>
          </span>
          <span class="track-row-artist">{props.track.artist}</span>
        </span>
        <Show when={props.showAlbum && props.track.album}>
          <span class="track-row-album">{props.track.album}</span>
        </Show>
        <span class="track-row-duration" aria-hidden="true">
          {trackDurationLabel(props.track)}
        </span>
      </button>
      <div class="track-row-actions">
        <Show when={!isRadioTrack(props.track)}>
          <button
            type="button"
            class="row-icon-btn like-btn"
            classList={{ 'is-liked': liked() }}
            aria-label={liked() ? `Remove ${props.track.title} from Liked Songs` : `Save ${props.track.title} to Liked Songs`}
            aria-pressed={liked()}
            title={liked() ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
            onClick={like}
          >
            <Heart size={18} />
          </button>
        </Show>
        <Show when={props.onRemove}>
          <button
            type="button"
            class="row-icon-btn"
            aria-label={props.removeLabel || `Remove ${props.track.title}`}
            title={props.removeLabel || 'Remove'}
            onClick={remove}
          >
            <X size={18} />
          </button>
        </Show>
        <button
          type="button"
          class="row-icon-btn"
          aria-label={`More options for ${props.track.title}`}
          title="More options"
          onClick={more}
        >
          <Ellipsis size={18} />
        </button>
      </div>
    </div>
  );
}
