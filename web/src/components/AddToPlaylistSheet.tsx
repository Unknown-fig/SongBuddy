import { createEffect, createSignal, For, Show } from 'solid-js';
import { Check, Plus, X } from 'lucide-solid';
import {
  addTrackToPlaylist,
  createPlaylist,
  isInPlaylist,
  playlists,
} from '../stores/library';
import { closeAddToPlaylist, toast, ui } from '../stores/ui';
import { pluralize } from '../lib/format';
import Artwork from './Artwork';
import PlaylistCover from './PlaylistCover';
import Sheet from './Sheet';

export default function AddToPlaylistSheet() {
  const track = () => ui.playlistSheetTrack();
  const [creating, setCreating] = createSignal(false);
  const [name, setName] = createSignal('');
  let inputRef: HTMLInputElement | undefined;

  createEffect(() => {
    // Reset the inline "new playlist" form whenever a different track opens the sheet.
    ui.playlistSheetTrack()?.id;
    setCreating(false);
    setName('');
  });

  const beginCreate = () => {
    setCreating(true);
    setName('');
    window.setTimeout(() => inputRef?.focus(), 40);
  };

  const cancelCreate = () => {
    setCreating(false);
    setName('');
  };

  const submitCreate = (event: SubmitEvent) => {
    event.preventDefault();
    const t = track();
    const clean = name().trim();
    if (!t || !clean) return;
    const created = createPlaylist(clean);
    addTrackToPlaylist(created.id, t);
    toast(`Added to “${created.name}”`);
    cancelCreate();
    closeAddToPlaylist();
  };

  const addExisting = (playlistId: string, playlistName: string) => {
    const t = track();
    if (!t) return;
    if (isInPlaylist(playlistId, t.id)) {
      toast(`Already in “${playlistName}”`);
      return;
    }
    addTrackToPlaylist(playlistId, t);
    toast(`Added to “${playlistName}”`);
    closeAddToPlaylist();
  };

  return (
    <Show when={track()}>
      {(t) => (
        <Sheet open={true} onClose={closeAddToPlaylist} variant="bottom" label="Add to playlist" class="playlist-sheet">
          <div class="sheet-grabber" aria-hidden="true" />
          <header class="action-sheet-head">
            <Artwork src={t().thumbnail} title={t().title} artist={t().artist} class="action-sheet-art" alt="" />
            <div class="action-sheet-meta">
              <p class="eyebrow">Add to playlist</p>
              <h2 class="action-sheet-title">{t().title}</h2>
              <p class="action-sheet-artist">{t().artist}</p>
            </div>
            <button type="button" class="icon-btn" onClick={closeAddToPlaylist} aria-label="Close add to playlist">
              <X size={20} />
            </button>
          </header>

          <Show
            when={creating()}
            fallback={
              <button type="button" class="new-playlist-row" onClick={beginCreate}>
                <span class="new-playlist-icon">
                  <Plus size={20} />
                </span>
                <span class="new-playlist-text">
                  <strong>New playlist</strong>
                  <small>Start a fresh collection with this song</small>
                </span>
              </button>
            }
          >
            <form class="new-playlist-form" onSubmit={submitCreate}>
              <label class="field-label" for="new-playlist-name">
                Playlist name
              </label>
              <div class="inline-field">
                <input
                  id="new-playlist-name"
                  ref={inputRef}
                  class="text-field"
                  type="text"
                  maxlength={60}
                  autocomplete="off"
                  placeholder="Late night favourites"
                  value={name()}
                  onInput={(event) => setName(event.currentTarget.value)}
                />
                <button type="submit" class="btn btn-primary" disabled={!name().trim()}>
                  Create
                </button>
              </div>
              <button type="button" class="text-btn" onClick={cancelCreate}>
                Cancel
              </button>
            </form>
          </Show>

          <div class="playlist-picker">
            <p class="queue-section-label">Your playlists</p>
            <Show
              when={playlists().length > 0}
              fallback={<p class="playlist-picker-empty">You don’t have any playlists yet. Create one above to get started.</p>}
            >
              <div class="playlist-picker-list">
                <For each={playlists()}>
                  {(playlist) => {
                    const added = () => isInPlaylist(playlist.id, t().id);
                    return (
                      <button
                        type="button"
                        class="playlist-pick-row"
                        classList={{ added: added() }}
                        onClick={() => addExisting(playlist.id, playlist.name)}
                      >
                        <PlaylistCover playlist={playlist} class="playlist-pick-cover" />
                        <span class="playlist-pick-text">
                          <strong>{playlist.name}</strong>
                          <small>{pluralize(playlist.tracks.length, 'track')}</small>
                        </span>
                        <span class="playlist-pick-state" aria-hidden="true">
                          <Show when={added()} fallback={<Plus size={18} />}>
                            <Check size={18} />
                          </Show>
                        </span>
                      </button>
                    );
                  }}
                </For>
              </div>
            </Show>
          </div>
        </Sheet>
      )}
    </Show>
  );
}
