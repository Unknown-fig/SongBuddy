import { For, Show } from 'solid-js';
import { ListMusic } from 'lucide-solid';
import type { Playlist } from '../types';
import Artwork from './Artwork';

export default function PlaylistCover(props: { playlist: Playlist; class?: string }) {
  const tracks = () => props.playlist.tracks.slice(0, 4);
  return (
    <span class={`playlist-cover ${props.class || ''}`} classList={{ solo: tracks().length === 1, empty: tracks().length === 0 }}>
      <Show
        when={tracks().length > 0}
        fallback={
          <span class="playlist-cover-empty">
            <ListMusic size={28} strokeWidth={1.8} />
          </span>
        }
      >
        <For each={tracks()}>
          {(track) => <Artwork src={track.thumbnail} title={track.title} artist={track.artist} alt="" />}
        </For>
      </Show>
    </span>
  );
}
