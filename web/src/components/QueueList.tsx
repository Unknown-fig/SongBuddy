import { For, Show } from 'solid-js';
import { ListMusic, LoaderCircle, RadioTower, Sparkles } from 'lucide-solid';
import { player } from '../stores/player';
import { closeQueueDrawer, closeStage, navigate } from '../stores/ui';
import TrackRow from './TrackRow';

export default function QueueList(props: { class?: string }) {
  const upNext = () => {
    const list = player.queue();
    const i = player.index();
    return i >= 0 ? list.slice(i + 1) : list;
  };

  const current = () => player.currentTrack();

  const startMix = () => {
    const track = current();
    if (track && player.mode() === 'track') void player.startAutoMix(track);
  };

  const goFindMusic = () => {
    closeQueueDrawer();
    closeStage();
    navigate('home');
  };

  return (
    <div class={`queue-list ${props.class || ''}`}>
      <Show when={player.mode() === 'radio'}>
        <div class="queue-radio-note">
          <span class="queue-radio-icon">
            <RadioTower size={20} />
          </span>
          <div>
            <p class="queue-radio-title">You’re listening to live radio</p>
            <p class="queue-radio-copy">Live broadcasts don’t have an up-next list. Pick a song from your queue below to jump back into music.</p>
          </div>
        </div>
        <Show when={player.queue().length > 0}>
          <p class="queue-section-label">Your music queue · {player.queue().length}</p>
          <div class="queue-rows">
            <For each={player.queue()}>
              {(track) => (
                <TrackRow
                  track={track}
                  context={player.queue()}
                  showIndex
                  index={player.queue().findIndex((entry) => entry.id === track.id)}
                />
              )}
            </For>
          </div>
        </Show>
      </Show>

      <Show when={player.mode() === 'track'}>
        <Show
          when={player.queue().length > 0}
          fallback={
            <div class="queue-empty">
              <span class="empty-icon">
                <ListMusic size={30} strokeWidth={1.7} />
              </span>
              <h3>Your queue is empty</h3>
              <p>Play a song, open a playlist, or start an AutoMix and SongBuddy will keep the music flowing.</p>
              <button type="button" class="btn btn-primary btn-sm" onClick={goFindMusic}>
                Find something to play
              </button>
            </div>
          }
        >
          <p class="queue-section-label">Now playing</p>
          <Show when={current()}>
            {(track) => (
              <div class="queue-current">
                <TrackRow track={track()} context={player.queue()} class="queue-current-row" />
              </div>
            )}
          </Show>

          <div class="queue-next-head">
            <p class="queue-section-label">
              Up next <span>{upNext().length > 0 ? `${upNext().length} ${upNext().length === 1 ? 'track' : 'tracks'}` : 'empty'}</span>
            </p>
            <Show when={upNext().length > 0}>
              <button type="button" class="text-btn" onClick={() => player.clearUpNext()}>
                Clear up next
              </button>
            </Show>
          </div>

          <Show
            when={upNext().length > 0}
            fallback={
              <div class="queue-tail">
                <span class="queue-tail-icon">
                  <Sparkles size={20} />
                </span>
                <div>
                  <p class="queue-tail-title">Nothing queued up yet</p>
                  <p class="queue-tail-copy">
                    {player.mixExhausted()
                      ? 'AutoMix ran out of fresh picks for this session. Try another song to keep going.'
                      : 'Start AutoMix and SongBuddy will line up similar songs on its own.'}
                  </p>
                  <Show when={!player.mixExhausted()}>
                    <button
                      type="button"
                      class="btn btn-soft btn-sm"
                      disabled={player.mixLoading() || !current()}
                      onClick={startMix}
                    >
                      <Show when={player.mixLoading()} fallback={<Sparkles size={15} />}>
                        <LoaderCircle size={15} class="spin" />
                      </Show>
                      {player.mixLoading() ? 'Building your mix…' : 'Start AutoMix'}
                    </button>
                  </Show>
                </div>
              </div>
            }
          >
            <div class="queue-rows">
              <For each={upNext()}>
                {(track, i) => (
                  <TrackRow
                    track={track}
                    context={player.queue()}
                    showIndex
                    index={player.index() + 1 + i()}
                    onRemove={() => player.removeFromQueue(player.index() + 1 + i())}
                    removeLabel={`Remove ${track.title} from queue`}
                  />
                )}
              </For>
            </div>
          </Show>

          <Show when={upNext().length > 0}>
            <div class="queue-mix-note">
              <Show
                when={player.mixActive() || player.mixLoading()}
                fallback={
                  <button type="button" class="link-btn" disabled={!current()} onClick={startMix}>
                    <Sparkles size={15} />
                    Start AutoMix from this song
                  </button>
                }
              >
                <Show
                  when={player.mixLoading()}
                  fallback={
                    <>
                      <Sparkles size={15} />
                      <span>AutoMix is on — the queue keeps flowing on its own.</span>
                    </>
                  }
                >
                  <LoaderCircle size={15} class="spin" />
                  <span>AutoMix is adding more tracks…</span>
                </Show>
              </Show>
            </div>
          </Show>
        </Show>
      </Show>
    </div>
  );
}
