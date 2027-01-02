import { createSignal, For, Show } from 'solid-js';
import {
  ArrowLeft,
  Clock,
  ListMusic,
  LoaderCircle,
  Pencil,
  Play,
  Search,
  Shuffle,
  Sparkles,
  Trash2,
} from 'lucide-solid';
import { FALLBACK_CATALOG } from '../lib/catalog';
import { formatTotalDuration, pluralize, trackDuration } from '../lib/format';
import {
  deletePlaylist,
  getPlaylist,
  removeTrackFromPlaylist,
  renamePlaylist,
} from '../stores/library';
import { player } from '../stores/player';
import { navigate, toast, ui } from '../stores/ui';
import PlaylistCover from '../components/PlaylistCover';
import PlaylistNameDialog from '../components/PlaylistNameDialog';
import Sheet from '../components/Sheet';
import TrackRow from '../components/TrackRow';

export default function Playlist() {
  const [renameOpen, setRenameOpen] = createSignal(false);
  const [deleteOpen, setDeleteOpen] = createSignal(false);

  const playlist = () => getPlaylist(ui.playlistId());
  const tracks = () => playlist()?.tracks || [];
  const totalDuration = () => tracks().reduce((sum, track) => sum + trackDuration(track), 0);
  const canPlay = () => tracks().length > 0;

  const play = () => {
    if (canPlay()) player.playContext(tracks(), 0);
  };

  const shuffle = () => {
    if (canPlay()) player.playContext(tracks(), 0, true);
  };

  const startMix = () => {
    const list = tracks();
    if (!list.length || player.mixLoading()) return;
    toast(`Building an AutoMix from “${playlist()?.name || 'this playlist'}”…`);
    void player.startAutoMix(list[0]);
  };

  const submitRename = (name: string) => {
    const current = playlist();
    if (!current) return;
    renamePlaylist(current.id, name);
    setRenameOpen(false);
    toast(`Renamed to “${name.trim()}”`);
  };

  const confirmDelete = () => {
    const current = playlist();
    if (!current) return;
    deletePlaylist(current.id);
    setDeleteOpen(false);
    toast(`Deleted “${current.name}”`);
    navigate('library');
  };

  const removeTrack = (trackId: string, title: string) => {
    const current = playlist();
    if (!current) return;
    removeTrackFromPlaylist(current.id, trackId);
    toast(`Removed “${title}” from this playlist`);
  };

  return (
    <div class="screen playlist-screen">
      <div class="playlist-top">
        <button type="button" class="back-btn" onClick={() => navigate('library')}>
          <ArrowLeft size={18} />
          Library
        </button>
      </div>

      <Show
        when={playlist()}
        fallback={
          <div class="empty-state">
            <span class="empty-icon">
              <ListMusic size={30} strokeWidth={1.7} />
            </span>
            <h2>This playlist isn’t here anymore</h2>
            <p>It may have been deleted or renamed. Head back to your library to find your other collections.</p>
            <div class="empty-actions">
              <button type="button" class="btn btn-primary" onClick={() => navigate('library')}>
                Back to library
              </button>
            </div>
          </div>
        }
      >
        {(current) => (
          <>
            <section class="collection-hero playlist-hero" aria-labelledby="playlist-title">
              <span class="collection-glow" aria-hidden="true" />
              <div class="collection-art playlist-hero-cover">
                <PlaylistCover playlist={current()} class="playlist-hero-cover-inner" />
              </div>
              <div class="collection-copy">
                <p class="eyebrow">Playlist</p>
                <h1 class="collection-title" id="playlist-title">
                  {current().name}
                </h1>
                <p class="collection-meta">
                  {pluralize(tracks().length, 'track')}
                  {tracks().length > 0 ? ` · ${formatTotalDuration(totalDuration())}` : ' · Ready when you are'}
                </p>
                <div class="collection-actions">
                  <button type="button" class="btn btn-primary" disabled={!canPlay()} onClick={play}>
                    <Play size={17} fill="currentColor" />
                    Play
                  </button>
                  <button type="button" class="btn btn-glass" disabled={!canPlay()} onClick={shuffle}>
                    <Shuffle size={17} />
                    Shuffle
                  </button>
                  <button
                    type="button"
                    class="btn btn-glass"
                    disabled={!canPlay() || player.mixLoading()}
                    onClick={startMix}
                  >
                    <Show when={player.mixLoading()} fallback={<Sparkles size={17} />}>
                      <LoaderCircle size={17} class="spin" />
                    </Show>
                    Start AutoMix
                  </button>
                  <span class="collection-actions-spacer" aria-hidden="true" />
                  <button
                    type="button"
                    class="collection-icon-btn"
                    aria-label={`Rename ${current().name}`}
                    title="Rename playlist"
                    onClick={() => setRenameOpen(true)}
                  >
                    <Pencil size={18} />
                  </button>
                  <button
                    type="button"
                    class="collection-icon-btn collection-icon-danger"
                    aria-label={`Delete ${current().name}`}
                    title="Delete playlist"
                    onClick={() => setDeleteOpen(true)}
                  >
                    <Trash2 size={18} />
                  </button>
                </div>
              </div>
            </section>

            <Show
              when={tracks().length > 0}
              fallback={
                <div class="empty-state">
                  <span class="empty-icon">
                    <ListMusic size={30} strokeWidth={1.7} />
                  </span>
                  <h2>This playlist is empty</h2>
                  <p>Find a song you like, open its menu and choose “Add to playlist”. Or let AutoMix pick the first track for you.</p>
                  <div class="empty-actions">
                    <button type="button" class="btn btn-primary" onClick={() => navigate('search')}>
                      <Search size={17} />
                      Find songs
                    </button>
                    <button
                      type="button"
                      class="btn btn-soft"
                      disabled={player.mixLoading()}
                      onClick={() => {
                        toast('Building an AutoMix to get you started…');
                        void player.startAutoMix(FALLBACK_CATALOG[0]);
                      }}
                    >
                      <Show when={player.mixLoading()} fallback={<Sparkles size={17} />}>
                        <LoaderCircle size={17} class="spin" />
                      </Show>
                      Start AutoMix
                    </button>
                  </div>
                </div>
              }
            >
              <div class="section-head playlist-tracks-head">
                <div>
                  <p class="eyebrow">In this playlist</p>
                  <h2 class="section-title">Tracks</h2>
                </div>
                <span class="section-note">
                  <Clock size={14} aria-hidden="true" />
                  {formatTotalDuration(totalDuration())}
                </span>
              </div>
              <div class="track-list card-panel">
                <For each={tracks()}>
                  {(track, i) => (
                    <TrackRow
                      track={track}
                      context={tracks()}
                      showIndex
                      index={i()}
                      showAlbum
                      onRemove={() => removeTrack(track.id, track.title)}
                      removeLabel={`Remove ${track.title} from this playlist`}
                    />
                  )}
                </For>
              </div>
            </Show>

            <PlaylistNameDialog
              open={renameOpen()}
              title="Rename playlist"
              eyebrow="Playlist"
              initialName={current().name}
              submitLabel="Save name"
              onClose={() => setRenameOpen(false)}
              onSubmit={submitRename}
            />

            <Sheet
              open={deleteOpen()}
              onClose={() => setDeleteOpen(false)}
              variant="center"
              label="Delete playlist"
              class="dialog-card"
            >
              <div class="dialog">
                <p class="eyebrow">Delete playlist</p>
                <h2 class="dialog-title">Delete “{current().name}”?</h2>
                <p class="dialog-copy">
                  The playlist and its {pluralize(tracks().length, 'track')} will be removed from your library. Your liked songs and
                  listening history stay untouched.
                </p>
                <div class="dialog-actions">
                  <button type="button" class="btn btn-ghost" onClick={() => setDeleteOpen(false)}>
                    Keep playlist
                  </button>
                  <button type="button" class="btn btn-danger" onClick={confirmDelete}>
                    <Trash2 size={16} />
                    Delete
                  </button>
                </div>
              </div>
            </Sheet>
          </>
        )}
      </Show>
    </div>
  );
}
