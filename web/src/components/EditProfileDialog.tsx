import { createEffect, createSignal, Show } from 'solid-js';
import { ImagePlus, Trash2 } from 'lucide-solid';
import Sheet from './Sheet';
import BrandMark from './BrandMark';
import {
  PROFILE_ERROR_READ,
  PROFILE_ERROR_SAVE,
  processProfilePhotoFile,
  saveLocalProfile,
  type LocalProfile,
} from '../stores/profile';

interface Props {
  open: boolean;
  initialName: string;
  initialPhoto: string;
  onClose: () => void;
  onSaved: (profile: LocalProfile) => void;
}

export default function EditProfileDialog(props: Props) {
  const [name, setName] = createSignal('');
  const [photo, setPhoto] = createSignal('');
  const [error, setError] = createSignal('');
  const [reading, setReading] = createSignal(false);
  let inputRef: HTMLInputElement | undefined;
  let nameRef: HTMLInputElement | undefined;

  createEffect(() => {
    if (props.open) {
      setName(props.initialName || '');
      setPhoto(props.initialPhoto || '');
      setError('');
      setReading(false);
      window.setTimeout(() => nameRef?.focus(), 40);
    }
  });

  const choosePhoto = () => {
    if (reading()) return;
    setError('');
    inputRef?.click();
  };

  const onFileChange = async (event: Event & { currentTarget: HTMLInputElement }) => {
    const input = event.currentTarget;
    const file = input.files && input.files[0] ? input.files[0] : null;
    try {
      input.value = '';
    } catch {
      // ignore
    }
    if (!file) return;
    setReading(true);
    setError('');
    try {
      const dataUrl = await processProfilePhotoFile(file);
      setPhoto(dataUrl);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : PROFILE_ERROR_READ);
    } finally {
      setReading(false);
    }
  };

  const removePhoto = () => {
    if (!photo()) return;
    setPhoto('');
    setError('');
  };

  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    if (reading()) return;
    try {
      const saved = saveLocalProfile({ name: name(), photo: photo() });
      props.onSaved(saved);
    } catch {
      setError(PROFILE_ERROR_SAVE);
    }
  };

  return (
    <Sheet
      open={props.open}
      onClose={() => props.onClose()}
      variant="center"
      label="Edit profile"
      class="dialog-card profile-edit-card"
    >
      <form class="dialog profile-edit-dialog" onSubmit={submit}>
        <p class="eyebrow">Profile</p>
        <h2 class="dialog-title">Edit profile</h2>
        <p class="dialog-copy">Your name and photo stay on this device.</p>

        <div class="profile-edit-photo-row">
          <span class="profile-edit-photo-frame">
            <Show when={photo()} fallback={<BrandMark class="profile-edit-photo-mark" />}>
              <img src={photo()} alt="" class="profile-edit-preview" />
            </Show>
          </span>
          <div class="profile-edit-photo-copy">
            <strong>Name and photo</strong>
            <small>Shown on your profile and around SongBuddy.</small>
            <div class="profile-edit-photo-actions">
              <button type="button" class="btn btn-soft btn-sm" onClick={choosePhoto} disabled={reading()}>
                <ImagePlus size={15} aria-hidden="true" />
                {reading() ? 'Reading…' : 'Choose photo'}
              </button>
              <button type="button" class="btn btn-ghost btn-sm" onClick={removePhoto} disabled={!photo()}>
                <Trash2 size={15} aria-hidden="true" />
                Remove photo
              </button>
            </div>
            <input
              ref={inputRef}
              type="file"
              accept="image/*"
              class="profile-edit-file"
              hidden
              onChange={onFileChange}
            />
          </div>
        </div>

        <label class="field-label" for="profile-edit-name">
          Your name
        </label>
        <input
          ref={nameRef}
          id="profile-edit-name"
          class="text-field"
          type="text"
          maxlength={40}
          autocomplete="name"
          spellcheck={false}
          placeholder="What should we call you?"
          value={name()}
          onInput={(event) => {
            setName(event.currentTarget.value);
            setError('');
          }}
        />
        <Show when={error()}>
          <p class="profile-edit-error" role="alert">
            {error()}
          </p>
        </Show>

        <div class="dialog-actions">
          <button type="button" class="btn btn-ghost" onClick={() => props.onClose()}>
            Cancel
          </button>
          <button type="submit" class="btn btn-primary" disabled={reading()}>
            Save
          </button>
        </div>
      </form>
    </Sheet>
  );
}
