import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  Database,
  Disc3,
  LoaderCircle,
  MicVocal,
  Minus,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
} from 'lucide-solid';
import { player } from '../stores/player';
import {
  activeLyricIndex,
  activeWordIndex,
  adjustTrackOffset,
  currentHasLyrics,
  effectiveOffsetMs,
  formatLyricsOffset,
  hasSyncedLyrics,
  hasTrackOverride,
  loadLyricsSettings,
  lyricsData,
  lyricsFailed,
  lyricsLines,
  lyricsLoading,
  lyricsPlainLines,
  lyricsProviders,
  lyricsSettings,
  lyricsSettingsLoaded,
  lyricsStats,
  moveLyricsProvider,
  previewLyricsSettings,
  refreshLyrics,
  resetTrackOffset,
  saveLyricsSettingsPatch,
  sortedLyricsProviders,
  toggleLyricsProvider,
} from '../stores/lyrics';
import { playerUiSettings } from '../stores/playerPrefs';
import { toast } from '../stores/ui';
import { saveUserLyrics } from '../lib/api';
import { cleanTitleForLyrics } from '../lib/lyrics';
import Artwork from './Artwork';

type LyricsTab = 'read' | 'reading' | 'sources';

interface WakeLockHandle {
  release: () => Promise<void>;
  addEventListener: (type: string, listener: () => void) => void;
}

const SKELETON_WIDTHS = ['86%', '68%', '92%', '58%', '80%', '72%'];

function hasWordSyncLine(words?: { time: number; text: string }[]): boolean {
  return Boolean(words && words.length >= 2);
}

