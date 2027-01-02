import { createMemo, createSignal, For, onMount, Show } from 'solid-js';
import {
  Heart,
  LoaderCircle,
  Pause,
  Play,
  RadioTower,
  RefreshCw,
  Search,
  WifiOff,
  X,
} from 'lucide-solid';
import type { Station } from '../types';
import { pluralize } from '../lib/format';
import { player } from '../stores/player';
import { radioStore } from '../stores/radio';
import { toast } from '../stores/ui';
import Artwork from '../components/Artwork';

function stationDetail(station: Station): string {
  const bits: string[] = [];
  if (station.codec) bits.push(station.codec);
  if (station.bitrate) bits.push(`${station.bitrate} kbps`);
  if (station.country) bits.push(station.country);
  return bits.join(' · ');
}

function StationCard(props: { station: Station }) {
  const station = () => props.station;
  const active = () => player.mode() === 'radio' && player.station()?.id === station().id;
  const playing = () => active() && player.isPlaying();
  const loading = () => active() && player.isLoading();
  const favorite = () => radioStore.isStationFavorite(station());
  const tagline = () => station().tags.slice(0, 3).join(' · ') || 'Live radio';
  const detail = () => stationDetail(station());

  const play = () => {
    player.toggleStation(station());
  };

  const toggleFavorite = (event: MouseEvent) => {
    event.stopPropagation();
    const saved = radioStore.toggleStationFavorite(station());
    toast(saved ? `Saved “${station().name}” to your stations` : `Removed “${station().name}” from your stations`);
  };

  return (
    <article class="station-card" classList={{ active: active() }}>
      <div class="station-card-top">
        <button
          type="button"
          class="station-art-btn"
          onClick={play}
          aria-label={`${playing() ? 'Pause' : 'Play'} ${station().name} live`}
        >
          <Artwork
            src={station().favicon}
            title={station().name}
            artist={tagline()}
            class="station-art"
            alt=""
          />
          <span class="station-play" aria-hidden="true">
            <Show
              when={!loading()}
              fallback={<LoaderCircle size={22} class="spin" />}
            >
              <Show when={playing()} fallback={<Play size={22} fill="currentColor" />}>
                <Pause size={22} fill="currentColor" />
              </Show>
            </Show>
          </span>
          <Show when={active()}>
            <span class="station-live-badge">
              <span class="live-pulse" aria-hidden="true" />
              {loading() ? 'Tuning in' : 'LIVE'}
            </span>
          </Show>
        </button>
        <button
          type="button"
          class="glass-icon-btn like-btn station-fav"
          classList={{ 'is-liked': favorite() }}
          aria-label={favorite() ? `Remove ${station().name} from your stations` : `Save ${station().name} to your stations`}
          aria-pressed={favorite()}
          title={favorite() ? 'Remove from your stations' : 'Save station'}
          onClick={toggleFavorite}
        >
          <Heart size={16} />
        </button>
      </div>
      <div class="station-meta">
        <button type="button" class="station-name" onClick={play}>
          {station().name}
        </button>
        <p class="station-tags">{tagline()}</p>
        <Show when={detail()}>
          <p class="station-detail">{detail()}</p>
        </Show>
      </div>
    </article>
  );
}

