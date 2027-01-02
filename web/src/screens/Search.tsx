import { createEffect, createMemo, createSignal, For, onCleanup, Show, type Component } from 'solid-js';
import { Dynamic } from 'solid-js/web';
import {
  CircleAlert,
  Clock,
  Coffee,
  Compass,
  Dumbbell,
  Ellipsis,
  Flame,
  Heart,
  ListMusic,
  LoaderCircle,
  MicVocal,
  Pause,
  Play,
  RefreshCw,
  Search as SearchIcon,
  Share2,
  Sparkles,
  X,
  Zap,
} from 'lucide-solid';
import type { LinkResolveResult, Track } from '../types';
import { ApiError, resolveMusicLink, searchTracks } from '../lib/api';
import { fallbackSearch } from '../lib/catalog';
import { lyricsStatusOf } from '../lib/lyrics';
import { readJson, writeJson } from '../lib/storage';
import { sanitizeTrack, sanitizeTrackArray } from '../lib/tracks';
import { shareTrackWithFeedback } from '../lib/share';
import { isLiked, toggleLike } from '../stores/library';
import { player } from '../stores/player';
import {
  clearSearchRequest,
  openActions,
  rememberSearchQuery,
  toast,
  ui,
} from '../stores/ui';
import Artwork from '../components/Artwork';
import EqualizerBars from '../components/EqualizerBars';
import TrackRow from '../components/TrackRow';

const RECENT_KEY = 'songbuddy_v2_recent_searches';