export default function LyricsView(props: { class?: string }) {
  const [tab, setTab] = createSignal<LyricsTab>('read');
  const [scaleDraft, setScaleDraft] = createSignal(lyricsSettings().font_scale);
  const [addOpen, setAddOpen] = createSignal(false);
  const [addTitle, setAddTitle] = createSignal('');
  const [addArtist, setAddArtist] = createSignal('');
  const [addText, setAddText] = createSignal('');
  const [addBusy, setAddBusy] = createSignal(false);

  let scrollRef: HTMLDivElement | undefined;
  let lineEls = new Map<number, HTMLButtonElement>();
  let wakeLock: WakeLockHandle | null = null;
  let wakeWanted = false;

  const isRadio = () => player.mode() === 'radio';
  const showSkeleton = () => lyricsLoading() && !currentHasLyrics();
  const showEmpty = () => !showSkeleton() && !currentHasLyrics();
  const plainLines = lyricsPlainLines;
  const sideArt = () => playerUiSettings().albumArtBesideLyrics;

  const hasMultipleAgents = createMemo(() => {
    const agents = lyricsData()?.agents;
    if (Array.isArray(agents) && agents.length) return agents.length >= 2;
    const ids = new Set<string>();
    for (const line of lyricsLines()) {
      if (line.agent && line.agent.trim()) ids.add(line.agent.trim());
    }
    return ids.size >= 2;
  });
  const showSpeakerLabels = () => Boolean(lyricsSettings().multi_person) && hasMultipleAgents();
  const showTranslation = () => Boolean(lyricsSettings().show_translation);
  const showTransliteration = () => Boolean(lyricsSettings().show_transliteration);

  createEffect(() => {
    setScaleDraft(lyricsSettings().font_scale);
  });

  // Reset the add-lyrics form whenever the song changes.
  createEffect(() => {
    const track = player.currentTrack();
    if (!track) return;
    setAddOpen(false);
    setAddText('');
    setAddBusy(false);
    setAddTitle(cleanTitleForLyrics(track.title));
    setAddArtist(cleanTitleForLyrics(track.artist));
  });

  // Pull provider metadata the first time the Sources tab is opened.
  createEffect(() => {
    if (tab() === 'sources') void loadLyricsSettings(tab() === 'sources' && !lyricsSettingsLoaded());
  });

  // Keep the active line comfortably in view while reading.
  createEffect(() => {
    const idx = activeLyricIndex();
    if (idx < 0 || tab() !== 'read') return;
    const box = scrollRef;
    const el = lineEls.get(idx);
    if (!box || !el) return;
    const raf = requestAnimationFrame(() => {
      const boxRect = box.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      const delta = elRect.top - boxRect.top - box.clientHeight * 0.42 + elRect.height / 2;
      const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      box.scrollTo({ top: Math.max(0, box.scrollTop + delta), behavior: reduce ? 'auto' : 'smooth' });
    });
    onCleanup(() => cancelAnimationFrame(raf));
  });

  // ---- Screen wake lock (keep screen on) ----------------------------------
  async function acquireWakeLock() {
    if (!wakeWanted || wakeLock) return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    const nav = navigator as Navigator & {
      wakeLock?: { request?: (type: 'screen') => Promise<WakeLockHandle> };
    };
    if (typeof nav.wakeLock?.request !== 'function') return;
    try {
      const sentinel = await nav.wakeLock.request('screen');
      wakeLock = sentinel;
      sentinel.addEventListener('release', () => {
        if (wakeLock === sentinel) wakeLock = null;
        if (wakeWanted) void acquireWakeLock();
      });
    } catch {
      wakeLock = null;
    }
  }

  async function releaseWakeLock() {
    const current = wakeLock;
    wakeLock = null;
    if (!current) return;
    try {
      await current.release();
    } catch {
      // Already released by the browser.
    }
  }

  function syncWakeLock() {
    const wanted = Boolean(lyricsSettings().keep_screen_on);
    wakeWanted = wanted;
    if (wanted) void acquireWakeLock();
    else void releaseWakeLock();
  }

  createEffect(() => {
    lyricsSettings().keep_screen_on;
    syncWakeLock();
  });

  onMount(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && wakeWanted) void acquireWakeLock();
    };
    document.addEventListener('visibilitychange', onVisibility);
    syncWakeLock();
    onCleanup(() => {
      document.removeEventListener('visibilitychange', onVisibility);
      wakeWanted = false;
      void releaseWakeLock();
    });
  });

  // ---- Actions -------------------------------------------------------------
  const seekToLine = (time: number) => {
    if (!hasSyncedLyrics() || isRadio()) return;
    player.seek(Math.max(0, time + effectiveOffsetMs() / 1000));
  };

  const submitAddLyrics = async (event: SubmitEvent) => {
    event.preventDefault();
    if (addBusy()) return;
    const title = addTitle().trim();
    const text = addText().trim();
    if (!title || !text) {
      toast('Add a song title and some lyrics first.', { tone: 'error' });
      return;
    }
    setAddBusy(true);
    const synced = /\[\d{1,3}:\d{2}/.test(text);
    try {
      await saveUserLyrics({
        title,
        artist: addArtist().trim(),
        duration: player.currentTrack()?.duration,
        ...(synced ? { syncedLyrics: text } : { plainLyrics: text }),
      });
      toast('Lyrics saved — refreshing', { tone: 'success' });
      setAddOpen(false);
      setAddText('');
      await refreshLyrics(true);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not save those lyrics.', { tone: 'error' });
    } finally {
      setAddBusy(false);
    }
  };

  const emptyCopy = () => {
    if (isRadio()) {
      return {
        title: 'Live radio has no lyric sheet',
        body: 'You’re listening to a live broadcast. Lyrics come back as soon as you play a song.',
      };
    }
    if (lyricsFailed()) {
      return {
        title: 'Couldn’t load the lyrics',
        body: 'The lyric service didn’t answer. Check your connection and try again.',
      };
    }
    return {
      title: 'No lyrics for this one',
      body: 'The words haven’t been transcribed yet. Add them yourself or try again in a moment.',
    };
  };

  const footerNote = () => {
    if (hasTrackOverride()) return 'Saved for this song. Other songs keep their own timing or the global default.';
    const globalMs = lyricsSettings().global_offset_ms;
    if (globalMs !== 0) {
      return `Using the global default (${formatLyricsOffset(globalMs)}). Nudge the controls to set timing just for this song.`;
    }
    return 'Applies to this song only. Set a default for every song in Settings → Lyrics.';
  };

  const sourcesStatsText = () => {
    const stats = lyricsStats();
    if (!stats) return '';
    const cached = Number(stats.cachedTracks) || 0;
    const word = Number(stats.wordSyncedTracks) || 0;
    const offsets = Number(stats.customOffsets) || 0;
    return [
      `${cached} song${cached === 1 ? '' : 's'} cached`,
      `${word} word-synced`,
      `${offsets} custom timing${offsets === 1 ? '' : 's'}`,
    ].join(' · ');
  };

  return (
    <div
      class={`lyrics-view v2-lyrics-view ${props.class || ''}`}
      style={`--lyrics-scale:${lyricsSettings().font_scale / 100}; --lyrics-font-scale:${lyricsSettings().font_scale / 100}`}
    >
      <div class="v2-lyrics-tabs" role="tablist" aria-label="Lyrics panels">
        <button
          type="button"
          role="tab"
          id="v2-lyrics-tab-read"
          class="v2-lyrics-tab"
          classList={{ active: tab() === 'read' }}
          aria-selected={tab() === 'read'}
          aria-controls="v2-lyrics-panel-read"
          onClick={() => setTab('read')}
        >
          <MicVocal size={15} />
          Lyrics
        </button>
        <button
          type="button"
          role="tab"
          id="v2-lyrics-tab-reading"
          class="v2-lyrics-tab"
          classList={{ active: tab() === 'reading' }}
          aria-selected={tab() === 'reading'}
          aria-controls="v2-lyrics-panel-reading"
          onClick={() => setTab('reading')}
        >
          <BookOpen size={15} />
          Reading
        </button>
        <button
          type="button"
          role="tab"
          id="v2-lyrics-tab-sources"
          class="v2-lyrics-tab"
          classList={{ active: tab() === 'sources' }}
          aria-selected={tab() === 'sources'}
          aria-controls="v2-lyrics-panel-sources"
          onClick={() => setTab('sources')}
        >
          <Database size={15} />
          Sources
        </button>
      </div>

      <Show when={tab() === 'read'}>
        <div
          class="v2-lyrics-panel v2-lyrics-read"
          id="v2-lyrics-panel-read"
          role="tabpanel"
          aria-labelledby="v2-lyrics-tab-read"
        >
          <div class="lyrics-toolbar">
            <Show when={hasSyncedLyrics() && !showSkeleton()}>
              <div class="lyrics-offset" role="group" aria-label="Lyrics timing offset">
                <button
                  type="button"
                  class="lyrics-tool-btn"
                  title="Lyrics appear 0.25s earlier"
                  aria-label="Lyrics appear a quarter second earlier"
                  onClick={() => adjustTrackOffset(-250)}
                >
                  <Minus size={13} />
                  0.25s
                </button>
                <span
                  class="lyrics-offset-value"
                  aria-live="polite"
                  title="Lyrics timing offset for this song"
                >
                  {formatLyricsOffset(effectiveOffsetMs())}
                </span>
                <button
                  type="button"
                  class="lyrics-tool-btn"
                  title="Lyrics appear 0.25s later"
                  aria-label="Lyrics appear a quarter second later"
                  onClick={() => adjustTrackOffset(250)}
                >
                  0.25s
                  <Plus size={13} />
                </button>
                <button
                  type="button"
                  class="lyrics-tool-btn lyrics-tool-icon"
                  title="Reset this song’s timing"
                  aria-label="Reset timing for this song"
                  disabled={effectiveOffsetMs() === 0}
                  onClick={() => resetTrackOffset()}
                >
                  <RotateCcw size={13} />
                </button>
              </div>
            </Show>
            <div class="lyrics-tools">
              <button
                type="button"
                class="lyrics-tool-btn lyrics-tool-icon lyrics-refresh"
                title="Refresh lyrics"
                aria-label="Refresh lyrics"
                disabled={isRadio() || lyricsLoading()}
                onClick={() => void refreshLyrics(true)}
              >
                <Show when={lyricsLoading()} fallback={<RefreshCw size={15} />}>
                  <LoaderCircle size={15} class="spin" />
                </Show>
              </button>
            </div>
          </div>

          <Show when={hasSyncedLyrics() && !showSkeleton()}>
            <p class="v2-lyrics-offset-note">{footerNote()}</p>
          </Show>

          <div class="v2-lyrics-body" classList={{ 'has-side-art': sideArt() }}>
            <Show when={sideArt() && player.currentTrack()}>
              {(track) => (
                <aside class="v2-lyrics-side-art" aria-hidden="true">
                  <Artwork
                    src={track().thumbnail}
                    title={track().title}
                    artist={track().artist}
                    class="v2-lyrics-side-art-img"
                    eager
                    alt=""
                  />
                  <div class="v2-lyrics-side-art-meta">
                    <strong>{track().title}</strong>
                    <span>{track().artist}</span>
                  </div>
                </aside>
              )}
            </Show>

            <div class="lyrics-scroll" ref={scrollRef}>
              <Show when={showSkeleton()}>
                <div class="lyrics-loading" aria-label="Loading lyrics" aria-busy="true">
                  <For each={SKELETON_WIDTHS}>
                    {(width, i) => (
                      <span
                        class="lyric-skeleton"
                        style={`width:${width}; animation-delay:${i() * 90}ms`}
                      />
                    )}
                  </For>
                </div>
              </Show>

              <Show when={!showSkeleton() && hasSyncedLyrics()}>
                <div class="lyrics-lines" role="list">
                  <For each={lyricsLines()}>
                    {(line, i) => {
                      const wordSynced = () => hasWordSyncLine(line.words);
                      const active = () => i() === activeLyricIndex();
                      return (
                        <button
                          type="button"
                          role="listitem"
                          class="lyric-line"
                          classList={{
                            active: active(),
                            past: i() < activeLyricIndex(),
                            'has-word-sync': wordSynced(),
                          }}
                          ref={(el) => {
                            lineEls.set(i(), el);
                          }}
                          onClick={() => seekToLine(line.time)}
                          title="Jump to this line"
                        >
                          <Show when={showSpeakerLabels() && line.agent}>
                            <span class="lyric-agent">{line.agentLabel || line.agent}</span>
                          </Show>
                          <span class="lyric-text">
                            <Show when={wordSynced()} fallback={line.text}>
                              <For each={line.words}>
                                {(word, wi) => (
                                  <span
                                    class="lyric-word"
                                    classList={{
                                      active: active() && wi() === activeWordIndex(),
                                      sung: active() && activeWordIndex() >= 0 && wi() < activeWordIndex(),
                                    }}
                                  >
                                    {word.text}
                                  </span>
                                )}
                              </For>
                            </Show>
                          </span>
                          <Show when={showTranslation() && line.translation}>
                            <span class="lyric-translation" lang={line.translationLang || undefined}>
                              {line.translation}
                            </span>
                          </Show>
                          <Show when={showTransliteration() && line.transliteration}>
                            <span class="lyric-transliteration" lang={line.transliterationLang || undefined}>
                              {line.transliteration}
                            </span>
                          </Show>
                        </button>
                      );
                    }}
                  </For>
                  <div class="lyrics-end-space" aria-hidden="true" />
                </div>
              </Show>

              <Show when={!showSkeleton() && !hasSyncedLyrics() && plainLines().length > 0}>
                <div class="lyrics-lines lyrics-plain">
                  <For each={plainLines()}>
                    {(line) => <p class="lyric-plain-line">{line}</p>}
                  </For>
                  <div class="lyrics-end-space" aria-hidden="true" />
                </div>
              </Show>

              <Show when={showEmpty()}>
                <div class="lyrics-empty">
                  <span class="empty-icon">
                    <Show when={isRadio()} fallback={<Disc3 size={30} strokeWidth={1.7} />}>
                      <MicVocal size={30} strokeWidth={1.7} />
                    </Show>
                  </span>
                  <h3>{emptyCopy().title}</h3>
                  <p>{emptyCopy().body}</p>
                  <Show when={!isRadio()}>
                    <div class="v2-lyrics-empty-actions">
                      <button
                        type="button"
                        class="btn btn-soft btn-sm"
                        disabled={lyricsLoading()}
                        onClick={() => void refreshLyrics(true)}
                      >
                        <Show when={lyricsLoading()} fallback={<RefreshCw size={15} />}>
                          <LoaderCircle size={15} class="spin" />
                        </Show>
                        Try again
                      </button>
                      <button
                        type="button"
                        class="btn btn-ghost btn-sm"
                        aria-expanded={addOpen()}
                        onClick={() => setAddOpen(!addOpen())}
                      >
                        <Pencil size={14} />
                        Add lyrics
                      </button>
                    </div>
                  </Show>

                  <Show when={!isRadio() && addOpen()}>
                    <form class="v2-add-lyrics" onSubmit={submitAddLyrics}>
                      <div class="v2-add-lyrics-row">
                        <label class="field-label" for="v2-add-lyrics-title">
                          Song title
                        </label>
                        <input
                          id="v2-add-lyrics-title"
                          class="text-field"
                          type="text"
                          autocomplete="off"
                          value={addTitle()}
                          onInput={(event) => setAddTitle(event.currentTarget.value)}
                        />
                      </div>
                      <div class="v2-add-lyrics-row">
                        <label class="field-label" for="v2-add-lyrics-artist">
                          Artist
                        </label>
                        <input
                          id="v2-add-lyrics-artist"
                          class="text-field"
                          type="text"
                          autocomplete="off"
                          value={addArtist()}
                          onInput={(event) => setAddArtist(event.currentTarget.value)}
                        />
                      </div>
                      <div class="v2-add-lyrics-row">
                        <label class="field-label" for="v2-add-lyrics-text">
                          Lyrics (LRC with [mm:ss.xx] timestamps, or plain text)
                        </label>
                        <textarea
                          id="v2-add-lyrics-text"
                          class="text-field v2-add-lyrics-text"
                          rows={5}
                          placeholder="[00:12.40] First line of the song"
                          value={addText()}
                          onInput={(event) => setAddText(event.currentTarget.value)}
                        />
                      </div>
                      <div class="v2-add-lyrics-actions">
                        <button type="button" class="btn btn-ghost btn-sm" onClick={() => setAddOpen(false)}>
                          Cancel
                        </button>
                        <button type="submit" class="btn btn-primary btn-sm" disabled={addBusy()}>
                          <Show when={addBusy()} fallback={<Check size={15} />}>
                            <LoaderCircle size={15} class="spin" />
                          </Show>
                          Save lyrics
                        </button>
                      </div>
                    </form>
                  </Show>
                </div>
              </Show>
            </div>
          </div>
        </div>
      </Show>

      <Show when={tab() === 'reading'}>
        <div
          class="v2-lyrics-panel v2-lyrics-settings-panel"
          id="v2-lyrics-panel-reading"
          role="tabpanel"
          aria-labelledby="v2-lyrics-tab-reading"
        >
          <section class="v2-set-card" aria-labelledby="v2-lyrics-size-heading">
            <div class="v2-set-head">
              <div>
                <h4 id="v2-lyrics-size-heading">Text size</h4>
                <p>Scale the lyrics to whatever feels comfortable to read.</p>
              </div>
              <span class="v2-set-value">{scaleDraft()}%</span>
            </div>
            <div class="v2-scale-row">
              <span class="v2-scale-a" aria-hidden="true">
                A
              </span>
              <input
                type="range"
                class="v2-range"
                min="70"
                max="200"
                step="5"
                value={scaleDraft()}
                aria-label="Lyrics text size"
                style={`--range-pct:${((scaleDraft() - 70) / 130) * 100}%`}
                onInput={(event) => {
                  const value = Number(event.currentTarget.value);
                  setScaleDraft(value);
                  previewLyricsSettings({ font_scale: value });
                }}
                onChange={(event) => {
                  const value = Number(event.currentTarget.value);
                  void saveLyricsSettingsPatch({ font_scale: value }, { silent: true });
                }}
              />
              <span class="v2-scale-a v2-scale-a-lg" aria-hidden="true">
                A
              </span>
            </div>
            <button
              type="button"
              class="btn btn-ghost btn-sm v2-set-reset"
              disabled={lyricsSettings().font_scale === 100}
              onClick={() => void saveLyricsSettingsPatch({ font_scale: 100 }, { silent: true })}
            >
              <RotateCcw size={14} />
              Reset to 100%
            </button>
          </section>

          <section class="v2-set-card" aria-label="Lyrics reading options">
            <button
              type="button"
              class="v2-set-row"
              role="switch"
              aria-checked={lyricsSettings().keep_screen_on ? 'true' : 'false'}
              onClick={() =>
                void saveLyricsSettingsPatch({ keep_screen_on: !lyricsSettings().keep_screen_on })
              }
            >
              <span class="v2-set-copy">
                <strong>Keep screen on</strong>
                <small>Stop the display from sleeping while lyrics are open.</small>
              </span>
              <span class="switch" classList={{ on: lyricsSettings().keep_screen_on }} aria-hidden="true">
                <span class="switch-thumb" />
              </span>
            </button>

            <button
              type="button"
              class="v2-set-row"
              role="switch"
              aria-checked={lyricsSettings().line_in_player ? 'true' : 'false'}
              onClick={() =>
                void saveLyricsSettingsPatch({ line_in_player: !lyricsSettings().line_in_player })
              }
            >
              <span class="v2-set-copy">
                <strong>Line in player</strong>
                <small>Show the current lyric line inside the mini player.</small>
              </span>
              <span class="switch" classList={{ on: lyricsSettings().line_in_player }} aria-hidden="true">
                <span class="switch-thumb" />
              </span>
            </button>

            <button
              type="button"
              class="v2-set-row"
              role="switch"
              aria-checked={lyricsSettings().timing_mode !== 'provider_order' ? 'true' : 'false'}
              onClick={() =>
                void saveLyricsSettingsPatch({
                  timing_mode:
                    lyricsSettings().timing_mode === 'provider_order' ? 'best_timing' : 'provider_order',
                })
              }
            >
              <span class="v2-set-copy">
                <strong>Best timing</strong>
                <small>
                  {lyricsSettings().timing_mode !== 'provider_order'
                    ? 'Best timing from any provider; may ask more of them.'
                    : 'Provider order only: the first source with lyrics wins.'}
                </small>
              </span>
              <span
                class="switch"
                classList={{ on: lyricsSettings().timing_mode !== 'provider_order' }}
                aria-hidden="true"
              >
                <span class="switch-thumb" />
              </span>
            </button>
          </section>

          <section class="v2-set-card" aria-label="Lyrics language options">
            <div class="v2-set-head">
              <div>
                <h4>Language</h4>
                <p>Speaker labels, translations and romanization when the lyrics source provides them.</p>
              </div>
            </div>
            <button
              type="button"
              class="v2-set-row"
              id="v2-lyrics-multi-person"
              role="switch"
              aria-checked={lyricsSettings().multi_person ? 'true' : 'false'}
              onClick={() =>
                void saveLyricsSettingsPatch({ multi_person: !lyricsSettings().multi_person })
              }
            >
              <span class="v2-set-copy">
                <strong>Multiple singers</strong>
                <small>Label each line with who sings it when a song has more than one voice.</small>
              </span>
              <span class="switch" classList={{ on: lyricsSettings().multi_person }} aria-hidden="true">
                <span class="switch-thumb" />
              </span>
            </button>
            <button
              type="button"
              class="v2-set-row"
              id="v2-lyrics-show-translation"
              role="switch"
              aria-checked={lyricsSettings().show_translation ? 'true' : 'false'}
              onClick={() =>
                void saveLyricsSettingsPatch({ show_translation: !lyricsSettings().show_translation })
              }
            >
              <span class="v2-set-copy">
                <strong>Show translation</strong>
                <small>Show translated lines when the lyrics source provides them.</small>
              </span>
              <span class="switch" classList={{ on: lyricsSettings().show_translation }} aria-hidden="true">
                <span class="switch-thumb" />
              </span>
            </button>
            <button
              type="button"
              class="v2-set-row"
              id="v2-lyrics-show-transliteration"
              role="switch"
              aria-checked={lyricsSettings().show_transliteration ? 'true' : 'false'}
              onClick={() =>
                void saveLyricsSettingsPatch({ show_transliteration: !lyricsSettings().show_transliteration })
              }
            >
              <span class="v2-set-copy">
                <strong>Show transliteration</strong>
                <small>Show romanized lines when the lyrics source provides them.</small>
              </span>
              <span class="switch" classList={{ on: lyricsSettings().show_transliteration }} aria-hidden="true">
                <span class="switch-thumb" />
              </span>
            </button>
          </section>

          <p class="v2-set-foot">
            Settings sync to the lyrics engine when it’s reachable and are kept on this device either way.
          </p>
        </div>
      </Show>

      <Show when={tab() === 'sources'}>
        <div
          class="v2-lyrics-panel v2-lyrics-settings-panel"
          id="v2-lyrics-panel-sources"
          role="tabpanel"
          aria-labelledby="v2-lyrics-tab-sources"
        >
          <div class="v2-sources-head">
            <div>
              <h4>Lyrics sources</h4>
              <p>The first source in the list with a match wins when timing mode isn’t set to Best timing.</p>
            </div>
            <button
              type="button"
              class="lyrics-tool-btn lyrics-tool-icon"
              title="Refresh sources"
              aria-label="Refresh lyrics sources"
              onClick={() => void loadLyricsSettings(true)}
            >
              <RefreshCw size={14} />
            </button>
          </div>

          <Show
            when={sortedLyricsProviders().length > 0}
            fallback={
              <div class="v2-sources-empty">
                <p>Lyrics sources are not available right now.</p>
                <button type="button" class="btn btn-soft btn-sm" onClick={() => void loadLyricsSettings(true)}>
                  <RefreshCw size={14} />
                  Try again
                </button>
              </div>
            }
          >
            <div class="v2-provider-list">
              <For each={sortedLyricsProviders()}>
                {(provider, index) => (
                  <div class="v2-provider-row" classList={{ 'is-disabled': !provider.enabled }}>
                    <span class="v2-provider-rank" aria-hidden="true">
                      {index() + 1}
                    </span>
                    <div class="v2-provider-copy">
                      <div class="v2-provider-label">
                        <strong>{provider.label || provider.id}</strong>
                        <Show when={provider.kind}>
                          <span class="v2-provider-kind">{String(provider.kind).replace(/-/g, ' ')}</span>
                        </Show>
                      </div>
                      <Show when={provider.description}>
                        <p>{provider.description}</p>
                      </Show>
                    </div>
                    <div class="v2-provider-order">
                      <button
                        type="button"
                        class="v2-provider-move"
                        title="Higher priority"
                        aria-label={`Move ${provider.label} up`}
                        disabled={index() === 0}
                        onClick={() => void moveLyricsProvider(provider.id, 'up')}
                      >
                        <ChevronUp size={14} />
                      </button>
                      <button
                        type="button"
                        class="v2-provider-move"
                        title="Lower priority"
                        aria-label={`Move ${provider.label} down`}
                        disabled={index() === sortedLyricsProviders().length - 1}
                        onClick={() => void moveLyricsProvider(provider.id, 'down')}
                      >
                        <ChevronDown size={14} />
                      </button>
                    </div>
                    <button
                      type="button"
                      class="v2-switch-btn"
                      role="switch"
                      aria-checked={provider.enabled ? 'true' : 'false'}
                      aria-label={`Enable ${provider.label || provider.id}`}
                      title={provider.enabled ? 'Enabled' : 'Disabled'}
                      onClick={() => void toggleLyricsProvider(provider.id)}
                    >
                      <span class="v2-switch-thumb" />
                    </button>
                  </div>
                )}
              </For>
            </div>
            <Show when={sourcesStatsText()}>
              <p class="v2-sources-stats">{sourcesStatsText()}</p>
            </Show>
          </Show>

          <Show when={lyricsProviders().length === 0 && !lyricsSettingsLoaded()}>
            <p class="v2-sources-stats">Loading sources…</p>
          </Show>
        </div>
      </Show>
    </div>
  );
}

