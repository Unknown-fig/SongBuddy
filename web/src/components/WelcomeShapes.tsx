import { createMemo, createSignal, Index, onCleanup, onMount, Show } from 'solid-js';
import {
  WELCOME_MARK_PATH,
  WELCOME_STATIC_MS,
  welcomeSceneAt,
} from '../lib/welcomeShapes';

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';
const FRAME_INTERVAL_MS = 1000 / 30;

/**
 * Animated 3x3 shape garden. Ticks at ~30 fps while motion is allowed, pauses
 * when the tab is hidden, and holds the static frame for prefers-reduced-motion.
 */
export default function WelcomeShapes() {
  const reduced = window.matchMedia(REDUCED_MOTION_QUERY);
  const [motionOff, setMotionOff] = createSignal(reduced.matches);
  const [timeMs, setTimeMs] = createSignal(WELCOME_STATIC_MS);

  const scene = createMemo(() => welcomeSceneAt(timeMs()));

  onMount(() => {
    let raf = 0;
    let startedAt = 0;
    let lastPaint = 0;

    const tick = (stamp: number) => {
      raf = requestAnimationFrame(tick);
      if (motionOff() || document.hidden) {
        startedAt = 0;
        lastPaint = 0;
        return;
      }
      if (!startedAt) startedAt = stamp;
      if (lastPaint && stamp - lastPaint < FRAME_INTERVAL_MS) return;
      lastPaint = stamp;
      setTimeMs(WELCOME_STATIC_MS + (stamp - startedAt));
    };

    const onMotionChange = () => {
      setMotionOff(reduced.matches);
      if (reduced.matches) setTimeMs(WELCOME_STATIC_MS);
    };

    reduced.addEventListener('change', onMotionChange);
    raf = requestAnimationFrame(tick);

    onCleanup(() => {
      cancelAnimationFrame(raf);
      reduced.removeEventListener('change', onMotionChange);
    });
  });

  return (
    <div class="welcome-grid" aria-hidden="true">
      <Index each={scene()}>
        {(cell, cellIndex) => (
          <div
            class="welcome-cell"
            classList={{ 'is-clipped': cell().clipped }}
            style={cell().tint ? { background: cell().tint as string } : undefined}
          >
            <svg viewBox="-50 -50 100 100" aria-hidden="true">
              <Index each={cell().layers}>
                {(layerState) => (
                  <path
                    d={layerState().d}
                    fill={layerState().fill}
                    transform={layerState().transform}
                  />
                )}
              </Index>
              <Show when={cellIndex === 4}>
                <g class="welcome-mark" transform="translate(-33 -30)">
                  <path d={WELCOME_MARK_PATH} />
                </g>
              </Show>
            </svg>
          </div>
        )}
      </Index>
    </div>
  );
}
