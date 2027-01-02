import { Show } from 'solid-js';
import { Ellipsis, Heart, Pause, Play } from 'lucide-solid';
import type { Track } from '../types';
import { player } from '../stores/player';
import { isLiked, toggleLike } from '../stores/library';
import { openActions, toast } from '../stores/ui';
import Artwork from './Artwork';
import EqualizerBars from './EqualizerBars';

interface TrackCardProps {
  track: Track;
  context?: Track[];
  why?: string;
  class?: string;
}

export default function TrackCard(props: TrackCardProps) {
  const active = () => player.mode() === 'track' && player.currentTrack()?.id === props.track.id;
  const liked = () => isLiked(props.track.id);
  const context = () => (props.context && props.context.length ? props.context : [props.track]);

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

  return (
    <article class={`track-card ${props.class || ''}`} classList={{ active: active() }}>
      <div class="track-card-art-wrap">
        <button
          type="button"
          class="track-card-art-btn"
          onClick={play}
          aria-label={`${active() && player.isPlaying() ? 'Pause' : 'Play'} ${props.track.title} by ${props.track.artist}`}
        >
          <Artwork src={props.track.thumbnail} title={props.track.title} artist={props.track.artist} class="track-card-art" alt="" />
          <span class="track-card-play" aria-hidden="true">
            <Show when={active() && player.isPlaying()} fallback={<Play size={20} fill="currentColor" />}>
              <Pause size={20} fill="currentColor" />
            </Show>
          </span>
          <Show when={active()}>
            <span class="track-card-now" aria-hidden="true">
              <EqualizerBars paused={!player.isPlaying()} />
            </span>
          </Show>
        </button>
        <div class="track-card-tools">
          <button
            type="button"
            class="glass-icon-btn like-btn"
            classList={{ 'is-liked': liked() }}
            aria-label={liked() ? `Remove ${props.track.title} from Liked Songs` : `Save ${props.track.title} to Liked Songs`}
            aria-pressed={liked()}
            title={liked() ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
            onClick={like}
          >
            <Heart size={16} />
          </button>
          <button
            type="button"
            class="glass-icon-btn"
            aria-label={`More options for ${props.track.title}`}
            title="More options"
            onClick={more}
          >
            <Ellipsis size={16} />
          </button>
        </div>
      </div>
      <div class="track-card-meta">
        <button type="button" class="track-card-title" onClick={play}>
          {props.track.title}
        </button>
        <span class="track-card-artist">{props.track.artist}</span>
        <Show when={props.why}>
          <span class="track-card-why">{props.why}</span>
        </Show>
      </div>
    </article>
  );
}
