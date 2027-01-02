import { For, Show } from 'solid-js';
import { CircleAlert, CircleCheck, Info, X } from 'lucide-solid';
import { dismissToast, ui } from '../stores/ui';

export default function ToastHost() {
  return (
    <div class="toast-host" aria-live="polite" aria-atomic="false">
      <For each={ui.toasts()}>
        {(item) => (
          <div class={`toast toast-${item.tone}`} role={item.tone === 'error' ? 'alert' : 'status'}>
            <span class="toast-icon" aria-hidden="true">
              <Show when={item.tone === 'error'} fallback={<Show when={item.tone === 'success'} fallback={<Info size={18} />}><CircleCheck size={18} /></Show>}>
                <CircleAlert size={18} />
              </Show>
            </span>
            <span class="toast-message">{item.message}</span>
            <Show when={item.actionLabel && item.onAction}>
              <button
                type="button"
                class="toast-action"
                onClick={() => {
                  item.onAction?.();
                  dismissToast(item.id);
                }}
              >
                {item.actionLabel}
              </button>
            </Show>
            <button type="button" class="toast-close" aria-label="Dismiss notification" onClick={() => dismissToast(item.id)}>
              <X size={15} />
            </button>
          </div>
        )}
      </For>
    </div>
  );
}
