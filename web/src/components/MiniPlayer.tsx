import { Show } from 'solid-js';
import {
  Heart,
  ListMusic,
  LoaderCircle,
  Maximize2,
  MicVocal,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
} from 'lucide-solid';
import { player } from '../stores/player';
import { activeLineText, lyricsSettings } from '../stores/lyrics';
import { isLiked, toggleLike } from '../stores/library';
import { openQueueDrawer, openStage, toast } from '../stores/ui';
import { formatTime } from '../lib/format';
import Artwork from './Artwork';

export default function MiniPlayer() {
  const track = () => player.currentTrack();
  const isRadio = () => player.mode() === 'radio';

  const progressPct = () => {
    const d = player.duration();
    if (!d || d <= 0) return 0;
    return Math.min(100, Math.max(0, (player.currentTime() / d) * 100));
  };

  const playLabel = () => {
    if (player.isPlaying()) return 'Pause';
    if (isRadio()) return 'Play live station';
    return 'Play';
  };

  const lyricLine = () => {
    if (isRadio() || !lyricsSettings().line_in_player) return '';
    return activeLineText();
  };

  const likeCurrent = () => {
    const t = track();
    if (!t) return;
    const saved = toggleLike(t);
    toast(saved ? 'Saved to Liked Songs' : 'Removed from Liked Songs');
  };

  const stationLine = () => {
    const st = player.station();
    if (!st) return 'Live stream';
    const bits = ['Live stream'];
    if (st.codec) bits.push(st.codec);
    if (st.bitrate) bits.push(`${st.bitrate} kbps`);
    return bits.join(' · ');
  };

  return (
    <Show when={track()}>
      {(t) => (
        <footer
          class="mini-player"
          classList={{ 'is-radio': isRadio(), 'has-lyric-line': Boolean(lyricLine()) }}
          aria-label="Now playing bar"
        >
          <div class="mini-progress" aria-hidden="true">
            <span style={`width:${isRadio() ? 100 : progressPct()}%`} classList={{ live: isRadio() }} />
          </div>

          <div class="mini-desktop">
            <div class="mini-track">
              <button type="button" class="mini-art-btn" onClick={() => openStage()} aria-label="Open now playing">
                <Artwork src={t().thumbnail} title={t().title} artist={t().artist} class="mini-art" eager alt="" />
              </button>
              <div class="mini-meta-wrap">
                <button
                  type="button"
                  class="mini-meta"
                  onClick={() => openStage()}
                  aria-label={`Open now playing: ${t().title} by ${t().artist}`}
                >
                  <span class="mini-title-row">
                    <span class="mini-title">{t().title}</span>
                    <Show when={isRadio()}>
                      <span class="mini-live-pill">
                        <i aria-hidden="true" /> LIVE
                      </span>
                    </Show>
                  </span>
                  <span class="mini-artist">{t().artist}</span>
                </button>
                <Show when={lyricLine()}>
                  <button
                    type="button"
                    class="mini-lyric-btn"
                    onClick={() => openStage('lyrics')}
                    title="Open lyrics"
                    aria-label={`Open lyrics: ${lyricLine()}`}
                  >
                    <MicVocal size={12} aria-hidden="true" />
                    <span>{lyricLine()}</span>
                  </button>
                </Show>
              </div>
              <Show when={!isRadio()}>
                <button
                  type="button"
                  class="mini-ctrl mini-like like-btn"
                  classList={{ 'is-liked': isLiked(t().id), active: isLiked(t().id) }}
                  aria-label={isLiked(t().id) ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
                  aria-pressed={isLiked(t().id)}
                  title={isLiked(t().id) ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
                  onClick={likeCurrent}
                >
                  <Heart size={18} />
                </button>
              </Show>
            </div>

            <div class="mini-center">
              <div class="mini-controls">
                <button
                  type="button"
                  class="mini-ctrl mini-ctrl-side"
                  classList={{ active: player.shuffle() }}
                  disabled={isRadio()}
                  aria-label={`Shuffle ${player.shuffle() ? 'on' : 'off'}`}
                  aria-pressed={player.shuffle()}
                  title="Shuffle"
                  onClick={() => player.toggleShuffle()}
                >
                  <Shuffle size={17} />
                </button>
                <button
                  type="button"
                  class="mini-ctrl"
                  disabled={isRadio()}
                  aria-label="Previous track"
                  title="Previous"
                  onClick={() => player.prev()}
                >
                  <SkipBack size={20} fill="currentColor" />
                </button>
                <button
                  type="button"
                  class="mini-play"
                  aria-label={playLabel()}
                  title={playLabel()}
                  onClick={() => player.togglePlay()}
                >
                  <Show
                    when={player.isLoading()}
                    fallback={
                      <Show when={player.isPlaying()} fallback={<Play size={21} fill="currentColor" />}>
                        <Pause size={21} fill="currentColor" />
                      </Show>
                    }
                  >
                    <LoaderCircle size={21} class="spin" />
                  </Show>
                </button>
                <button
                  type="button"
                  class="mini-ctrl"
                  disabled={isRadio()}
                  aria-label="Next track"
                  title="Next"
                  onClick={() => void player.next()}
                >
                  <SkipForward size={20} fill="currentColor" />
                </button>
                <button
                  type="button"
                  class="mini-ctrl mini-ctrl-side"
                  classList={{ active: player.repeat() !== 'off' }}
                  disabled={isRadio()}
                  aria-label={`Repeat ${player.repeat() === 'off' ? 'off' : player.repeat() === 'all' ? 'queue' : 'this song'}`}
                  title={player.repeat() === 'one' ? 'Repeat this song' : player.repeat() === 'all' ? 'Repeat queue' : 'Repeat off'}
                  onClick={() => player.cycleRepeat()}
                >
                  <Show when={player.repeat() === 'one'} fallback={<Repeat size={17} />}>
                    <Repeat1 size={17} />
                  </Show>
                </button>
              </div>

              <div class="mini-seek">
                <Show
                  when={!isRadio()}
                  fallback={
                    <div class="mini-live-line">
                      <span class="live-pulse" aria-hidden="true" />
                      <span>{stationLine()}</span>
                    </div>
                  }
                >
                  <span class="mini-time">{formatTime(player.currentTime())}</span>
                  <input
                    type="range"
                    class="seek-slider"
                    min="0"
                    max={Math.max(player.duration(), 0.1)}
                    step="0.1"
                    value={Math.min(player.currentTime(), Math.max(player.duration(), 0))}
                    style={`--seek-pct:${progressPct()}%`}
                    aria-label="Seek"
                    disabled={player.duration() <= 0}
                    onInput={(event) => player.seek(Number(event.currentTarget.value))}
                  />
                  <span class="mini-time">{formatTime(player.duration())}</span>
                </Show>
              </div>
            </div>

            <div class="mini-right">
              <button
                type="button"
                class="mini-ctrl"
                aria-label="Open lyrics"
                title="Lyrics"
                onClick={() => openStage('lyrics')}
              >
                <MicVocal size={18} />
              </button>
              <button
                type="button"
                class="mini-ctrl mini-queue-btn"
                aria-label="Open queue"
                title="Queue"
                onClick={() => openQueueDrawer()}
              >
                <ListMusic size={18} />
                <Show when={player.queue().length > 0}>
                  <span class="mini-count" aria-hidden="true">
                    {player.queue().length}
                  </span>
                </Show>
              </button>
              <div class="mini-volume">
                <button
                  type="button"
                  class="mini-ctrl"
                  aria-label={player.muted() ? 'Unmute' : 'Mute'}
                  title={player.muted() ? 'Unmute' : 'Mute'}
                  onClick={() => player.toggleMute()}
                >
                  <Show when={player.muted() || player.volume() === 0} fallback={<Volume2 size={18} />}>
                    <VolumeX size={18} />
                  </Show>
                </button>
                <input
                  type="range"
                  class="volume-slider"
                  min="0"
                  max="1"
                  step="0.01"
                  value={player.muted() ? 0 : player.volume()}
                  style={`--vol-pct:${(player.muted() ? 0 : player.volume()) * 100}%`}
                  aria-label="Volume"
                  onInput={(event) => player.setVolume(Number(event.currentTarget.value))}
                />
              </div>
              <button
                type="button"
                class="mini-ctrl mini-expand"
                aria-label="Open full player"
                title="Full player"
                onClick={() => openStage()}
              >
                <Maximize2 size={18} />
              </button>
            </div>
          </div>

          <div class="mini-mobile">
            <button type="button" class="mini-art-btn" onClick={() => openStage()} aria-label="Open now playing">
              <Artwork src={t().thumbnail} title={t().title} artist={t().artist} class="mini-art" eager alt="" />
            </button>
            <div class="mini-mobile-meta-wrap">
              <button
                type="button"
                class="mini-mobile-meta"
                onClick={() => openStage()}
                aria-label={`Open now playing: ${t().title} by ${t().artist}`}
              >
                <span class="mini-title-row">
                  <span class="mini-title">{t().title}</span>
                  <Show when={isRadio()}>
                    <span class="mini-live-pill">
                      <i aria-hidden="true" /> LIVE
                    </span>
                  </Show>
                </span>
                <span class="mini-artist">{t().artist}</span>
              </button>
              <Show when={lyricLine()}>
                <button
                  type="button"
                  class="mini-mobile-lyric"
                  onClick={() => openStage('lyrics')}
                  title="Open lyrics"
                  aria-label={`Open lyrics: ${lyricLine()}`}
                >
                  <MicVocal size={11} aria-hidden="true" />
                  <span>{lyricLine()}</span>
                </button>
              </Show>
            </div>
            <button type="button" class="mini-mobile-play" aria-label={playLabel()} onClick={() => player.togglePlay()}>
              <Show
                when={player.isLoading()}
                fallback={
                  <Show when={player.isPlaying()} fallback={<Play size={20} fill="currentColor" />}>
                    <Pause size={20} fill="currentColor" />
                  </Show>
                }
              >
                <LoaderCircle size={20} class="spin" />
              </Show>
            </button>
            <button
              type="button"
              class="mini-mobile-next"
              aria-label="Next track"
              disabled={isRadio()}
              onClick={() => void player.next()}
            >
              <SkipForward size={20} fill="currentColor" />
            </button>
          </div>
        </footer>
      )}
    </Show>
  );
}
