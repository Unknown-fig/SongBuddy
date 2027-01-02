import { Show } from 'solid-js';
import {
  CornerDownRight,
  Heart,
  ListEnd,
  ListPlus,
  Play,
  Share2,
  Sparkles,
  X,
} from 'lucide-solid';
import { player } from '../stores/player';
import { isLiked, toggleLike } from '../stores/library';
import {
  closeActions,
  openAddToPlaylist,
  toast,
  ui,
} from '../stores/ui';
import { isRadioTrack } from '../lib/tracks';
import { shareTrackWithFeedback } from '../lib/share';
import Artwork from './Artwork';
import Sheet from './Sheet';

export default function ActionSheet() {
  const request = () => ui.actionRequest();

  return (
    <Show when={request()}>
      {(req) => {
        const track = () => req().track;
        const stream = () => isRadioTrack(track());

        const playNow = () => {
          const t = track();
          player.playTrack(t, req().context.length ? req().context : [t]);
          closeActions();
        };

        const playNext = () => {
          player.playNext(track());
          toast('Playing next');
          closeActions();
        };

        const addToQueue = () => {
          player.addToQueue(track());
          toast('Added to queue');
          closeActions();
        };

        const startMix = () => {
          toast('Building an AutoMix…');
          closeActions();
          void player.startAutoMix(track());
        };

        const toggleSave = () => {
          const saved = toggleLike(track());
          toast(saved ? 'Saved to Liked Songs' : 'Removed from Liked Songs');
          closeActions();
        };

        const addToPlaylist = () => {
          openAddToPlaylist(track());
        };

        const share = () => {
          closeActions();
          void shareTrackWithFeedback(track());
        };

        return (
          <Sheet open={true} onClose={closeActions} variant="bottom" label="Track actions" class="action-sheet">
            <div class="sheet-grabber" aria-hidden="true" />
            <header class="action-sheet-head">
              <Artwork src={track().thumbnail} title={track().title} artist={track().artist} class="action-sheet-art" alt="" />
              <div class="action-sheet-meta">
                <p class="eyebrow">{stream() ? 'Live radio' : 'Track options'}</p>
                <h2 class="action-sheet-title">{track().title}</h2>
                <p class="action-sheet-artist">{track().artist}</p>
              </div>
              <button type="button" class="icon-btn" onClick={closeActions} aria-label="Close track options">
                <X size={20} />
              </button>
            </header>

            <div class="action-list">
              <button type="button" class="sheet-action sheet-action-primary" onClick={playNow}>
                <span class="sheet-action-icon">
                  <Play size={19} fill="currentColor" />
                </span>
                <span class="sheet-action-text">
                  <strong>Play now</strong>
                  <small>{req().context.length > 1 ? 'Start this song and replace the queue' : 'Start listening right away'}</small>
                </span>
              </button>

              <Show when={!stream()}>
                <button type="button" class="sheet-action" onClick={playNext}>
                  <span class="sheet-action-icon">
                    <CornerDownRight size={19} />
                  </span>
                  <span class="sheet-action-text">
                    <strong>Play next</strong>
                    <small>Jump to the front of the queue</small>
                  </span>
                </button>
                <button type="button" class="sheet-action" onClick={addToQueue}>
                  <span class="sheet-action-icon">
                    <ListEnd size={19} />
                  </span>
                  <span class="sheet-action-text">
                    <strong>Add to queue</strong>
                    <small>Keep it for later in this session</small>
                  </span>
                </button>
                <button type="button" class="sheet-action" onClick={startMix}>
                  <span class="sheet-action-icon">
                    <Sparkles size={19} />
                  </span>
                  <span class="sheet-action-text">
                    <strong>Start AutoMix</strong>
                    <small>Stream similar songs around this one</small>
                  </span>
                </button>
              </Show>

              <div class="action-divider" role="separator" />

              <Show when={!stream()}>
                <button type="button" class="sheet-action" onClick={toggleSave}>
                  <span class="sheet-action-icon">
                    <Heart size={19} fill={isLiked(track().id) ? 'currentColor' : 'none'} />
                  </span>
                  <span class="sheet-action-text">
                    <strong>{isLiked(track().id) ? 'Remove from Liked Songs' : 'Save to Liked Songs'}</strong>
                    <small>{isLiked(track().id) ? 'Take it out of your collection' : 'Keep it in your library'}</small>
                  </span>
                </button>
                <button type="button" class="sheet-action" onClick={addToPlaylist}>
                  <span class="sheet-action-icon">
                    <ListPlus size={19} />
                  </span>
                  <span class="sheet-action-text">
                    <strong>Add to playlist</strong>
                    <small>Drop it into one of your playlists</small>
                  </span>
                </button>
              </Show>

              <button type="button" class="sheet-action" onClick={share}>
                <span class="sheet-action-icon">
                  <Share2 size={19} />
                </span>
                <span class="sheet-action-text">
                  <strong>Share</strong>
                  <small>Send a link to a friend</small>
                </span>
              </button>
            </div>
          </Sheet>
        );
      }}
    </Show>
  );
}
