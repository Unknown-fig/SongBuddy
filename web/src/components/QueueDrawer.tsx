import { X } from 'lucide-solid';
import { closeQueueDrawer, ui } from '../stores/ui';
import { player } from '../stores/player';
import Sheet from './Sheet';
import QueueList from './QueueList';

export default function QueueDrawer() {
  return (
    <Sheet
      open={ui.queueOpen()}
      onClose={closeQueueDrawer}
      variant="right"
      label="Play queue"
      class="queue-drawer"
    >
      <header class="queue-drawer-head">
        <div>
          <p class="eyebrow">Queue</p>
          <h2 class="queue-drawer-title">
            {player.mode() === 'radio' ? 'Live radio' : 'Up next'}
          </h2>
        </div>
        <button type="button" class="icon-btn" onClick={closeQueueDrawer} aria-label="Close queue">
          <X size={20} />
        </button>
      </header>
      <div class="queue-drawer-body">
        <QueueList />
      </div>
    </Sheet>
  );
}
