import { createEffect, createSignal } from 'solid-js';
import Sheet from './Sheet';

interface Props {
  open: boolean;
  title: string;
  eyebrow?: string;
  initialName?: string;
  submitLabel?: string;
  placeholder?: string;
  onClose: () => void;
  onSubmit: (name: string) => void;
}

export default function PlaylistNameDialog(props: Props) {
  const [name, setName] = createSignal('');
  let inputRef: HTMLInputElement | undefined;

  createEffect(() => {
    if (props.open) {
      setName(props.initialName || '');
      window.setTimeout(() => {
        inputRef?.focus();
        inputRef?.select();
      }, 40);
    }
  });

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    const value = name().trim();
    if (!value) return;
    props.onSubmit(value);
  };

  return (
    <Sheet open={props.open} onClose={props.onClose} variant="center" label={props.title} class="dialog-card">
      <form class="dialog" onSubmit={submit}>
        <p class="eyebrow">{props.eyebrow || 'Playlist'}</p>
        <h2 class="dialog-title">{props.title}</h2>
        <label class="field-label" for="playlist-name-input">
          Name
        </label>
        <input
          id="playlist-name-input"
          ref={inputRef}
          class="text-field"
          type="text"
          maxlength={60}
          autocomplete="off"
          placeholder={props.placeholder || 'Late night favourites'}
          value={name()}
          onInput={(event) => setName(event.currentTarget.value)}
        />
        <div class="dialog-actions">
          <button type="button" class="btn btn-ghost" onClick={() => props.onClose()}>
            Cancel
          </button>
          <button type="submit" class="btn btn-primary" disabled={!name().trim()}>
            {props.submitLabel || 'Create playlist'}
          </button>
        </div>
      </form>
    </Sheet>
  );
}
