import { For, Show } from 'solid-js';
import { ListEnd, MoonStar, Timer, X } from 'lucide-solid';
import { player } from '../stores/player';
import { closeSleepSheet, toast, ui } from '../stores/ui';
import Sheet from './Sheet';

const DURATIONS = [15, 30, 45, 60, 90, 120];

export default function SleepTimerSheet() {
  const choose = (minutes: number) => {
    player.setSleepTimer(minutes);
    toast(`Sleep timer set for ${minutes} minutes`);
    closeSleepSheet();
  };

  const chooseEndOfTrack = () => {
    player.setSleepEndOfTrack();
    toast('Sleep timer set for the end of this song');
    closeSleepSheet();
  };

  const turnOff = () => {
    player.clearSleepTimer();
    closeSleepSheet();
  };

  const statusTitle = () =>
    player.sleepMode() === 'end' ? 'Stops at the end of this track' : 'Timer running';

  const statusDetail = () => {
    if (player.sleepMode() === 'end') return 'Playback pauses when the current song finishes';
    return `${player.sleepRemainingLabel() || 'Almost done'} left`;
  };

  return (
    <Sheet
      open={ui.sleepSheetOpen()}
      onClose={closeSleepSheet}
      variant="bottom"
      label="Sleep timer"
      class="sleep-sheet"
    >
      <div class="sheet-grabber" aria-hidden="true" />
      <header class="sleep-head">
        <div class="sleep-head-icon" aria-hidden="true">
          <MoonStar size={22} />
        </div>
        <div class="sleep-head-text">
          <p class="eyebrow">Sleep timer</p>
          <h2 class="sleep-title">Drift off to the music</h2>
          <p class="sleep-copy">Playback pauses gently when the timer runs out.</p>
        </div>
        <button type="button" class="icon-btn" onClick={closeSleepSheet} aria-label="Close sleep timer">
          <X size={20} />
        </button>
      </header>

      <Show when={player.sleepActive()}>
        <div class="sleep-active" role="status">
          <span class="sleep-active-icon" aria-hidden="true">
            <Show when={player.sleepMode() === 'end'} fallback={<Timer size={20} />}>
              <ListEnd size={20} />
            </Show>
          </span>
          <div class="sleep-active-text">
            <span>{statusTitle()}</span>
            <strong>{statusDetail()}</strong>
          </div>
          <button type="button" class="btn btn-ghost btn-sm" onClick={turnOff}>
            Turn off
          </button>
        </div>
      </Show>

      <div class="sleep-grid" role="group" aria-label="Sleep timer duration">
        <For each={DURATIONS}>
          {(minutes) => (
            <button
              type="button"
              class="sleep-option"
              classList={{ active: player.sleepMode() === 'minutes' }}
              onClick={() => choose(minutes)}
            >
              <strong>{minutes}</strong>
              <span>min</span>
            </button>
          )}
        </For>
      </div>

      <button
        type="button"
        class="sleep-option-end"
        classList={{ active: player.sleepMode() === 'end' }}
        onClick={chooseEndOfTrack}
      >
        <span class="sleep-option-end-icon" aria-hidden="true">
          <ListEnd size={18} />
        </span>
        <span class="sleep-option-end-text">
          <strong>End of track</strong>
          <small>Stop after the song that’s playing now — before the next one starts.</small>
        </span>
        <Show when={player.sleepMode() === 'end'}>
          <span class="sleep-option-end-tag">Set</span>
        </Show>
      </button>
    </Sheet>
  );
}
