import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, type Component } from 'solid-js';
import { Dynamic } from 'solid-js/web';
import {
  Brain,
  Clock,
  Coffee,
  Compass,
  Disc3,
  Dumbbell,
  Heart,
  LoaderCircle,
  MoonStar,
  Play,
  RadioTower,
  Shuffle,
  Sparkles,
  Sun,
  Zap,
} from 'lucide-solid';
import type { Track } from '../types';
import { fetchProfileRecommendations, fetchTrending } from '../lib/api';
import { FALLBACK_CATALOG } from '../lib/catalog';
import { artistFirst, greetingForNow, dateEyebrow } from '../lib/format';
import { readText, writeText } from '../lib/storage';
import { sanitizeTrack, sanitizeTrackArray } from '../lib/tracks';
import { historyTracks, likedTracks } from '../stores/library';
import { player } from '../stores/player';
import { navigate, openSearch, toast } from '../stores/ui';
import Artwork from '../components/Artwork';
import EqualizerBars from '../components/EqualizerBars';
import TrackCard from '../components/TrackCard';

type RecommendedTrack = Track & { why?: string };

interface MixBlueprint {
  title: string;
  blurb: string;
  tone: string;
  icon: Component<{ size?: number | string; strokeWidth?: number }>;
}

const MIX_BLUEPRINTS: MixBlueprint[] = [
  { title: 'Daily Drift', blurb: 'Warm, easy picks that wander wherever the day goes.', tone: 'sunset', icon: Coffee },
  { title: 'Night Drive', blurb: 'Neon-lit synths and a steady pulse for after dark.', tone: 'midnight', icon: MoonStar },
  { title: 'Golden Hour', blurb: 'Feel-good favourites for the last light of the day.', tone: 'gold', icon: Sun },
  { title: 'Deep Focus', blurb: 'Low-key rhythms that stay out of your way.', tone: 'forest', icon: Brain },
];

const MOODS: Array<{ label: string; q: string; icon: Component<{ size?: number | string; strokeWidth?: number }> }> = [
  { label: 'Chill', q: 'chill', icon: Coffee },
  { label: 'Energy', q: 'energetic pop', icon: Zap },
  { label: 'Focus', q: 'focus', icon: Brain },
  { label: 'Late night', q: 'late night', icon: MoonStar },
  { label: 'Workout', q: 'workout hits', icon: Dumbbell },
  { label: 'Throwbacks', q: '2000s hits', icon: Disc3 },
  { label: 'Indie', q: 'indie', icon: Compass },
  { label: 'Romance', q: 'love songs', icon: Heart },
];

