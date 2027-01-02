import { createSignal, For, Show, type Component } from 'solid-js';
import { Dynamic } from 'solid-js/web';
import { CloudMoon, House, LibraryBig, Plus, Radio, Search, Settings } from 'lucide-solid';
import type { ViewName } from '../types';
import { createPlaylist, playlists } from '../stores/library';
import { profileIdentity } from '../stores/profile';
import { navigate, openPlaylist, openSettings, toast, ui } from '../stores/ui';
import { pluralize } from '../lib/format';
import BrandMark from './BrandMark';
import PlaylistCover from './PlaylistCover';
import PlaylistNameDialog from './PlaylistNameDialog';

interface NavItem {
  id: ViewName;
  label: string;
  icon: Component<{ size?: number | string; strokeWidth?: number }>;
}

const NAV_ITEMS: NavItem[] = [
  { id: 'home', label: 'Home', icon: House },
  { id: 'search', label: 'Search', icon: Search },
  { id: 'library', label: 'Your Library', icon: LibraryBig },
  { id: 'radio', label: 'Radio', icon: Radio },
];

export default function Sidebar() {
  const [dialogOpen, setDialogOpen] = createSignal(false);

  const isNavActive = (id: ViewName) => {
    if (id === 'library') return ui.view() === 'library' || ui.view() === 'playlist';
    return ui.view() === id;
  };

  const create = (name: string) => {
    const playlist = createPlaylist(name);
    setDialogOpen(false);
    toast(`Created “${playlist.name}”`);
    openPlaylist(playlist.id);
  };

  const serverLabel = () => {
    const state = ui.serverOnline();
    if (state === true) return 'Server connected';
    if (state === false) return 'Offline picks';
    return 'Checking server';
  };

  return (
    <aside class="sidebar" aria-label="Primary navigation">
      <button type="button" class="brand" onClick={() => navigate('home')} aria-label="SongBuddy home">
        <BrandMark />
        <span class="brand-word">SongBuddy</span>
        <span class="brand-tag">v2</span>
      </button>

      <nav class="sidebar-nav" aria-label="Main">
        <For each={NAV_ITEMS}>
          {(item) => (
            <button
              type="button"
              class="nav-item"
              classList={{ active: isNavActive(item.id) }}
              aria-current={isNavActive(item.id) ? 'page' : undefined}
              onClick={() => navigate(item.id)}
            >
              <span class="nav-icon" aria-hidden="true">
                <Dynamic component={item.icon} size={20} />
              </span>
              <span>{item.label}</span>
            </button>
          )}
        </For>
      </nav>

      <div class="sidebar-playlists">
        <div class="sidebar-section-head">
          <span>Your playlists</span>
          <button
            type="button"
            class="sidebar-add-btn"
            aria-label="Create a new playlist"
            title="New playlist"
            onClick={() => setDialogOpen(true)}
          >
            <Plus size={17} />
          </button>
        </div>
        <Show
          when={playlists().length > 0}
          fallback={
            <div class="sidebar-playlists-empty">
              <p>No playlists yet.</p>
              <button type="button" class="link-btn" onClick={() => setDialogOpen(true)}>
                Make your first one
              </button>
            </div>
          }
        >
          <div class="sidebar-playlist-list">
            <For each={playlists()}>
              {(playlist) => (
                <button
                  type="button"
                  class="sidebar-playlist"
                  classList={{ active: ui.view() === 'playlist' && ui.playlistId() === playlist.id }}
                  onClick={() => openPlaylist(playlist.id)}
                  title={playlist.name}
                >
                  <PlaylistCover playlist={playlist} class="sidebar-playlist-cover" />
                  <span class="sidebar-playlist-text">
                    <strong>{playlist.name}</strong>
                    <small>{pluralize(playlist.tracks.length, 'track')}</small>
                  </span>
                </button>
              )}
            </For>
          </div>
        </Show>
      </div>

      <div class="sidebar-footer">
        <button
          type="button"
          class="sidebar-profile"
          onClick={() => openSettings('account')}
          title="Open your profile"
        >
          <span class="sidebar-profile-avatar" classList={{ 'has-photo': Boolean(profileIdentity().photo) }}>
            <Show when={profileIdentity().photo} fallback={<BrandMark />}>
              <img src={profileIdentity().photo} alt="" />
            </Show>
          </span>
          <span class="sidebar-profile-copy">
            <strong>{profileIdentity().heading}</strong>
            <small>{profileIdentity().hasProfile ? 'Your listening profile' : 'Name, photo & first steps'}</small>
          </span>
        </button>
        <button
          type="button"
          class="nav-item sidebar-settings"
          classList={{ active: ui.view() === 'settings' }}
          aria-current={ui.view() === 'settings' ? 'page' : undefined}
          onClick={() => navigate('settings')}
        >
          <span class="nav-icon" aria-hidden="true">
            <Settings size={20} />
          </span>
          <span>Settings</span>
        </button>
        <button
          type="button"
          class="server-pill"
          classList={{
            online: ui.serverOnline() === true,
            offline: ui.serverOnline() === false,
          }}
          onClick={() => navigate('settings')}
          title="Server connection — open settings"
        >
          <span class="server-dot" aria-hidden="true" />
          <span>{serverLabel()}</span>
        </button>
        <p class="sidebar-stream-note">
          <CloudMoon size={15} aria-hidden="true" />
          <span>Streaming only. Nothing is downloaded.</span>
        </p>
      </div>

      <PlaylistNameDialog
        open={dialogOpen()}
        title="New playlist"
        eyebrow="Your library"
        submitLabel="Create playlist"
        onClose={() => setDialogOpen(false)}
        onSubmit={create}
      />
    </aside>
  );
}
