---
status: resolved
trigger: "it has too many bugs like when i am uploading something from notepad there is no option to remove that"
created: 2026-11-15T21:42:00+05:30
updated: 2026-11-15T21:48:00+05:30
slug: remove-option-notepad-upload
symptoms:
  expected: "Users should have clear and accessible options to remove/delete an uploaded playlist (from the sidebar and playlist view), remove individual songs from the playlist, clear the queue, and clear text in the notepad upload modal."
  actual: "After uploading a notepad list, there is no remove/delete button on the sidebar playlist item, the remove track button on playlist rows is clipped by a 6-column CSS grid, deleting a playlist does not clear active playback/queue, and the upload modal lacks a clear option."
  errors: "No console error; UI controls missing or CSS grid overflow preventing track removal."
  timeline: "Introduced with the notepad / text drag-and-drop auto-playlist feature."
  reproduction: "1. Open Notepad upload modal or drop a .txt song list. 2. Songs are added as a playlist and auto-play. 3. Look at sidebar: no delete button on playlist item. 4. Look at track rows: remove button misplaced due to grid-template-columns. 5. No quick way to remove/stop uploaded tracks."
---

# Current Focus
hypothesis: "Sidebar playlists lack a delete action button; playlist track rows append an unstyled remove button to a 6-column CSS grid (.chart-row) causing rendering flaws; deleteCustomPlaylist does not clear playback/queue; and notepad modal lacks a reset/clear option."
test: "Inspect public/app.js, public/index.html, and public/styles.css for playlist rendering, sidebar items, and modal controls."
expecting: "Confirm missing UI actions and broken CSS grid definitions for track removal."
next_action: "All fixes implemented and verified."

# Resolution
root_cause: |
  1. Sidebar custom playlist items in #sidebar-playlists lacked any delete or remove button.
  2. In playlist track rows, removeBtn (.btn-remove-track) was appended to .chart-row, but .chart-row had a hardcoded 6-column CSS grid (grid-template-columns: 26px 40px 1fr 46px 28px 28px), causing the 7th element to wrap or become misplaced, with zero CSS styling in styles.css.
  3. When deleting a custom playlist, only localStorage was updated: the background scraper continued running, and tracks already queued in state.queue and state.currentTrack continued playing.
  4. The Notepad upload modal (#music-drop-modal) had 'Cancel' and 'Create Playlist & Play Now', but no button to clear/reset the textarea.
  5. The Queue Drawer Now Playing card lacked a direct 'Stop & Remove' button.

fix: |
  1. Added .sidebar-pl-del-btn with trash icon to all custom/uploaded playlist items in the sidebar, with hover state and confirmation dialog to delete.
  2. Added .chart-row.has-remove-btn with a 7-column grid (grid-template-columns: 26px 40px 1fr 46px 28px 28px 28px) and styled .btn-remove-track with trash icon and red hover state.
  3. Enhanced deleteCustomPlaylist to cancel active background scraper sessions and optionally remove all tracks belonging to the deleted playlist from state.queue and pause playback if currently playing.
  4. Added a red 'Clear' button (btn-clear-drop-modal) in the Notepad upload modal to easily reset the song list textarea and inputs.
  5. Added a 'Stop & Remove' button (btn-queue-stop-now-playing) to the Queue Drawer Now Playing card.
  6. Bumped Service Worker cache to v13 to ensure immediate client cache refresh.

verification: |
  - Ran full test suite in SongBuddy: 38/38 passed.
  - Verified markup in public/index.html, logic in public/app.js, and styles in public/styles.css.
files_changed:
  - public/app.js
  - public/index.html
  - public/styles.css
  - public/sw.js