export default function Radio() {
  const [query, setQuery] = createSignal('');
  const [genre, setGenre] = createSignal('all');

  onMount(() => {
    void radioStore.loadStations();
  });

  const stations = () => radioStore.stations();

  const filtered = createMemo(() => {
    const q = query().trim().toLowerCase();
    const genreId = genre();
    return stations().filter((station) => {
      if (!radioStore.matchesGenre(station, genreId)) return false;
      if (!q) return true;
      const haystack = `${station.name} ${station.tags.join(' ')} ${station.country || ''}`.toLowerCase();
      return haystack.includes(q);
    });
  });

  const favorites = createMemo(() => {
    const q = query().trim().toLowerCase();
    if (genre() !== 'all' || q) return [];
    return radioStore.favoriteStations();
  });

  const showInitialLoading = () => radioStore.stationsLoading() && stations().length === 0;
  const filtering = () => Boolean(query().trim()) || genre() !== 'all';

  const refresh = () => {
    if (radioStore.stationsLoading()) return;
    void radioStore.loadStations(true);
  };

  const resetFilters = () => {
    setQuery('');
    setGenre('all');
  };

  const resultLabel = () => {
    const shown = filtered().length;
    if (showInitialLoading()) return 'Tuning the dial…';
    if (filtering()) return `${shown} of ${pluralize(stations().length, 'station')}`;
    return `${pluralize(stations().length, 'live station')}`;
  };

  return (
    <div class="screen radio-screen">
      <header class="screen-head radio-head">
        <div>
          <p class="eyebrow">Live broadcasts</p>
          <h1 class="screen-title">Radio</h1>
          <p class="screen-subtitle">
            Tune in to live stations from around the world. Streams start instantly, and nothing here touches your liked songs or
            playlists.
          </p>
        </div>
        <button
          type="button"
          class="btn btn-soft radio-refresh"
          disabled={radioStore.stationsLoading()}
          onClick={refresh}
        >
          <RefreshCw size={17} class={radioStore.stationsLoading() ? 'spin' : undefined} />
          {radioStore.stationsLoading() ? 'Refreshing…' : 'Refresh stations'}
        </button>
      </header>

      <div class="radio-toolbar">
        <div class="radio-filter">
          <span class="radio-filter-icon" aria-hidden="true">
            <Search size={19} />
          </span>
          <input
            type="text"
            class="radio-filter-input"
            inputmode="search"
            enterkeyhint="search"
            autocomplete="off"
            spellcheck={false}
            maxlength={80}
            placeholder="Filter by name, genre or country…"
            aria-label="Filter radio stations"
            value={query()}
            onInput={(event) => setQuery(event.currentTarget.value)}
          />
          <Show when={query()}>
            <button type="button" class="search-clear" onClick={() => setQuery('')} aria-label="Clear station filter">
              <X size={17} />
            </button>
          </Show>
        </div>
        <span class="radio-count" aria-live="polite">
          {resultLabel()}
        </span>
      </div>

      <div class="chip-row radio-genres" role="group" aria-label="Filter by genre">
        <For each={radioStore.genres}>
          {(item) => (
            <button
              type="button"
              class="filter-chip"
              classList={{ active: genre() === item.id }}
              aria-pressed={genre() === item.id}
              onClick={() => setGenre(item.id)}
            >
              {item.label}
            </button>
          )}
        </For>
      </div>

      <Show when={radioStore.usingFallback() && !showInitialLoading()}>
        <div class="inline-notice" role="status">
          <WifiOff size={17} />
          <span>
            The live station directory didn’t answer, so these hand-picked streams are standing in. They still play live — hit
            refresh to try the directory again.
          </span>
        </div>
      </Show>

      <Show when={favorites().length > 0}>
        <section class="radio-section" aria-labelledby="radio-favorites-heading">
          <div class="section-head">
            <div>
              <p class="eyebrow">Always one tap away</p>
              <h2 class="section-title" id="radio-favorites-heading">
                Your stations
              </h2>
            </div>
            <span class="section-note">{pluralize(favorites().length, 'saved station')}</span>
          </div>
          <div class="station-grid station-grid-favorites">
            <For each={favorites()}>{(station) => <StationCard station={station} />}</For>
          </div>
        </section>
      </Show>

      <section class="radio-section" aria-labelledby="radio-all-heading">
        <div class="section-head">
          <div>
            <p class="eyebrow">{filtering() ? 'Matching your filters' : 'On the air right now'}</p>
            <h2 class="section-title" id="radio-all-heading">
              {filtering() ? 'Filtered stations' : 'All stations'}
            </h2>
          </div>
          <Show when={filtering()}>
            <button type="button" class="text-btn" onClick={resetFilters}>
              Clear filters
            </button>
          </Show>
        </div>

        <Show
          when={!showInitialLoading()}
          fallback={
            <div class="station-grid" aria-label="Loading radio stations" aria-busy="true">
              <For each={[0, 1, 2, 3, 4, 5]}>
                {(i) => (
                  <div class="station-skeleton" style={`animation-delay:${i * 80}ms`}>
                    <span class="station-skeleton-art" />
                    <span class="station-skeleton-line" />
                    <span class="station-skeleton-line short" />
                  </div>
                )}
              </For>
            </div>
          }
        >
          <Show
            when={filtered().length > 0}
            fallback={
              <div class="empty-state">
                <span class="empty-icon">
                  <RadioTower size={30} strokeWidth={1.7} />
                </span>
                <h2>No stations match those filters</h2>
                <p>Try a different genre, a shorter search term, or jump back to every station that’s on the air.</p>
                <div class="empty-actions">
                  <button type="button" class="btn btn-primary" onClick={resetFilters}>
                    Show all stations
                  </button>
                </div>
              </div>
            }
          >
            <div class="station-grid">
              <For each={filtered()}>{(station) => <StationCard station={station} />}</For>
            </div>
          </Show>
        </Show>
      </section>
    </div>
  );
}
