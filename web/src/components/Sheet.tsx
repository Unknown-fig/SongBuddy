import { createEffect, onCleanup, Show, type JSX } from 'solid-js';
import { Portal } from 'solid-js/web';
import { lockScroll, unlockScroll } from '../lib/scrollLock';

interface SheetProps {
  open: boolean;
  onClose: () => void;
  variant?: 'center' | 'bottom' | 'right';
  label?: string;
  class?: string;
  children: JSX.Element;
}

export default function Sheet(props: SheetProps) {
  createEffect(() => {
    if (!props.open) return;
    lockScroll();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        props.onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    onCleanup(() => {
      window.removeEventListener('keydown', onKey, true);
      unlockScroll();
    });
  });

  return (
    <Show when={props.open}>
      <Portal>
        <div class={`sheet-layer sheet-${props.variant || 'center'}`}>
          <div class="sheet-backdrop" onClick={() => props.onClose()} />
          <div class={`sheet-panel ${props.class || ''}`} role="dialog" aria-modal="true" aria-label={props.label || 'Dialog'}>
            {props.children}
          </div>
        </div>
      </Portal>
    </Show>
  );
}
