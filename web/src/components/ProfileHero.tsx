import { For, Show } from 'solid-js';
import { Heart, Pencil } from 'lucide-solid';
import { RING_DOTS, ringDotPositions } from '../stores/profile';
import BrandMark from './BrandMark';

interface Props {
  ringFilled: number;
  ringTotal?: number;
  photo: string;
  heading: string;
  onEdit: () => void;
  highlighted?: boolean;
}

export default function ProfileHero(props: Props) {
  const total = () => props.ringTotal ?? RING_DOTS;
  return (
    <section class="prof-hero" aria-label="Profile">
      <div class="prof-ring-wrap">
        <svg
          class="prof-ring"
          viewBox="0 0 120 120"
          role="img"
          aria-label={`Listening ring, ${props.ringFilled} of ${total()} dots filled`}
        >
          <For each={ringDotPositions(props.ringFilled)}>
            {(dot, i) => (
              <circle
                cx={dot.x}
                cy={dot.y}
                r={2.7}
                class={dot.filled ? 'is-filled' : undefined}
                data-ring-dot={i()}
              />
            )}
          </For>
        </svg>
        <span class="prof-avatar-frame">
          <Show when={props.photo} fallback={<BrandMark class="prof-avatar-mark" />}>
            <img src={props.photo} alt="" class="prof-avatar" />
          </Show>
        </span>
      </div>
      <h2 class="prof-name" id="prof-name" classList={{ 'is-highlight': Boolean(props.highlighted) }}>
        {props.heading}
      </h2>
      <p class="prof-greeting">
        <Heart size={16} fill="currentColor" strokeWidth={0} aria-hidden="true" />
        <span>Nice to meet you</span>
      </p>
      <p class="prof-caption">Your ring grows as you listen</p>
      <button type="button" class="prof-edit-btn" id="prof-edit-btn" onClick={() => props.onEdit()}>
        <Pencil size={15} aria-hidden="true" />
        <span>Edit profile</span>
      </button>
    </section>
  );
}
