import { createEffect, createMemo, createSignal, Show } from 'solid-js';
import { makeCoverDataUri } from '../lib/covers';

interface ArtworkProps {
  src?: string;
  title: string;
  artist?: string;
  class?: string;
  eager?: boolean;
  alt?: string;
}

export default function Artwork(props: ArtworkProps) {
  const [failed, setFailed] = createSignal(false);

  createEffect(() => {
    // Reset the failure flag whenever the artwork source changes.
    props.src;
    setFailed(false);
  });

  const primarySrc = createMemo(() => {
    const raw = (props.src || '').trim();
    if (!raw) return '';
    return raw.includes('hq720.jpg') ? raw.replace('hq720.jpg', 'hqdefault.jpg') : raw;
  });

  const fallback = createMemo(() => makeCoverDataUri(props.title || 'SongBuddy', props.artist || ''));

  return (
    <span class={`artwork ${props.class || ''}`}>
      <Show when={primarySrc() && !failed()} fallback={<img src={fallback()} alt={props.alt ?? `${props.title} cover`} draggable={false} />}>
        <img
          src={primarySrc()}
          alt={props.alt ?? `${props.title} artwork`}
          loading={props.eager ? 'eager' : 'lazy'}
          decoding="async"
          draggable={false}
          onError={() => setFailed(true)}
        />
      </Show>
    </span>
  );
}