const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"']+/i;
const BARE_MUSIC_URL_RE =
  /(?:^|\s)((?:[a-z0-9-]+\.)*(?:youtube\.com|youtu\.be|spotify\.com|music\.apple\.com|soundcloud\.com|deezer\.com|tidal\.com|music\.amazon\.com)\/[^\s<>"']*)/i;

const URL_STOP_WORDS = new Set([
  'browse', 'track', 'tracks', 'album', 'albums', 'playlist', 'playlists',
  'artist', 'artists', 'song', 'songs', 'watch', 'list', 'video', 'videos',
  'status', 'share', 'embed', 'intl-de', 'intl-en', 'intl-fr', 'us', 'gb',
  'uk', 'in', 'ca', 'au', 'de', 'fr', 'jp', 'en', 'www', 'm', 'music', 'open',
]);

/** Pull the first http(s) link out of pasted text (with or without scheme for known music hosts). */
function extractMusicUrl(text: string): string | null {
  const raw = String(text || '').trim();
  if (!raw) return null;
  let candidate: string | null = null;
  const withScheme = raw.match(URL_IN_TEXT_RE);
  if (withScheme) {
    candidate = withScheme[0];
  } else {
    const bare = raw.match(BARE_MUSIC_URL_RE);
    if (bare && bare[1]) candidate = `https://${bare[1]}`;
  }
  if (!candidate) return null;
  candidate = candidate.replace(/[)\].,;!?}>'"]+$/g, '');
  if (!/^https?:\/\//i.test(candidate)) return null;
  if (candidate.length > 2048) return null;
  return candidate;
}

/** "Search as text" seed for an unresolvable link: words around the URL, else its path slug. */
function linkTextFallbackQuery(raw: string): string {
  const text = String(raw || '').trim();
  if (!text) return '';
  const urlMatch = text.match(URL_IN_TEXT_RE) || text.match(BARE_MUSIC_URL_RE);
  const urlStr = urlMatch ? urlMatch[0] || urlMatch[1] || '' : '';
  if (!urlStr) return text.slice(0, 180);
  const outside = text
    .replace(urlStr, ' ')
    .replace(/[^\p{L}\p{N}\s'’-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (outside.length >= 2) return outside.slice(0, 180);
  let pathname = '';
  try {
    const parsed = new URL(/^https?:\/\//i.test(urlStr) ? urlStr : `https://${urlStr}`);
    pathname = parsed.pathname || '';
  } catch {
    pathname = urlStr.replace(/^https?:\/\//i, '').replace(/^[^/]*/, '');
  }
  let slug = pathname;
  try {
    slug = decodeURIComponent(slug);
  } catch {
    // Keep the raw slug.
  }
  const words = slug
    .split(/[/_+=&.\-?#]+/)
    .map((word) => word.trim())
    .filter(
      (word) =>
        word &&
        !URL_STOP_WORDS.has(word.toLowerCase()) &&
        !/^\d+$/.test(word) &&
        !/^pl[a-z0-9_-]{10,}$/i.test(word) &&
        !/^[a-z0-9]{16,}$/i.test(word),
    );
  return words.join(' ').slice(0, 180);
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      reject(err);
      return;
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      const err = new Error('Aborted');
      err.name = 'AbortError';
      reject(err);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

interface GenreTile {
  label: string;
  q: string;
  tone: string;
  icon: Component<{ size?: number | string; strokeWidth?: number }>;
}

const GENRES: GenreTile[] = [
  { label: 'Pop', q: 'pop hits', tone: 'coral', icon: Sparkles },
  { label: 'Hip-Hop', q: 'hip hop', tone: 'gold', icon: MicVocal },
  { label: 'R&B & Soul', q: 'rnb soul', tone: 'berry', icon: Heart },
  { label: 'Indie', q: 'indie', tone: 'forest', icon: Compass },
  { label: 'Electronic', q: 'electronic dance', tone: 'tide', icon: Zap },
  { label: 'Rock', q: 'rock classics', tone: 'ember', icon: Flame },
  { label: 'Workout', q: 'workout hits', tone: 'sunset', icon: Dumbbell },
  { label: 'Chill', q: 'chill acoustic', tone: 'midnight', icon: Coffee },
];

const SUGGESTIONS = ['chill', 'pop hits', 'Arijit Singh', 'jazz'];

function loadRecent(): string[] {
  const raw = readJson<unknown>(RECENT_KEY, []);
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const clean = entry.trim().slice(0, 80);
    if (!clean || extractMusicUrl(clean)) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 8) break;
  }
  return out;
}

type LinkState = 'idle' | 'resolving' | 'ready' | 'error';

interface LinkErrorInfo {
  message: string;
  url: string;
  raw: string;
}

export default function Search() {
  const [query, setQuery] = createSignal('');
  const [results, setResults] = createSignal<Track[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [searched, setSearched] = createSignal(false);
  const [submittedQuery, setSubmittedQuery] = createSignal('');
  const [offlineFallback, setOfflineFallback] = createSignal(false);
  const [errorMessage, setErrorMessage] = createSignal<string | null>(null);
  const [recent, setRecent] = createSignal<string[]>(loadRecent());

  const [linkState, setLinkState] = createSignal<LinkState>('idle');
  const [linkUrl, setLinkUrl] = createSignal('');
  const [linkRaw, setLinkRaw] = createSignal('');
  const [linkResult, setLinkResult] = createSignal<LinkResolveResult | null>(null);
  const [linkError, setLinkError] = createSignal<LinkErrorInfo | null>(null);
  const [related, setRelated] = createSignal<Track[]>([]);
  const [relatedLoading, setRelatedLoading] = createSignal(false);

  let inputRef: HTMLInputElement | undefined;
  let debounceTimer: number | undefined;
  let abortCtrl: AbortController | null = null;
  let seq = 0;
  let lastNonce = 0;
  let disposed = false;

  const linkMode = () => linkState() !== 'idle';
  const resultMode = () => linkMode() || loading() || searched() || errorMessage() !== null;
  const waiting = () => loading() || linkState() === 'resolving';
  const directTrack = () => linkResult()?.track || null;
  const displayTop = () => {
    if (linkMode()) return directTrack() ? undefined : related()[0];
    return results()[0];
  };
  const displayRest = () => {
    if (linkMode()) return directTrack() ? related() : related().slice(1);
    return results().slice(1);
  };
  const displayContext = () => (linkMode() ? related() : results());
  const topActive = () => {
    const t = displayTop();
    return Boolean(t && player.mode() === 'track' && player.currentTrack()?.id === t.id);
  };
  const directActive = () => {
    const t = directTrack();
    return Boolean(t && player.mode() === 'track' && player.currentTrack()?.id === t.id);
  };
  const songsHeading = () => (linkMode() ? (directTrack() ? 'More like this' : 'More songs') : 'Songs');
  const songsCount = () => (linkMode() ? related().length : results().length);
  const restIndex = (i: number) => {
    if (!linkMode()) return i + 1;
    return directTrack() ? i + 1 : i + 2;
  };
  const resolvedRelatedQuery = () => {
    const resolved = linkResult();
    if (!resolved) return '';
    const direct = directTrack();
    const raw = String(
      resolved.query || (direct ? `${direct.title} ${direct.artist}` : `${resolved.title || ''} ${resolved.artist || ''}`),
    ).trim();
    return extractMusicUrl(raw) ? '' : raw;
  };
  const linkPlatformLabel = () => {
    const resolved = linkResult();
    if (!resolved) return 'Shared link';
    return resolved.platformLabel || resolved.platform || 'Shared link';
  };
  const linkKindLabel = () => String(linkResult()?.kind || 'track').replace(/-/g, ' ');

  const directContext = () => {
    const d = directTrack();
    if (!d) return related();
    return [d, ...related().filter((t) => t.id !== d.id)];
  };

  function persistRecent(list: string[]) {
    setRecent(list);
    writeJson(RECENT_KEY, list);
  }

  function addRecent(term: string) {
    const clean = term.trim().slice(0, 80);
    if (!clean || extractMusicUrl(clean)) return;
    const key = clean.toLowerCase();
    const next = [clean, ...recent().filter((item) => item.toLowerCase() !== key)].slice(0, 8);
    persistRecent(next);
  }

  function clearRecent() {
    persistRecent([]);
  }

  function resetLinkState() {
    setLinkState('idle');
    setLinkUrl('');
    setLinkRaw('');
    setLinkResult(null);
    setLinkError(null);
    setRelated([]);
    setRelatedLoading(false);
  }

  function resetResults() {
    seq++;
    abortCtrl?.abort();
    abortCtrl = null;
    setResults([]);
    setSearched(false);
    setSubmittedQuery('');
    setLoading(false);
    setOfflineFallback(false);
    setErrorMessage(null);
    resetLinkState();
  }

  async function runLinkSearch(raw: string, url: string, mySeq: number, controller: AbortController) {
    const isCurrent = () => !disposed && mySeq === seq && !controller.signal.aborted;
    setLoading(false);
    setSearched(false);
    setErrorMessage(null);
    setOfflineFallback(false);
    setResults([]);
    setLinkState('resolving');
    setLinkUrl(url);
    setLinkRaw(raw);
    setLinkResult(null);
    setLinkError(null);
    setRelated([]);
    setRelatedLoading(false);

    try {
      let resolved: LinkResolveResult | null = null;
      try {
        resolved = await resolveMusicLink(url, controller.signal);
      } catch (firstErr) {
        if (!isCurrent() || (firstErr as { name?: string })?.name === 'AbortError') return;
        // 4xx answers are definitive (unsupported host, bad link); network/5xx get one retry.
        if (firstErr instanceof ApiError && firstErr.status >= 400 && firstErr.status < 500) throw firstErr;
        await wait(500, controller.signal);
        if (!isCurrent()) return;
        resolved = await resolveMusicLink(url, controller.signal);
      }
      if (!isCurrent()) return;
      if (!resolved || resolved.ok === false) {
        throw new ApiError('We couldn’t read that link.', 422);
      }

      const cleanTrack = resolved.track ? sanitizeTrack(resolved.track) : null;
      const cleanResolved: LinkResolveResult = { ...resolved, track: cleanTrack };
      setLinkResult(cleanResolved);
      setLinkState('ready');

      const relatedQuery = String(
        cleanResolved.query ||
          (cleanTrack
            ? `${cleanTrack.title} ${cleanTrack.artist}`
            : `${cleanResolved.title || ''} ${cleanResolved.artist || ''}`),
      ).trim();
      if (!relatedQuery || extractMusicUrl(relatedQuery)) return;

      rememberSearchQuery(relatedQuery);
      setRelatedLoading(true);
      try {
        const rawRelated = await searchTracks(relatedQuery, 12, controller.signal);
        if (!isCurrent()) return;
        const clean = sanitizeTrackArray(rawRelated, { limit: 12 }).filter((t) => !cleanTrack || t.id !== cleanTrack.id);
        setRelated(clean);
        addRecent(relatedQuery);
      } catch {
        // Related results are optional; the resolved link card stays usable without them.
      } finally {
        if (isCurrent()) setRelatedLoading(false);
      }
    } catch (err) {
      if (!isCurrent()) return;
      if ((err as { name?: string })?.name === 'AbortError') return;
      const definite = err instanceof ApiError && err.status >= 400 && err.status < 500;
      const message = definite
        ? err.message || 'We couldn’t read that link.'
        : 'We couldn’t reach the link service right now. Check your connection and try again.';
      setLinkError({ message, url, raw });
      setLinkState('error');
      setRelatedLoading(false);
    }
  }

  async function runSearch(raw: string) {
    const q = raw.trim();
    if (debounceTimer) window.clearTimeout(debounceTimer);
    abortCtrl?.abort();
    abortCtrl = null;
    const mySeq = ++seq;

    if (!q) {
      setQuery('');
      resetResults();
      return;
    }

    setQuery(q);
    setSubmittedQuery(q);

    const controller = new AbortController();
    abortCtrl = controller;

    const url = extractMusicUrl(q);
    if (url) {
      await runLinkSearch(q, url, mySeq, controller);
      return;
    }

    resetLinkState();
    setLoading(true);
    setSearched(true);
    setErrorMessage(null);
    setOfflineFallback(false);
    setResults([]);
    rememberSearchQuery(q);

    try {
      const rawList = await searchTracks(q, 30, controller.signal);
      if (disposed || mySeq !== seq) return;
      const clean = sanitizeTrackArray(rawList, { limit: 40 });
      if (clean.length) {
        setResults(clean);
        setOfflineFallback(false);
        addRecent(q);
      } else {
        const local = fallbackSearch(q, 20);
        setResults(local);
        setOfflineFallback(local.length > 0);
        if (local.length) addRecent(q);
      }
    } catch {
      if (disposed || mySeq !== seq || controller.signal.aborted) return;
      const local = fallbackSearch(q, 20);
      setResults(local);
      setOfflineFallback(local.length > 0);
      if (!local.length) {
        setErrorMessage('We couldn’t reach the music catalog. Check your connection or the server address in Settings.');
      } else {
        addRecent(q);
      }
    } finally {
      if (mySeq === seq && !disposed) setLoading(false);
    }
  }

  const handleInput = (value: string) => {
    setQuery(value);
    if (debounceTimer) window.clearTimeout(debounceTimer);
    const q = value.trim();
    if (!q) {
      resetResults();
      return;
    }
    if (errorMessage()) {
      setErrorMessage(null);
      setSearched(false);
    }
    // Invalidate any in-flight request right away so stale results can't land under the new query.
    seq++;
    abortCtrl?.abort();
    abortCtrl = null;
    setLoading(true);
    debounceTimer = window.setTimeout(() => {
      void runSearch(q);
    }, 360);
  };

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    const q = query().trim();
    if (!q) {
      inputRef?.focus();
      return;
    }
    if (debounceTimer) window.clearTimeout(debounceTimer);
    void runSearch(q);
  };

  const chooseTerm = (term: string) => {
    if (debounceTimer) window.clearTimeout(debounceTimer);
    void runSearch(term);
    inputRef?.blur();
  };

  const clearAll = () => {
    if (debounceTimer) window.clearTimeout(debounceTimer);
    setQuery('');
    resetResults();
    inputRef?.focus();
  };

  const editLinkSearch = () => {
    const resolved = linkResult();
    const seed = String(resolved?.query || resolved?.title || '').trim();
    if (!seed) {
      inputRef?.focus();
      inputRef?.select();
      return;
    }
    setQuery(seed);
    inputRef?.focus();
    window.setTimeout(() => {
      inputRef?.focus();
      inputRef?.select();
    }, 30);
  };

  const searchAsText = (raw: string) => {
    const seed = linkTextFallbackQuery(raw);
    if (!seed) {
      setQuery(raw);
      inputRef?.focus();
      window.setTimeout(() => {
        inputRef?.focus();
        inputRef?.select();
      }, 30);
      toast('Edit the search text and press Enter');
      return;
    }
    if (debounceTimer) window.clearTimeout(debounceTimer);
    setQuery(seed);
    inputRef?.blur();
    void runSearch(seed);
  };

  createEffect(() => {
    const req = ui.searchRequest();
    if (!req || req.nonce <= lastNonce) return;
    lastNonce = req.nonce;
    clearSearchRequest();
    if (req.q) {
      if (debounceTimer) window.clearTimeout(debounceTimer);
      void runSearch(req.q);
    }
    if (req.focus) {
      window.setTimeout(() => {
        inputRef?.focus();
        inputRef?.select();
      }, 50);
    }
  });

  onCleanup(() => {
    disposed = true;
    seq++;
    if (debounceTimer) window.clearTimeout(debounceTimer);
    abortCtrl?.abort();
  });

  const playTop = () => {
    const t = displayTop();
    if (t) player.playOrToggle(t, displayContext());
  };

  const playDirect = () => {
    const d = directTrack();
    if (!d) return;
    player.playOrToggle(d, directContext());
  };

  const mixTop = () => {
    const t = displayTop();
    if (!t || player.mixLoading()) return;
    toast(`Building an AutoMix around “${t.title}”…`);
    void player.startAutoMix(t);
  };

  const likeTop = () => {
    const t = displayTop();
    if (!t) return;
    const saved = toggleLike(t);
    toast(saved ? 'Saved to Liked Songs' : 'Removed from Liked Songs');
  };

  const likeDirect = () => {
    const d = directTrack();
    if (!d) return;
    const saved = toggleLike(d);
    toast(saved ? 'Saved to Liked Songs' : 'Removed from Liked Songs');
  };

  const queueDirect = () => {
    const d = directTrack();
    if (!d) return;
    player.addToQueue(d);
    toast('Added to queue');
  };

  const playList = () => {
    if (linkMode()) {
      const list = related();
      if (list.length) player.playContext(list, 0);
      return;
    }
    player.playContext(results(), 0);
  };

  const mixDirect = () => {
    const d = directTrack();
    if (!d || player.mixLoading()) return;
    toast(`Building an AutoMix around “${d.title}”…`);
    void player.startAutoMix(d);
  };

  return (
    <div class="screen search-screen">
      <header class="screen-head search-head">
        <div>
          <p class="eyebrow">Find your next favourite</p>
          <h1 class="screen-title">Search</h1>
        </div>
      </header>

      <form class="search-form" role="search" onSubmit={submit}>
        <span class="search-form-icon" aria-hidden="true">
          <SearchIcon size={21} />
        </span>
        <input
          ref={inputRef}
          class="search-input"
          type="text"
          inputmode="search"
          enterkeyhint="search"
          autocomplete="off"
          spellcheck={false}
          maxlength={2048}
          placeholder="Songs, artists, or paste a music link…"
          aria-label="Search songs and artists or paste a music link"
          value={query()}
          onInput={(event) => handleInput(event.currentTarget.value)}
        />
        <Show when={query()}>
          <button type="button" class="search-clear" onClick={clearAll} aria-label="Clear search">
            <X size={18} />
          </button>
        </Show>
        <kbd class="search-kbd" aria-hidden="true">
          /
        </kbd>
      </form>

      <Show
        when={resultMode()}
        fallback={
          <div class="search-browse">
            <Show when={recent().length > 0}>
              <section class="search-recent" aria-labelledby="recent-searches-heading">
                <div class="subsection-head">
                  <h2 id="recent-searches-heading">Recent searches</h2>
                  <button type="button" class="text-btn" onClick={clearRecent}>
                    Clear
                  </button>
                </div>
                <div class="recent-chips">
                  <For each={recent()}>
                    {(term) => (
                      <button type="button" class="recent-chip" onClick={() => chooseTerm(term)}>
                        <Clock size={15} />
                        <span>{term}</span>
                      </button>
                    )}
                  </For>
                </div>
              </section>
            </Show>

            <section aria-labelledby="browse-genres-heading">
              <div class="subsection-head">
                <h2 id="browse-genres-heading">Browse by genre</h2>
                <span class="section-note">Tap a tile to start listening</span>
              </div>
              <div class="genre-grid">
                <For each={GENRES}>
                  {(genre) => (
                    <button
                      type="button"
                      class={`genre-tile genre-tone-${genre.tone}`}
                      onClick={() => chooseTerm(genre.q)}
                    >
                      <span class="genre-tile-icon" aria-hidden="true">
                        <Dynamic component={genre.icon} size={22} />
                      </span>
                      <span class="genre-tile-label">{genre.label}</span>
                      <span class="genre-tile-disc" aria-hidden="true" />
                    </button>
                  )}
                </For>
              </div>
            </section>
          </div>
        }
      >
        <Show when={waiting()}>
          <Show
            when={linkState() === 'resolving' || (loading() && query().trim() !== '' && Boolean(extractMusicUrl(query())))}
            fallback={
              <div class="search-skeleton" aria-label="Searching" aria-busy="true">
                <div class="top-result-skeleton">
                  <span class="skeleton-block art" />
                  <div class="skeleton-lines">
                    <span class="skeleton-line eyebrow" />
                    <span class="skeleton-line title" />
                    <span class="skeleton-line medium" />
                    <span class="skeleton-line short" />
                  </div>
                </div>
                <div class="list-skeleton">
                  <For each={[0, 1, 2, 3, 4]}>
                    {(i) => (
                      <div class="row-skeleton" style={`animation-delay:${i * 80}ms`}>
                        <span class="skeleton-block thumb" />
                        <span class="skeleton-line medium" />
                        <span class="skeleton-line short end" />
                      </div>
                    )}
                  </For>
                </div>
              </div>
            }
          >
            <div class="search-skeleton v2-link-skeleton" aria-label="Reading link" aria-busy="true">
              <div class="v2-link-loading-note" role="status">
                <LoaderCircle size={15} class="spin" />
                <span>Reading that link…</span>
              </div>
              <div class="top-result-skeleton">
                <span class="skeleton-block art" />
                <div class="skeleton-lines">
                  <span class="skeleton-line eyebrow" />
                  <span class="skeleton-line title" />
                  <span class="skeleton-line medium" />
                  <span class="skeleton-line short" />
                </div>
              </div>
              <div class="list-skeleton">
                <For each={[0, 1, 2]}>
                  {(i) => (
                    <div class="row-skeleton" style={`animation-delay:${i * 80}ms`}>
                      <span class="skeleton-block thumb" />
                      <span class="skeleton-line medium" />
                      <span class="skeleton-line short end" />
                    </div>
                  )}
                </For>
              </div>
            </div>
          </Show>
        </Show>

        <Show when={!waiting()}>
          <div class="search-results">
            <Show when={!linkMode() && offlineFallback()}>
              <div class="inline-notice" role="status">
                <CircleAlert size={17} />
                <span>Showing matches from the built-in offline catalog.</span>
              </div>
            </Show>

            <Show when={!linkMode() && errorMessage()}>
              <div class="empty-state">
                <span class="empty-icon error">
                  <CircleAlert size={30} strokeWidth={1.7} />
                </span>
                <h2>We lost the signal</h2>
                <p>{errorMessage()}</p>
                <div class="empty-actions">
                  <button type="button" class="btn btn-primary" onClick={() => void runSearch(query())}>
                    <LoaderCircle size={17} />
                    Try again
                  </button>
                  <button type="button" class="btn btn-ghost" onClick={clearAll}>
                    Back to browse
                  </button>
                </div>
              </div>
            </Show>

            <Show when={linkState() === 'error' && linkError()}>
              {(info) => (
                <div class="v2-link-card is-error" role="alert">
                  <div class="v2-link-card-top">
                    <span class="v2-link-platform">Shared link</span>
                    <span class="v2-link-kind">Couldn’t read</span>
                  </div>
                  <div class="v2-link-error-body">
                    <span class="empty-icon error" aria-hidden="true">
                      <CircleAlert size={26} strokeWidth={1.8} />
                    </span>
                    <div class="v2-link-error-copy">
                      <strong>We couldn’t open that link</strong>
                      <p>{info().message}</p>
                    </div>
                  </div>
                  <div class="v2-link-card-actions">
                    <button type="button" class="btn btn-primary btn-sm" onClick={() => void runSearch(info().url)}>
                      <RefreshCw size={15} />
                      Try again
                    </button>
                    <button type="button" class="btn btn-ghost btn-sm" onClick={() => searchAsText(info().raw)}>
                      Search as text
                    </button>
                  </div>
                </div>
              )}
            </Show>

            <Show when={linkState() === 'ready' && linkResult()}>
              <article
                class="v2-link-card"
                data-platform={linkResult()?.platform || 'link'}
                data-track-id={directTrack()?.id || undefined}
              >
                <div class="v2-link-card-top">
                  <span class="v2-link-platform">{linkPlatformLabel()}</span>
                  <span class="v2-link-kind">{linkKindLabel()}</span>
                </div>
                <div class="v2-link-card-main">
                  <Show
                    when={directTrack()}
                    fallback={
                      <Artwork
                        src={linkResult()?.thumbnail}
                        title={linkResult()?.title || 'Shared track'}
                        artist={linkResult()?.artist || linkPlatformLabel()}
                        class="v2-link-card-art"
                        eager
                        alt=""
                      />
                    }
                  >
                    {(dt) => (
                      <button
                        type="button"
                        class="v2-link-card-art-btn"
                        onClick={playDirect}
                        aria-label={`${directActive() && player.isPlaying() ? 'Pause' : 'Play'} ${dt().title} by ${dt().artist}`}
                      >
                        <Artwork
                          src={dt().thumbnail || linkResult()?.thumbnail}
                          title={dt().title}
                          artist={dt().artist}
                          class="v2-link-card-art"
                          eager
                          alt=""
                        />
                        <span class="v2-link-card-play" aria-hidden="true">
                          <Show when={directActive() && player.isPlaying()} fallback={<Play size={22} fill="currentColor" />}>
                            <Pause size={22} fill="currentColor" />
                          </Show>
                        </span>
                      </button>
                    )}
                  </Show>
                  <div class="v2-link-card-info">
                    <span class="v2-link-card-title">
                      {linkResult()?.title || directTrack()?.title || 'Shared track'}
                    </span>
                    <Show when={linkResult()?.artist || directTrack()?.artist}>
                      <span class="v2-link-card-sub">{linkResult()?.artist || directTrack()?.artist}</span>
                    </Show>
                    <Show when={lyricsStatusOf(directTrack())}>
                      {(status) => (
                        <span class="v2-sync-badge v2-link-badge" classList={{ 'is-plain': status() === 'plain' }}>
                          <MicVocal size={11} aria-hidden="true" />
                          {status() === 'plain' ? 'Lyrics' : 'Synced lyrics'}
                        </span>
                      )}
                    </Show>
                    <Show when={linkResult()?.message}>
                      <p class="v2-link-card-msg">{linkResult()?.message}</p>
                    </Show>
                  </div>
                </div>
                <Show when={directTrack()}>
                  {(dt) => (
                    <div class="v2-link-card-actions" role="group" aria-label="Shared track actions">
                      <button type="button" class="btn btn-primary btn-sm" onClick={playDirect}>
                        <Show when={directActive() && player.isPlaying()} fallback={<Play size={15} fill="currentColor" />}>
                          <Pause size={15} fill="currentColor" />
                        </Show>
                        {directActive() && player.isPlaying() ? 'Pause' : 'Play'}
                      </button>
                      <button
                        type="button"
                        class="btn btn-soft btn-sm"
                        classList={{ active: isLiked(dt().id) }}
                        aria-pressed={isLiked(dt().id)}
                        onClick={likeDirect}
                      >
                        <Heart size={15} />
                        {isLiked(dt().id) ? 'Saved' : 'Save'}
                      </button>
                      <button type="button" class="btn btn-soft btn-sm" onClick={queueDirect}>
                        <ListMusic size={15} />
                        Queue
                      </button>
                      <button type="button" class="btn btn-soft btn-sm" onClick={() => void shareTrackWithFeedback(dt())}>
                        <Share2 size={15} />
                        Share
                      </button>
                      <button
                        type="button"
                        class="btn btn-soft btn-sm"
                        disabled={player.mixLoading()}
                        onClick={mixDirect}
                      >
                        <Show when={player.mixLoading()} fallback={<Sparkles size={15} />}>
                          <LoaderCircle size={15} class="spin" />
                        </Show>
                        Start AutoMix
                      </button>
                    </div>
                  )}
                </Show>
              </article>

              <Show when={relatedLoading()}>
                <div class="list-skeleton v2-related-skeleton" aria-label="Finding similar songs" aria-busy="true">
                  <For each={[0, 1, 2]}>
                    {(i) => (
                      <div class="row-skeleton" style={`animation-delay:${i * 80}ms`}>
                        <span class="skeleton-block thumb" />
                        <span class="skeleton-line medium" />
                        <span class="skeleton-line short end" />
                      </div>
                    )}
                  </For>
                </div>
              </Show>

              <Show when={!relatedLoading() && !directTrack() && displayTop() === undefined}>
                <div class="v2-link-nomatch">
                  <p class="v2-link-nomatch-title">
                    No match for “{linkResult()?.title || 'this link'}” in SongBuddy yet.
                  </p>
                  <p class="v2-link-nomatch-sub">Try a different spelling or edit the search text.</p>
                  <button type="button" class="btn btn-soft btn-sm" onClick={editLinkSearch}>
                    Edit search
                  </button>
                </div>
              </Show>
            </Show>

            <Show when={!linkMode() && !errorMessage() && searched() && results().length === 0}>
              <div class="empty-state">
                <span class="empty-icon">
                  <SearchIcon size={30} strokeWidth={1.7} />
                </span>
                <h2>No matches for “{submittedQuery()}”</h2>
                <p>Try a shorter phrase, check the spelling, or start from one of these instead.</p>
                <div class="suggestion-chips">
                  <For each={SUGGESTIONS}>
                    {(term) => (
                      <button type="button" class="suggestion-chip" onClick={() => chooseTerm(term)}>
                        {term}
                      </button>
                    )}
                  </For>
                </div>
              </div>
            </Show>

            <Show when={displayTop()}>
              {(topTrack) => (
                <section aria-labelledby="top-result-heading">
                  <div class="subsection-head">
                    <h2 id="top-result-heading">{linkMode() ? 'Best match on SongBuddy' : 'Top result'}</h2>
                  </div>
                  <article class="top-result" classList={{ active: topActive() }}>
                    <button
                      type="button"
                      class="top-result-art-btn"
                      onClick={playTop}
                      aria-label={`${topActive() && player.isPlaying() ? 'Pause' : 'Play'} ${topTrack().title} by ${topTrack().artist}`}
                    >
                      <Artwork
                        src={topTrack().thumbnail}
                        title={topTrack().title}
                        artist={topTrack().artist}
                        class="top-result-art"
                        eager
                        alt=""
                      />
                      <span class="top-result-play" aria-hidden="true">
                        <Show when={topActive() && player.isPlaying()} fallback={<Play size={22} fill="currentColor" />}>
                          <Pause size={22} fill="currentColor" />
                        </Show>
                      </span>
                      <Show when={topActive()}>
                        <span class="card-eq-badge" aria-hidden="true">
                          <EqualizerBars paused={!player.isPlaying()} />
                        </span>
                      </Show>
                    </button>
                    <div class="top-result-body">
                      <div class="top-result-copy">
                        <p class="eyebrow">{linkMode() ? 'Best match' : 'Song'}</p>
                        <button type="button" class="top-result-title" onClick={playTop}>
                          {topTrack().title}
                        </button>
                        <p class="top-result-artist">{topTrack().artist}</p>
                        <Show when={lyricsStatusOf(topTrack())}>
                          {(status) => (
                            <span class="v2-sync-badge v2-top-badge" classList={{ 'is-plain': status() === 'plain' }}>
                              <MicVocal size={11} aria-hidden="true" />
                              {status() === 'plain' ? 'Lyrics' : 'Synced lyrics'}
                            </span>
                          )}
                        </Show>
                      </div>
                      <div class="top-result-actions">
                        <button type="button" class="btn btn-primary btn-sm" onClick={playTop}>
                          <Show when={topActive() && player.isPlaying()} fallback={<Play size={16} fill="currentColor" />}>
                            <Pause size={16} fill="currentColor" />
                          </Show>
                          {topActive() && player.isPlaying() ? 'Pause' : 'Play'}
                        </button>
                        <button
                          type="button"
                          class="btn btn-soft btn-sm"
                          disabled={player.mixLoading()}
                          onClick={mixTop}
                        >
                          <Show when={player.mixLoading()} fallback={<Sparkles size={16} />}>
                            <LoaderCircle size={16} class="spin" />
                          </Show>
                          Start AutoMix
                        </button>
                        <button
                          type="button"
                          class="round-btn like-btn"
                          classList={{ 'is-liked': isLiked(topTrack().id) }}
                          aria-label={isLiked(topTrack().id) ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
                          aria-pressed={isLiked(topTrack().id)}
                          title={isLiked(topTrack().id) ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
                          onClick={likeTop}
                        >
                          <Heart size={19} />
                        </button>
                        <button
                          type="button"
                          class="round-btn"
                          aria-label={`More options for ${topTrack().title}`}
                          title="More options"
                          onClick={() => openActions(topTrack(), displayContext())}
                        >
                          <Ellipsis size={19} />
                        </button>
                      </div>
                    </div>
                  </article>
                </section>
              )}
            </Show>

            <Show when={displayRest().length > 0}>
              <section aria-labelledby="songs-heading">
                <div class="subsection-head">
                  <h2 id="songs-heading">
                    {songsHeading()} <span class="count-pill">{songsCount()}</span>
                  </h2>
                  <button type="button" class="text-btn" onClick={playList}>
                    <Play size={14} fill="currentColor" />
                    Play all
                  </button>
                </div>
                <div class="track-list card-panel">
                  <For each={displayRest()}>
                    {(track, i) => (
                      <TrackRow
                        track={track}
                        context={displayContext()}
                        showIndex
                        index={restIndex(i())}
                        showAlbum
                        showLyricsBadge
                      />
                    )}
                  </For>
                </div>
              </section>
            </Show>
          </div>
        </Show>
      </Show>
    </div>
  );
}