function recsProfileId(): string {
  let id = readText('songbuddy_recs_profile_id', '');
  if (!/^[A-Za-z0-9_.:-]{8,128}$/.test(id)) {
    id = `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
    writeText('songbuddy_recs_profile_id', id);
  }
  return id;
}

function topArtists(liked: Track[], history: Track[]): string[] {
  const scores = new Map<string, number>();
  liked.forEach((track) => {
    const name = artistFirst(track.artist);
    scores.set(name, (scores.get(name) || 0) + 3);
  });
  history.forEach((track) => {
    const name = artistFirst(track.artist);
    scores.set(name, (scores.get(name) || 0) + 1);
  });
  return Array.from(scores.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([name]) => name)
    .filter((name) => name.length <= 100)
    .slice(0, 20);
}

export default function Home() {
  const [trending, setTrending] = createSignal<Track[]>([]);
  const [loading, setLoading] = createSignal(true);
  const [offline, setOffline] = createSignal(false);
  const [recs, setRecs] = createSignal<RecommendedTrack[]>([]);
  const [recsLoading, setRecsLoading] = createSignal(false);

  const greeting = greetingForNow();
  const dateLine = dateEyebrow();

  let disposed = false;
  let recsSeq = 0;
  let recsTimer: number | undefined;

  onMount(async () => {
    try {
      const raw = await fetchTrending();
      const clean = sanitizeTrackArray(raw, { limit: 24 });
      if (!clean.length) throw new Error('empty trending');
      if (disposed) return;
      setTrending(clean);
      setOffline(false);
    } catch {
      if (disposed) return;
      setTrending(FALLBACK_CATALOG.slice(0, 14));
      setOffline(true);
    } finally {
      if (!disposed) setLoading(false);
    }
  });

  const featured = () => trending()[0] || FALLBACK_CATALOG[0];
  const shelf = () => trending().slice(0, 12);
  const recent = () => historyTracks().slice(0, 10);

  const mixes = createMemo(() => {
    const list = trending();
    const pool = list.length ? list : FALLBACK_CATALOG;
    return MIX_BLUEPRINTS.map((mix, i) => ({
      ...mix,
      seed: pool[(i * 3 + 1) % pool.length],
    }));
  });

  createEffect(() => {
    const liked = likedTracks();
    const history = historyTracks();
    if (recsTimer) window.clearTimeout(recsTimer);

    if (!liked.length && !history.length) {
      recsSeq++;
      setRecs([]);
      setRecsLoading(false);
      return;
    }

    const historyIds = Array.from(new Set([...history.map((t) => t.id), ...liked.map((t) => t.id)])).filter(
      (id) => id && id.length <= 64 && !id.startsWith('radio:'),
    );
    const likedIds = historyIds.slice(0, 50);
    const likedArtists = topArtists(liked, history);
    const recentTracks = history
      .filter((t) => !t.id.startsWith('radio:'))
      .slice(0, 20)
      .map((t) => ({ id: t.id, title: t.title.slice(0, 300), artist: t.artist.slice(0, 200) }));
    const profileId = recsProfileId();

    setRecsLoading(true);
    recsTimer = window.setTimeout(async () => {
      const seq = ++recsSeq;
      try {
        const raw = await fetchProfileRecommendations({
          history_ids: likedIds,
          liked_artists: likedArtists,
          recent_tracks: recentTracks,
          facet: 'home',
          profile_id: profileId,
        });
        if (disposed || seq !== recsSeq) return;
        const list = Array.isArray(raw) ? raw : [];
        const exclude = new Set(likedIds);
        const seen = new Set<string>();
        const out: RecommendedTrack[] = [];
        for (const entry of list) {
          const base = sanitizeTrack(entry);
          if (!base || seen.has(base.id) || exclude.has(base.id)) continue;
          seen.add(base.id);
          const whyRaw = (entry as { why?: unknown })?.why;
          const why = typeof whyRaw === 'string' && whyRaw.trim() ? whyRaw.trim().slice(0, 120) : undefined;
          out.push(why ? { ...base, why } : base);
          if (out.length >= 10) break;
        }
        setRecs(out);
      } catch {
        if (seq === recsSeq) setRecs([]);
      } finally {
        if (seq === recsSeq) setRecsLoading(false);
      }
    }, 420);
  });

  onCleanup(() => {
    disposed = true;
    recsSeq++;
    if (recsTimer) window.clearTimeout(recsTimer);
  });

  const playFeatured = () => {
    player.playTrack(featured(), shelf());
  };

  const startMix = (seed: Track, title: string) => {
    if (player.mixLoading()) return;
    toast(`Building ${title} around “${seed.title}”…`);
    void player.startAutoMix(seed);
  };

  return (
    <div class="screen home-screen">
      <section class="hero-card" aria-labelledby="home-hero-title">
        <span class="hero-glow hero-glow-a" aria-hidden="true" />
        <span class="hero-glow hero-glow-b" aria-hidden="true" />
        <div class="hero-copy">
          <p class="hero-eyebrow">
            <span>{dateLine}</span>
            <span class="hero-eyebrow-dot" aria-hidden="true" />
            <span>
              <Show when={loading()} fallback={offline() ? 'Offline catalog' : 'Streaming live'}>
                Tuning in…
              </Show>
            </span>
          </p>
          <h1 class="hero-title" id="home-hero-title">
            {greeting}.
            <span>What sounds good?</span>
          </h1>
          <p class="hero-sub">
            Press play and stay a while. SongBuddy streams everything live and lets AutoMix line up the next song before this one ends.
          </p>
          <div class="hero-actions">
            <button type="button" class="btn btn-primary btn-lg" onClick={playFeatured}>
              <Play size={19} fill="currentColor" />
              Play featured
            </button>
            <button
              type="button"
              class="btn btn-glass btn-lg"
              disabled={player.mixLoading()}
              onClick={() => startMix(featured(), 'an AutoMix')}
            >
              <Show when={player.mixLoading()} fallback={<Sparkles size={19} />}>
                <LoaderCircle size={19} class="spin" />
              </Show>
              Start AutoMix
            </button>
          </div>
        </div>

        <div class="hero-visual" aria-hidden="true">
          <span class="hero-ring hero-ring-a" />
          <span class="hero-ring hero-ring-b" />
          <span class="hero-orbit">
            <span class="hero-orbit-dot" />
          </span>
          <div class="hero-cover-frame">
            <Artwork
              src={featured().thumbnail}
              title={featured().title}
              artist={featured().artist}
              class="hero-cover"
              eager
              alt=""
            />
          </div>
          <div class="hero-now-card">
            <span class="hero-now-art">
              <Artwork src={featured().thumbnail} title={featured().title} artist={featured().artist} alt="" />
            </span>
            <span class="hero-now-text">
              <small>Trending now</small>
              <strong>{featured().title}</strong>
              <em>{featured().artist}</em>
            </span>
            <span class="hero-now-eq">
              <EqualizerBars paused={!player.isPlaying()} />
            </span>
          </div>
          <span class="hero-float-chip">
            <Sparkles size={15} />
            AutoMix ready
          </span>
        </div>
      </section>

      <section class="section mood-section" aria-labelledby="mood-heading">
        <div class="section-head">
          <div>
            <p class="eyebrow">Pick a feeling</p>
            <h2 class="section-title" id="mood-heading">
              Browse by mood
            </h2>
          </div>
          <span class="section-note">Tap a mood to explore it</span>
        </div>
        <div class="mood-row" role="group" aria-label="Browse by mood">
          <For each={MOODS}>
            {(mood) => (
              <button type="button" class="mood-chip" onClick={() => openSearch({ q: mood.q })}>
                <span class="mood-chip-icon" aria-hidden="true">
                  <Dynamic component={mood.icon} size={20} />
                </span>
                {mood.label}
              </button>
            )}
          </For>
        </div>
      </section>

      <Show when={offline() && !loading()}>
        <div class="inline-notice" role="status">
          <RadioTower size={17} />
          <span>The live catalog isn’t answering, so you’re seeing a hand-picked offline selection. Check the server in Settings.</span>
          <button type="button" class="text-btn" onClick={() => navigate('settings')}>
            Settings
          </button>
        </div>
      </Show>

      <section class="section" aria-labelledby="trending-heading">
        <div class="section-head">
          <div>
            <p class="eyebrow">Popular right now</p>
            <h2 class="section-title" id="trending-heading">
              Trending now
            </h2>
          </div>
          <span class="section-note">Tap a cover to play it instantly</span>
        </div>
        <Show
          when={!loading()}
          fallback={
            <div class="shelf-skeleton" aria-label="Loading trending tracks" aria-busy="true">
              <For each={[0, 1, 2, 3, 4, 5]}>
                {(i) => (
                  <div class="card-skeleton" style={`animation-delay:${i * 70}ms`}>
                    <span class="card-skeleton-art" />
                    <span class="card-skeleton-line" />
                    <span class="card-skeleton-line short" />
                  </div>
                )}
              </For>
            </div>
          }
        >
          <div class="card-shelf">
            <For each={shelf()}>
              {(track) => <TrackCard track={track} context={shelf()} />}
            </For>
          </div>
        </Show>
      </section>

      <section class="section" aria-labelledby="mixes-heading">
        <div class="section-head">
          <div>
            <p class="eyebrow">Endless listening</p>
            <h2 class="section-title" id="mixes-heading">
              AutoMix, tuned to the moment
            </h2>
          </div>
          <Show when={player.mixActive()}>
            <span class="live-chip">
              <EqualizerBars paused={!player.isPlaying()} />
              AutoMix is on
            </span>
          </Show>
        </div>
        <div class="mix-grid">
          <For each={mixes()}>
            {(mix) => (
              <article class={`mix-card mix-tone-${mix.tone}`}>
                <span class="mix-shape mix-shape-a" aria-hidden="true" />
                <span class="mix-shape mix-shape-b" aria-hidden="true" />
                <div class="mix-card-top">
                  <span class="mix-badge">
                    <Dynamic component={mix.icon} size={15} />
                    AutoMix
                  </span>
                  <span class="mix-seed-art">
                    <Artwork src={mix.seed.thumbnail} title={mix.seed.title} artist={mix.seed.artist} alt="" />
                  </span>
                </div>
                <div class="mix-card-copy">
                  <h3>{mix.title}</h3>
                  <p>{mix.blurb}</p>
                </div>
                <div class="mix-card-foot">
                  <span class="mix-seed-text">
                    <small>Starts from</small>
                    <strong>{mix.seed.title}</strong>
                  </span>
                  <button
                    type="button"
                    class="mix-play-btn"
                    disabled={player.mixLoading()}
                    aria-label={`Start AutoMix with ${mix.title}`}
                    onClick={() => startMix(mix.seed, mix.title)}
                  >
                    <Sparkles size={16} />
                    Start AutoMix
                  </button>
                </div>
              </article>
            )}
          </For>
        </div>
      </section>

      <Show when={recs().length > 0 || recsLoading()}>
        <section class="section" aria-labelledby="recs-heading">
          <div class="section-head">
            <div>
              <p class="eyebrow">Made for your taste</p>
              <h2 class="section-title" id="recs-heading">
                Picked for you
              </h2>
            </div>
            <button
              type="button"
              class="section-link"
              onClick={() => player.playContext(recs().length ? recs() : shelf(), 0)}
            >
              <Shuffle size={15} />
              Play picks
            </button>
          </div>
          <Show
            when={recs().length > 0}
            fallback={
              <div class="shelf-skeleton compact" aria-label="Loading personalised picks" aria-busy="true">
                <For each={[0, 1, 2, 3]}>
                  {(i) => (
                    <div class="card-skeleton" style={`animation-delay:${i * 70}ms`}>
                      <span class="card-skeleton-art" />
                      <span class="card-skeleton-line" />
                      <span class="card-skeleton-line short" />
                    </div>
                  )}
                </For>
              </div>
            }
          >
            <div class="card-shelf">
              <For each={recs()}>
                {(track) => (
                  <TrackCard
                    track={track}
                    context={recs()}
                    why={track.why || `Because you’ve been listening to ${artistFirst(track.artist)}`}
                  />
                )}
              </For>
            </div>
          </Show>
        </section>
      </Show>

      <Show when={recent().length > 0}>
        <section class="section" aria-labelledby="recent-heading">
          <div class="section-head">
            <div>
              <p class="eyebrow">Pick up where you left off</p>
              <h2 class="section-title" id="recent-heading">
                Recently played
              </h2>
            </div>
            <button type="button" class="section-link" onClick={() => navigate('library')}>
              <Clock size={15} />
              View library
            </button>
          </div>
          <div class="card-shelf">
            <For each={recent()}>
              {(track) => <TrackCard track={track} context={recent()} />}
            </For>
          </div>
        </section>
      </Show>
    </div>
  );
}
