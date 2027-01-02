import { createSignal, For, Show } from 'solid-js';
import {
  Clock,
  Heart,
  ListMusic,
  LoaderCircle,
  Play,
  Plus,
  Search,
  Shuffle,
  Sparkles,
  Trash2,
} from 'lucide-solid';
import { FALLBACK_CATALOG } from '../lib/catalog';
import { formatTotalDuration, pluralize } from '../lib/format';
import { trackDuration } from '../lib/format';
import {
  clearHistory,
  createPlaylist,
  historyTracks,
  likedTracks,
  playlists,
} from '../stores/library';
import { player } from '../stores/player';
import { navigate, openPlaylist, toast } from '../stores/ui';
import PlaylistCover from '../components/PlaylistCover';
import PlaylistNameDialog from '../components/PlaylistNameDialog';
import TrackRow from '../components/TrackRow';

type LibraryTab = 'liked' | 'playlists' | 'history';

export default function Library() {
  const [tab, setTab] = createSignal<LibraryTab>('liked');
  const [dialogOpen, setDialogOpen] = createSignal(false);

  const likedTotal = () => likedTracks().reduce((sum, track) => sum + trackDuration(track), 0);
  const historyTotal = () => historyTracks().reduce((sum, track) => sum + trackDuration(track), 0);

  const playLiked = () => {
    if (likedTracks().length) player.playContext(likedTracks(), 0);
  };

  const shuffleLiked = () => {
    if (likedTracks().length) player.playContext(likedTracks(), 0, true);
  };

  const mixLiked = () => {
    const list = likedTracks();
    if (!list.length || player.mixLoading()) return;
    toast('Building an AutoMix from your Liked Songs…');
    void player.startAutoMix(list[0]);
  };

  const mixFresh = () => {
    if (player.mixLoading()) return;
    toast('Building an AutoMix to get you started…');
    void player.startAutoMix(FALLBACK_CATALOG[0]);
  };

  const create = (name: string) => {
    const playlist = createPlaylist(name);
    setDialogOpen(false);
    toast(`Created “${playlist.name}”`);
    openPlaylist(playlist.id);
  };

  const wipeHistory = () => {
    clearHistory();
    toast('Listening history cleared');
  };

  return (
    <div class="screen library-screen">
      <header class="screen-head library-head">
        <div>
          <p class="eyebrow">Everything you keep</p>
          <h1 class="screen-title">Your Library</h1>
          <p class="screen-subtitle">
            Liked songs, playlists and listening history — kept on this device and synced when your SongBuddy account is connected.
          </p>
        </div>
        <button type="button" class="btn btn-primary library-new-btn" onClick={() => setDialogOpen(true)}>
          <Plus size={18} />
          New playlist
        </button>
      </header>

      <div class="seg-tabs" role="tablist" aria-label="Library sections">
        <button
          type="button"
          role="tab"
          class="seg-tab"
          classList={{ active: tab() === 'liked' }}
          aria-selected={tab() === 'liked'}
          onClick={() => setTab('liked')}
        >
          <Heart size={17} />
          Liked
          <span class="seg-count">{likedTracks().length}</span>
        </button>
        <button
          type="button"
          role="tab"
          class="seg-tab"
          classList={{ active: tab() === 'playlists' }}
          aria-selected={tab() === 'playlists'}
          onClick={() => setTab('playlists')}
        >
          <ListMusic size={17} />
          Playlists
          <span class="seg-count">{playlists().length}</span>
        </button>
        <button
          type="button"
          role="tab"
          class="seg-tab"
          classList={{ active: tab() === 'history' }}
          aria-selected={tab() === 'history'}
          onClick={() => setTab('history')}
        >
          <Clock size={17} />
          History
          <span class="seg-count">{historyTracks().length}</span>
        </button>
      </div>

      <Show when={tab() === 'liked'}>
        <Show
          when={likedTracks().length > 0}
          fallback={
            <div class="empty-state">
              <span class="empty-icon">
                <Heart size={30} strokeWidth={1.7} />
              </span>
              <h2>Songs you love live here</h2>
              <p>Tap the heart on any track to save it. Your liked songs stay with you across sessions and power better recommendations.</p>
              <div class="empty-actions">
                <button type="button" class="btn btn-primary" onClick={() => navigate('search')}>
                  <Search size={17} />
                  Find music
                </button>
                <button type="button" class="btn btn-soft" disabled={player.mixLoading()} onClick={mixFresh}>
                  <Show when={player.mixLoading()} fallback={<Sparkles size={17} />}>
                    <LoaderCircle size={17} class="spin" />
                  </Show>
                  Start AutoMix
                </button>
              </div>
            </div>
          }
        >
          <div class="collection-hero collection-liked">
            <span class="collection-glow" aria-hidden="true" />
            <div class="collection-art" aria-hidden="true">
              <Heart size={44} fill="currentColor" />
            </div>
            <div class="collection-copy">
              <p class="eyebrow">Collection</p>
              <h2>Liked Songs</h2>
              <p class="collection-meta">
                {pluralize(likedTracks().length, 'song')} · {formatTotalDuration(likedTotal())}
              </p>
              <div class="collection-actions">
                <button type="button" class="btn btn-primary" onClick={playLiked}>
                  <Play size={17} fill="currentColor" />
                  Play
                </button>
                <button type="button" class="btn btn-glass" onClick={shuffleLiked}>
                  <Shuffle size={17} />
                  Shuffle
                </button>
                <button type="button" class="btn btn-glass" disabled={player.mixLoading()} onClick={mixLiked}>
                  <Show when={player.mixLoading()} fallback={<Sparkles size={17} />}>
                    <LoaderCircle size={17} class="spin" />
                  </Show>
                  Start AutoMix
                </button>
              </div>
            </div>
          </div>

          <div class="track-list card-panel">
            <For each={likedTracks()}>
              {(track, i) => (
                <TrackRow track={track} context={likedTracks()} showIndex index={i()} showAlbum />
              )}
            </For>
          </div>
        </Show>
      </Show>

      <Show when={tab() === 'playlists'}>
        <Show
          when={playlists().length > 0}
          fallback={
            <div class="empty-state">
              <span class="empty-icon">
                <ListMusic size={30} strokeWidth={1.7} />
              </span>
              <h2>No playlists yet</h2>
              <p>Group songs by mood, moment or memory. Create one here, then add tracks from any song’s menu.</p>
              <div class="empty-actions">
                <button type="button" class="btn btn-primary" onClick={() => setDialogOpen(true)}>
                  <Plus size={18} />
                  New playlist
                </button>
              </div>
            </div>
          }
        >
          <div class="playlist-grid">
            <button type="button" class="playlist-add-card" onClick={() => setDialogOpen(true)}>
              <span class="playlist-add-icon">
                <Plus size={26} />
              </span>
              <span class="playlist-add-label">New playlist</span>
              <small>Start a fresh collection</small>
            </button>
            <For each={playlists()}>
              {(playlist) => {
                const total = () => playlist.tracks.reduce((sum, track) => sum + trackDuration(track), 0);
                return (
                  <article class="playlist-card">
                    <button
                      type="button"
                      class="playlist-card-hit"
                      onClick={() => openPlaylist(playlist.id)}
                      aria-label={`Open playlist ${playlist.name}`}
                    >
                      <span class="playlist-card-cover-wrap">
                        <PlaylistCover playlist={playlist} class="playlist-card-cover" />
                        <span class="playlist-card-play" aria-hidden="true">
                          <Play size={20} fill="currentColor" />
                        </span>
                      </span>
                      <span class="playlist-card-name">{playlist.name}</span>
                      <span class="playlist-card-meta">
                        {pluralize(playlist.tracks.length, 'track')}
                        {playlist.tracks.length > 0 ? ` · ${formatTotalDuration(total())}` : ' · Empty for now'}
                      </span>
                    </button>
                  </article>
                );
              }}
            </For>
          </div>
        </Show>
      </Show>

      <Show when={tab() === 'history'}>
        <Show
          when={historyTracks().length > 0}
          fallback={
            <div class="empty-state">
              <span class="empty-icon">
                <Clock size={30} strokeWidth={1.7} />
              </span>
              <h2>Nothing played yet</h2>
              <p>Songs you stream show up here, newest first, so it’s easy to find your way back to something you heard.</p>
              <div class="empty-actions">
                <button type="button" class="btn btn-primary" onClick={() => navigate('home')}>
                  <Play size={17} fill="currentColor" />
                  Start listening
                </button>
              </div>
            </div>
          }
        >
          <div class="collection-bar">
            <div>
              <p class="eyebrow">Last 50 songs</p>
              <h2 class="collection-bar-title">Recently played</h2>
              <p class="collection-meta">
                {pluralize(historyTracks().length, 'song')} · {formatTotalDuration(historyTotal())}
              </p>
            </div>
            <div class="collection-bar-actions">
              <button type="button" class="btn btn-primary btn-sm" onClick={() => player.playContext(historyTracks(), 0)}>
                <Play size={16} fill="currentColor" />
                Play all
              </button>
              <button type="button" class="btn btn-ghost btn-sm" onClick={wipeHistory}>
                <Trash2 size={16} />
                Clear history
              </button>
            </div>
          </div>
          <div class="track-list card-panel">
            <For each={historyTracks()}>
              {(track, i) => (
                <TrackRow track={track} context={historyTracks()} showIndex index={i()} showAlbum />
              )}
            </For>
          </div>
        </Show>
      </Show>

      <PlaylistNameDialog
        open={dialogOpen()}
        title="New playlist"
        eyebrow="Your library"
        submitLabel="Create playlist"
        onClose={() => setDialogOpen(false)}
        onSubmit={create}
      />
    </div>
  );
}
