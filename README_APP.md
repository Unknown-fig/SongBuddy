# SongBuddy Mobile App (Android)

SongBuddy ships as an installable Android app: a Capacitor 9.2.1 native shell around the complete `public/` web client. The full site experience is in the app — Editorial Light theme, player, search, lyrics, Automix queue, Wrapped, Social Jukebox, library, playlists — and it talks to the Python `server.py` backend over HTTP.

**Current release: 1.4.1 (versionCode 6).** A fresh install points at the hosted **SongBuddy Cloud** backend (`https://songbuddy-swart.vercel.app`) so it plays, searches, and builds its queue on a physical phone with zero server setup. A saved LAN/local server URL still takes priority, and a built-in catalog of 101 verified YouTube tracks keeps Top Charts, search fallbacks, and Auto Playlist populated whenever the backend is unreachable. Version 1.4 adds **real screen-off playback and system media controls on Android**: playback runs in a `mediaPlayback` foreground service with a platform `MediaSession` and MediaStyle notification, so music keeps advancing with the display locked and can be paused, resumed, skipped, seeked, or stopped from the lock screen, notification shade, headset buttons, and media keys. A **Screen-Off Audio** toggle in the dock popover (default ON) pauses on lock when switched OFF. Startup is also lighter: Google Fonts load at idle after local CSS paints, the YouTube IFrame API is injected on demand, guest avatars are bundled locally, mobile opens on Home before waiting for the network, and Firebase cloud auth initialises lazily. Version 1.3's Home-first Editorial Light UI (paper `#f6f1e6`, ink `#0b0b12`, rose `#e11d48`, acid `#c8f536`), unified search drawer, labelled dock, offline resilience, and stale Service Worker cleanup remain in place.

Version 1.4.1 fixes **Explore → Genres & Moods** on phones so the lower cards scroll clear of the mini-player and dock, and tapping a genre opens the mobile search drawer without forcing the soft keyboard up. It also applies a security hardening pass across Android, web, and backend (see [Security hardening (v1.4.1)](#security-hardening-v141)). **No login is required** to search, play, or use Explore: guest mode stores the library and playlists locally, while Email/Google sign-in is optional cloud sync only.

## What lives where

| Path | Role |
|---|---|
| `public/` | Web client — single source of truth; synced into the app with `cap sync` |
| `public/api-config.js` | Native bridge: backend URL resolution and persistence, startup health check + hosted fallback, status bar styling, Android back button, Server Connection modal, Android 17 local-network permission flow |
| `public/sw.js` | PWA service worker for the web build only (`songbuddy-app-v33`, Version 1.4.1); native shells unregister it and clear its caches |
| `mobile/` | Capacitor project (`com.songbuddy.app`) |
| `mobile/android/` | Generated Android project (AGP 9.4.1, Gradle 9.8.2, compileSdk/targetSdk 37, minSdk 26) |
| `mobile/android/app/src/main/java/com/songbuddy/app/MainActivity.java` | `BridgeActivity` subclass; registers `LocalNetworkPlugin` and `PlaybackPlugin` before `super.onCreate`, and swaps in `songbuddy_bridge_layout.xml` (hosts `PlaybackWebView`) |
| `mobile/android/app/src/main/java/com/songbuddy/app/LocalNetworkPlugin.java` | Capacitor plugin for Android 17 `ACCESS_LOCAL_NETWORK` (`check`, `request`, `openSettings`) |
| `mobile/android/app/src/main/java/com/songbuddy/app/PlaybackService.java` | Foreground service (`mediaPlayback`): `MediaSession`, MediaStyle notification and lock-screen/notification actions, partial wake lock, screen-off and becoming-noisy receivers, async artwork cache/fallback |
| `mobile/android/app/src/main/java/com/songbuddy/app/PlaybackPlugin.java` | Capacitor `Playback` plugin: `start`, `update`, `stop`, `getStatus`, `requestNotificationPermission`; forwards native actions to JS as `action` events and cleans up on WebView destroy |
| `mobile/android/app/src/main/java/com/songbuddy/app/PlaybackWebView.java` | `CapacitorWebView` that keeps the WebView `VISIBLE` while `PlaybackService.isPlayingNow()` so the lock screen never freezes the YouTube IFrame |
| `mobile/android/app/src/main/res/layout/songbuddy_bridge_layout.xml` | Bridge layout using `PlaybackWebView`; media action drawables `ic_media_{play,pause,next,prev,stop}.xml` and status icon `ic_stat_note.xml` |
| `mobile/scripts/generate_brand_assets.py` | Rebuilds the 26 launcher icon and splash PNGs from the web note mark (Pillow) |
| `server.py` | Python streaming backend (yt-dlp streams, `/api/stream`, lyrics, search, radio) |
| `android/` | Earlier native Jetpack Compose prototype — not part of the mobile build, left untouched |

## Requirements

- Node.js 20+ and npm
- JDK 21 (required by AGP 9.4.1 / Capacitor 9; JDK 17 will not work)
- Android SDK with Platform 37 (`platforms/android-37.0` or `android-37`) and Build-Tools 36.0.0
- `ANDROID_HOME` / `ANDROID_SDK_ROOT` pointing at the SDK, or `mobile/android/local.properties` with `sdk.dir=...`
- Python 3.10+ with `requirements.txt` for the backend

## Build the debug APK

```powershell
cd mobile
npm install
npx cap sync android
cd android
$env:JAVA_HOME = "C:\path\to\jdk-21"
.\gradlew.bat assembleDebug
```

Output: `mobile/android/app/build/outputs/apk/debug/app-debug.apk`

Install on a connected device or running emulator:

```powershell
# adb lives under %LOCALAPPDATA%\Android\Sdk\platform-tools if it is not on PATH
adb install -r mobile\android\app\build\outputs\apk\debug\app-debug.apk
```

Or open `mobile/android` in Android Studio and press **Run 'app'**.

## Point the app at your backend

The app bundles the frontend locally, so API calls go to whichever SongBuddy server URL is configured in the app (stored in `localStorage` as `songbuddy_api_url`). No configuration is required on a phone: out of the box it uses the hosted SongBuddy Cloud backend.

| Where the app runs | Backend URL | How to start the backend |
|---|---|---|
| Fresh install (phone or emulator, default) | `https://songbuddy-swart.vercel.app` (SongBuddy Cloud) | Nothing to start; uses the hosted Vercel backend |
| Phone on the same Wi-Fi (own server) | `http://<your-pc-lan-ip>:8000` | `$env:HOST="0.0.0.0"; python server.py`, then allow TCP port 8000 through Windows Firewall |
| Android Emulator (own server) | `http://10.0.2.2:8000` | `python server.py` on the host machine |
| Android Emulator (if `10.0.2.2` does not answer) | `http://127.0.0.1:8000` after `adb reverse tcp:8000 tcp:8000` | `python server.py` on the host machine |
| Other deployment | `https://your-deployment.example` | Deploy `server.py` |

To change the server inside the app: tap the **user avatar → Server Connection**, edit the URL (or use a preset), tap **Test Connection** (hits `/api/health`, 6 second timeout), then **Save & Connect**.

- On Android the quick presets are **SongBuddy Cloud** (`https://songbuddy-swart.vercel.app`) and **Android Emulator** (`http://10.0.2.2:8000`). The web/Electron build also keeps **Local (127.0.0.1)** and **Current Origin**.
- A scheme-less URL such as `192.168.1.20:8000` is normalized to `http://192.168.1.20:8000`; only `http://` and `https://` URLs are accepted.
- **Save & Connect** stores the URL and reloads the WebView on Android so every view refetches from the new backend. On web/Electron it updates the URL and shows a toast without reloading.
- On first launch with no saved URL the app uses SongBuddy Cloud and opens no dialog when it answers. If the hosted backend itself is unreachable at startup (cold start, weak connection), v1.2 stays silent and opens **no** Server Connection/Splash modal — Top Charts and mobile search still work from the built-in catalog and recent-search cache.
- If a **saved** server (LAN/emulator/custom) is unreachable at startup, or Nearby devices permission is denied, the app checks SongBuddy Cloud and — when it answers — switches to it for that session and shows the toast `Your server is unreachable — using SongBuddy Cloud for now.`. A real LAN URL is left in place so the user's own server is tried again next launch. A stale loopback or Android-emulator alias (`localhost`, `127.x.x.x`, `::1`, `10.0.2.2`, `10.0.3.2`) is removed after the fallback because it can never reach a server from a physical phone — the next launch starts directly on SongBuddy Cloud with no toast and no health-check wait. If SongBuddy Cloud does not answer either, a saved URL gets a toast and no modal opens.
- Server Connection modal shows `App build 1.4.1 · Cloud: songbuddy-swart.vercel.app` under the description so the installed shell version and active cloud host are visible at a glance.

### Android 17 Local Network Protection (Nearby devices)

With `targetSdk 37`, Android 17 enforces the runtime permission `android.permission.ACCESS_LOCAL_NETWORK`, shown to users as **Nearby devices** ("Allow SongBuddy to find, connect to, and determine the relative position of nearby devices?"). It is declared in `AndroidManifest.xml` and bridged by `LocalNetworkPlugin`, which reports `{ granted, required }` and opens the app's system settings page. On Android 16 and older the plugin reports `granted: true, required: false` and never prompts.

- **When it prompts**: the app asks for the permission only when the target server is a local-network address — `10.0.0.0/8` (includes the emulator preset `10.0.2.2`), `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`, `0.0.0.0`, IPv6 ULA/link-local, `.local` / `.lan` / `.home.arpa`, or single-label hostnames. Loopback (`127.x.x.x`, `localhost`, `::1`) and public hosts (including the SongBuddy Cloud default) do not prompt at startup. If a public-looking saved hostname fails the connection test, the app retries once with a permission prompt in case the name resolves onto the LAN.
- **Grant**: at startup the app reloads the WebView once after a successful prompt (guarded by `sessionStorage.sb_lnp_reloaded`) so the initial data fetches run with permission. **Save & Connect** also reloads; **Test Connection** continues in place.
- **Deny**: if SongBuddy Cloud answers, the app falls back to it for the session instead of blocking; otherwise the Server Connection modal shows "Local network access is blocked…" with an **Open App Settings** button that lands on Android's App info screen. Re-enable under **Permissions → Nearby devices → Allow**, then tap **Test Connection** again.

### Web shell updates and stale Service Worker cleanup (v1.2)

The Android app bundles `public/` inside the APK, but older builds also registered the PWA service worker on `http://localhost`. That worker's cache-first/background-refresh strategy could keep serving the **previous** APK's `index.html`, `app.js`, and `api-config.js` after an in-place upgrade, so the new native shell's code never ran. v1.2 fixes this on both sides:

- **Native shells skip the worker**: `initPWA` in `public/app.js` checks `songBuddyApi.isCapacitor || songBuddyApi.isElectron`, never registers `/sw.js`, and runs `sweepNativeServiceWorkerState()` at 0 / 1500 / 4000 ms and on `pagehide`: unregister every service worker registration and delete every cache. Repeating the sweep catches a leftover controlling worker that writes an icon back into its cache right after the first pass; on the next cold start the page has no controller at all.
- **The new worker heals old installs**: `public/sw.js` is cache `songbuddy-app-v33` (Version 1.4.1). `install` precaches the current `?v=82` shell and calls `skipWaiting()`. `activate` purges every older cache, calls `clients.claim()`, and — only when an older cache existed — navigates same-origin window clients once so the page reloads straight into the new shell. The navigation is scheduled on a timer **after** `waitUntil` settles: awaiting `client.navigate()` inside `activate` deadlocks in Android WebView, leaving the worker stuck in `activating` and the old page on screen.
- **Serving strategy**: navigations are network-first (offline falls back to the cached shell); cross-origin requests (the hosted SongBuddy Cloud API) and `/api/search` are never cached by the worker; other same-origin `/api/*` calls are network-first with cache fallback; remaining static assets are stale-while-revalidate.
- **Upgrade path verified**: v1.1 (`?v=78` page controlled by worker v28, saved `http://10.0.2.2:8000`) → `adb install -r` v1.2 → first launch automatically installs/activates the new worker, deletes `songbuddy-app-v28`, reloads to `?v=79` / build 1.2.0, unregisters the worker, clears all caches, and drops the stale alias after falling back to SongBuddy Cloud. The next cold start has `controller === null`, zero registrations, zero caches, no toast, no modal.

### Networking details

- `server.androidScheme` is set to `http` in `mobile/capacitor.config.json`, so the WebView origin is `http://localhost` rather than `https://localhost`. This avoids WebView mixed-content blocking of plain `http://` LAN fetches.
- `server.cleartext: true` plus `res/xml/network_security_config.xml` permits plain HTTP backends on user-entered LAN/emulator addresses. `android.allowMixedContent: false`; WebView file/file-URL access is disabled, and public endpoints (SongBuddy Cloud, YouTube, Firebase, artwork) use HTTPS.
- `server.py` sends an explicit **CORS allow-list** (`CORS_ORIGIN`, plus Capacitor origins) with `Vary: Origin`; wildcards are ignored. `/api/stream` supports range requests, so the audio element streams directly.
- `apiConfig.ready` resolves after the native startup check (and any hosted fallback) finishes; `initApp` waits for it (capped at 7 s) before the first trending request. Startup health checks use a 4.5 s timeout.

### Offline resilience, search, and queue behavior

- **Built-in catalog**: `FALLBACK_CATALOG` in `public/app.js` carries 101 verified YouTube tracks (title, artist, duration, `i.ytimg.com` thumbnail). Every ID was checked against YouTube's oEmbed endpoint.
- **Top Charts**: if `/api/trending` fails, times out (8 s), or returns an empty list, Top Charts fills from the first 24 catalog tracks and no error is shown. A cached copy is shown first when available.
- **Mobile search** (magnifier button in the header):
  - Empty query or **Trending** tag: shows `Popular right now` — live trending merged with the catalog to 24 tracks (deduplicated by YouTube ID and cleaned title) — and refreshes trending in the background for 6 s. Offline it becomes `Popular picks (offline catalog)`.
  - Typed query / preset tags: the input keeps focus and rows stay on screen — built-in catalog matches paint synchronously under `Matches for "…" — searching online...`, otherwise the previous rows dim (`.is-searching`) while `/api/search?q=...&limit=20` runs. Debounce is 260 ms; the `search` event and a non-IME `Enter` (keyCode 13) run immediately (keyCode 229 / composing keydowns are ignored so Android IMEs never double-submit). The clear **×** appears only when text exists and resets to `Popular right now` in one tap, returning focus to the input.
  - Timeouts and retries: first attempt 12 s (hosted search cold-starts), then a 500 ms pause and one 8 s retry for timeouts/5xx/dropped connections; 4xx responses are not retried. If a saved dead server fails both attempts, `switchToHostedBackendIfNeeded()` points this session at SongBuddy Cloud and retries once with a 10 s timeout. After 6 s of waiting the status line changes to `Still searching for "…" — slow connection...`.
  - Recent searches: successful results are cached in `localStorage.songbuddy_search_cache_v1` (7-day TTL, newest 24 queries) and shown immediately (dimmed) while the fresh query runs, and as a fallback when offline.
  - Backend error: shows the `Couldn't reach the search service` card with the current server URL, **Retry search**, and **Server settings** buttons. Below it, the list shows `Built-in matches for "…"` (if the catalog matched), else `Saved results for "…"`, else `Popular picks while offline (not search results)` with 16 catalog tracks — never the old 4 hero slides and never an empty spinner. A real 200 with zero tracks keeps `No matches for "…"` (or built-in matches if the catalog has any).
  - Keyboard and short screens: focusing the input adds `search-input-focused` to `<body>`, hiding the dock and mini-player; `setupVisualViewportFit()` mirrors the visual viewport into `--sb-vv-height`/`--sb-vv-top` (manifest `adjustResize`) so the drawer stays above the soft keyboard; the native WebKit search cancel button is hidden; preset tags hide at `max-height: 540px`. Closing the drawer (Cancel, backdrop, back button, or after playing a row) restores focus and removes the typing class.
  - Every row has a **+ / ✓** queue button beside the play button. `+` adds the track to the queue (the icon turns to a red check and repeats of the same ID only show an "already in the queue" toast); tapping the row or play icon plays the track and closes the drawer.
  - The Explore / desktop search view shares the same instant built-in preview, 12 s + 8 s retry ladder, runtime hosted switch, recent-search cache, and error card with built-in/saved fallbacks.
- **Auto Playlist**: `/api/radio` (7.5 s timeout) falls back to `/api/search` (6 s) and then tops up from the built-in catalog so it stays populated offline. When the backend failed and catalog picks were used, the Auto Playlist description reads `Offline picks from the built-in catalog (server unavailable)`. Empty-list auto-refill is throttled to one attempt every 9 s.
- **Playback failure handling**: a track that fails on both transports (for example the hosted `/api/stream` returning 502) is skipped after 1.2 s with a toast. Three consecutive failures stop playback with `Could not play 3 tracks in a row. Check your connection or Server Connection settings.` instead of burning through the queue. Autoplay-policy blocks (`NotAllowedError`) show `Tap play to start audio playback.` and never count as track failures.
- **Android back button** order (v1.3): lyrics → mobile search drawer → Server Connection modal → queue drawer → account popover → sign-in overlay → TV/Cinema mode → return to the Home tab from Now Playing or any non-Home view → double-tap to exit (`Press back again to exit`). Every press that closes something or steps back resets the exit timer.

## Screen-off playback and notification controls (v1.4)

Android WebView exposes no `MediaSession`, and silent-audio/YouTube keep-alive tricks still freeze once a phone truly sleeps. v1.4 therefore moves the media session into native Android while `public/app.js` remains the single transport and queue controller:

- **Foreground service**: `PlaybackService` declares `foregroundServiceType="mediaPlayback"` and uses the permissions `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_MEDIA_PLAYBACK`, `POST_NOTIFICATIONS`, and `WAKE_LOCK` alongside `INTERNET` and `ACCESS_LOCAL_NETWORK`. It enters the foreground on every start/action, returns `START_NOT_STICKY`, and cancels its notification before stopping. Notification runtime permission (`POST_NOTIFICATIONS`) is requested on Android 13+ only when playback begins, and playback still works if the prompt is declined.
- **Platform media session**: a `MediaSession` tagged `SongBuddy` publishes title, artist, album, duration, and artwork (fetched asynchronously, cached, and falling back to the note icon) plus a `PlaybackState` supporting play, pause, stop, skip next/previous, and seek. Headset, Bluetooth, and system media keys route through the same action funnel.
- **Notification and lock screen**: channel `songbuddy_playback` ("Playback", low importance, no sound/vibration/badge, public lock-screen visibility), notification ID `4201`. The collapsed/expanded MediaStyle card shows Previous, Play/Pause, Next, and Stop, with artwork/title/artist updates on every track change. Tapping the card opens `MainActivity`. Non-stop action `PendingIntent`s use `getForegroundService` (satisfying Android 12+ foreground-start rules); Stop and the notification `deleteIntent` use a plain service intent and stop immediately.
- **Wake lock and the vivo screen-off fix**: while playing, the service holds a partial wake lock (`SongBuddy:playback`) and releases it on pause/stop. The receiver sends `screen_off` on `ACTION_SCREEN_OFF` and `screen_on` on `ACTION_SCREEN_ON`. The final root cause on the vivo phone was that locking set `document.visibilityState = 'hidden'`, and the WebView froze the YouTube IFrame in `BUFFERING`. `PlaybackWebView` overrides `onWindowVisibilityChanged` to force `View.VISIBLE` only while `PlaybackService.isPlayingNow()` is true, and `MainActivity` substitutes `songbuddy_bridge_layout.xml` for the stock bridge layout.
- **Noisy/headset events**: the same receiver handles `AUDIO_BECOMING_NOISY` and headset unplug (`ACTION_HEADSET_PLUG` state 0), throttled to 1.2 s; it marks playback paused and sends `noisy`, which pauses in JS with reason `noisy`.
- **JS bridge**: `Playback` plugin methods are `start`, `update`, `stop`, `getStatus`, and `requestNotificationPermission`. Native actions arrive in `public/app.js` via `handleNativePlaybackAction({ action, positionMs })` with actions `play`, `pause`, `next`, `prev`, `stop`, `seek`, `screen_off`, `screen_on`, and `noisy`. JS keeps native state in sync with `syncNativePlayback()` — identity-guarded against stale tracks (`ytPlayerMatchesTrack`, `audioMatchesTrack`), forced on play/pause/seek/track change, refreshed on visibility changes, and polled while playing.
- **Screen-Off Audio toggle**: the dock popover includes **Screen-Off Audio: ON/OFF** (`#dock-action-screenoff`, status label `#label-screenoff-status`), persisted in `localStorage.songbuddy_screenoff` and ON by default. When OFF, locking the phone pauses playback with `lastPauseReason = 'screen_off_off'` instead of continuing.
- **Cleanup**: removing SongBuddy from recents destroys the WebView/activity, stops the service, removes the notification, and releases the wake lock; relaunching restores the last track, paused, with the Screen-Off preference intact.
- **Player race hardening**: `playTrackSeq` / request tokens for `playTrack`, `resumePlayback`, and transport switching, combined with YouTube/Audio element identity guards, auto-skip deduplication, and bail-outs on YouTube error/end, keep rapid notification taps, lock-screen actions, and automatic skips from acting on the wrong track.

## Startup and runtime optimisations (v1.4)

- **Deferred fonts**: the render-blocking Google Fonts stylesheet was removed from `index.html`; `scheduleDeferredWebFonts()` adds preconnect hints and injects the stylesheet at idle (`requestIdleCallback` with a timeout, falling back to `setTimeout`) after local CSS has painted.
- **On-demand YouTube IFrame API**: the eager `<script src="https://www.youtube.com/iframe_api">` tag and bootstrap hook were removed from `index.html`. `ensureYouTubeDriver(timeoutMs, { warmup })` loads the API only when playback needs it, shares one loading promise across callers, resets cleanly on failure, and `scheduleYouTubeWarmup()` preloads it at idle after launch without competing with first paint.
- **Local guest avatar**: the Unsplash avatar URLs were replaced with the bundled `/assets/avatar-guest.svg` (plus `onerror` fallback) in `index.html`, `app.js`, and `firebase-cloud.js`.
- **Home first on phones**: `initApp` applies the mobile Home tab and view switch before awaiting `songBuddyApi.ready` (bounded at 7 s) and `loadTrendingTracks()`, so the phone never flashes the desktop grid or waits on the network to show Home.
- **Lazy Firebase**: `firebase-cloud.js` no longer calls `SongBuddyCloud.init()` at module load; the SDK initialises on demand (magic-link completion only loads it when `mode=signIn` and `oobCode` are present) and dispatches `songbuddy:cloud-ready`, which `app.js` listens for to attach cloud-auth sync.
- **Cache versioning**: `APP_BUILD` and `public/sw.js` are `1.4.1` / `songbuddy-app-v33`; `styles.css`, `api-config.js`, and `app.js` queries are `?v=82`.

## Security hardening (v1.4.1)

- **Android**: backups and device-to-device transfer are disabled (`allowBackup=false` plus `backup_rules.xml` / `data_extraction_rules.xml` exclusions); the FileProvider exposes only the app-private `Pictures/` capture directory; WebView `file://` and file-URL access are off, geolocation/save-form-data are off, remote WebView debugging is enabled only in debuggable builds, and `allowMixedContent` is false. `allowContentAccess` remains on because the system file chooser returns `content://` URIs. Cleartext remains permitted only to keep user-entered LAN/emulator HTTP servers working. Native notification artwork accepts HTTPS URLs only and validates redirects (max 3 hops); notification/artwork text and URLs are length-capped.
- **Web**: strict meta/header CSP without inline scripts or inline event handlers (inline `onerror` handlers were replaced with `data-fallback-src` plus delegated listeners); `style-src` still allows inline styles; `frame-ancestors 'none'`, HSTS, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, `COOP: same-origin-allow-popups`, and `X-XSS-Protection: 0` are set. `<img src>` profile/QR avatar values are escaped; API/YouTube/Firebase/Google auth origins are allow-listed for LAN/custom backends.
- **Backend**: 1 MiB JSON/form body cap on POST/DELETE/OpenSubsonic POST; proxy headers (`X-Forwarded-For` etc.) are trusted only on Vercel or with `TRUST_PROXY=true` and validated as IPs; production and Vercel require Bearer auth on user/social/profile-recommendation routes with no guest fallback (`ENVIRONMENT=test` + `REQUIRE_AUTH=false` still allows test fixtures); registration validates `name`/`email`; QR URLs/codes are validated; 500 responses are sanitized; CORS uses an allow-list. Anonymous catalog/search/playback/telemetry and the guest party/share surface stay public.
- **Accounts**: search, playback, Explore, library, and playlists work as a guest with local storage. Sign-in (Email/Google via Firebase, optional) only adds cloud sync; there is no sign-in gate on launch or playback.

## Update the app

```powershell
# 1. Edit files in public/ (and bump sw.js CACHE_NAME + ?v= query versions for cached assets)
# 2. Bump versionCode / versionName in mobile/android/app/build.gradle and version in mobile/package.json (+ package-lock.json)
# 3. Sync web assets and Capacitor config into the Android project
cd mobile
npm run sync      # npx cap sync android
# 4. Rebuild
cd android
.\gradlew.bat assembleDebug
```

The current release is `versionCode 6` / `versionName "1.4.1"` (`mobile/package.json` `1.4.1`, service worker cache `songbuddy-app-v33`, asset query `?v=82`, `APP_BUILD` `1.4.1`). `applicationId` stays `com.songbuddy.app`, so a debug build signed with the same debug key installs over the previous 1.0–1.4 builds via `adb install -r` and keeps app data. Release artifacts are built, signed, and verified by the pipeline in [`release/README.md`](release/README.md).

## Signed release preparation

The release pipeline under `release/` separates the unsigned build, signing, and distribution decisions:

- `release/contracts/` pins one contract per platform/channel: `android-play` (AAB signed with the upload key; Google Play App Signing key recorded separately and trusted by Play App Links), `android-direct` (APK signed with the release key), `android-test` (APK signed with a separate test key for upgrade testing), and `ios-appstore` (reserved, `not-configured`; no iOS project exists and simulator installs are not App Store distribution).
- `release/toolchain.lock.json` pins Python 3.14.10, Node 26.14.0, npm 11.21.3, JDK 21, Gradle 9.8.2, AGP 9.4.1, build-tools 36.0.0, platform `android-37.0`, AndroidX/Capacitor versions, and `mobile/package-lock.json` SHA-256. `check-contracts` validates every contract against the repository and rejects drift.
- The release build type stays unsigned (`signingConfig` forbidden). `release/release_pipeline.py build-unsigned` strips signing variables from the environment and writes unsigned APK/AAB plus `build-provenance.json`.
- `sign` uses credentials from environment variables (mapped from `android-release` environment secrets in CI), verifies the expected non-debug certificate SHA-256, signs in an ephemeral workspace outside the repository, wipes it on success/failure/cancel, writes a verified receipt (exact artifact SHA-256/size, metadata, signer fingerprint, build provenance, pending submission), and never falls back to a debug or generated key.
- `verify`, `gate` (default `--action prepare`), and `handoff` (only `prepare`) re-check the exact artifact and write a `pending-submission` handoff without rebuilding. Upload, testing-channel distribution, and public release are separate unauthorized actions; nothing is uploaded or published by this pipeline. `check-upgrade` enforces application ID, higher `versionCode`, test-channel lineage, and signing-key continuity (Play uses the Google app signing key, non-Play uses the actual release/test certificate).
- `.github/workflows/android-release.yml` is a manual `workflow_dispatch` from `main` with three jobs: credential-free `unsigned-build`, protected `android-release` `sign` (only the selected channel's secrets, `if: always()` ephemeral cleanup), and credential-free `handoff`. Real signing keys are not provisioned yet; contracts record `UNPROVISIONED` / `pending`, so real signing is blocked until fingerprints and `android-release` secrets are added.

Run `python release/release_pipeline.py check-contracts`, `build-unsigned`, and `python release/selftest.py --artifacts release/out` (37 positive/negative checks with throwaway keys), or see [`release/README.md`](release/README.md) for provisioning, key-rotation/key-loss policy, upgrade procedure, and secret names.

`npx cap sync` rewrites `mobile/android/app/src/main/assets/public` (gitignored) and regenerates `capacitor.settings.gradle` / `capacitor.build.gradle` from installed plugins.

## Native behavior and branding

- **Theme**: locked to Editorial Light — paper `#f6f1e6`, ink `#0b0b12`, accent `#e11d48`, acid `#c8f536`.
- **Launcher icon**: ink tile with the acid note (adaptive icon with a monochrome layer for themed icons; legacy squircle and round PNGs for older launchers).
- **Launch splash**: the launch theme `AppTheme.NoActionBarLaunch` extends `Theme.SplashScreen.IconBackground` (needed for the icon background colour to map on Android 12+). On Android 12+ the system splash shows the paper `#F6F1E6` background with the ink disc and acid note icon, no spinner, then hands off to `AppTheme.NoActionBar`. `SplashScreen.launchShowDuration` is 600 ms with `launchAutoHide: true`. The serif wordmark and coral kicker are **not** shown on Android 12+; the generated `splash.png` lockup drawables (port/land density buckets) are legacy assets not rendered by the Android 12+ system splash.
- **Status bar**: paper `#f6f1e6` with dark icons.
- **Back button**: closes lyrics, then the mobile search drawer, then Server Connection, then the queue drawer, then the account popover, sign-in overlay and TV mode, then returns to the Home tab from Now Playing or any other view, then double-tap exits ("Press back again to exit").
- **Safe areas**: `html.is-capacitor body` respects notch and gesture-bar insets.
- **Playback**: YouTube IFrame when available, with automatic fallback to the backend `/api/stream` endpoint on stall or IFrame error, and capped auto-skip when a track cannot play on either transport. In v1.4 the session is mirrored to a native `mediaPlayback` foreground service with a `MediaSession`, MediaStyle/lock-screen notification controls, and a partial wake lock while playing; screen-off playback is controlled by the **Screen-Off Audio** toggle (default ON).
- **Version**: `1.4.1` (`versionCode 6`).
- **Cold start on the test emulator**: on a software-GPU Android 17 emulator (SwiftShader), the system splash is visible for roughly 2.5 s, followed by blank paper until the WebView paints its first frame about 14–15 s after launch. The input dispatcher can raise one "SongBuddy isn't responding" dialog around the 10 s mark while the WebView main thread finishes its first frame; it clears on its own when the frame lands. Hardware-accelerated devices start much faster (verified on a physical vivo V2204).

Regenerate icons and splash screens after changing the palette or wordmark:

```powershell
python mobile\scripts\generate_brand_assets.py
```

The script extracts the note silhouette from `public/assets/icons/icon-512.png`, requires Pillow, and rewrites the 26 PNGs under `mobile/android/app/src/main/res` (15 launcher PNGs + 11 splash drawables).

## Verified behavior

Checked in this workspace on 2026-12-27:

- **Security and Explore fixes (v1.4.1, automated checks)**:
  - `node --check` passes for `public/app.js`, `public/api-config.js`, `public/firebase-cloud.js`, and `public/sw.js`; `python -m pytest tests -q` → **193 passed, 1 warning** (including the 32 new regression tests in `tests/test_security_hardening.py`); `python -m flake8 . --select=E9,F63,F7,F82` is clean.
  - `python release/release_pipeline.py check-contracts` passes; `build-unsigned` rebuilt unsigned `app-release-unsigned.apk` (SHA-256 `f974fb3edec6b097c5f4897d78564c2b4ba0d9c66219cc5519daa5f0aeb05b8e`) and `app-release.aab` (SHA-256 `7e31e487e4b338a9ba83476ac019130bc763892ebae5f10d3afac946b8a113d7`) at `versionCode 6` / `versionName 1.4.1`; `python release/selftest.py` passed **37/37** checks. Provenance records `dirty=true` before commit; real signing identities remain `UNPROVISIONED`/`pending` and nothing was uploaded or published.
  - **Phone QA pending**: the vivo phone (`10BCCN11KF002Z3`) was not attached to ADB when v1.4.1 was built, so the `adb install -r` upgrade, Explore → Genres & Moods scroll/tap behavior, CSP flows (YouTube playback, Google sign-in popup, artwork/avatars), and package flags (`allowBackup=false`, `versionCode=6`) still need on-device confirmation once it reconnects.
- **Build, release, and device QA (v1.4)**:
  - **Static checks and tests**: `node --check` passes for every `public/*.js` (`app.js`, `api-config.js`, `firebase-cloud.js`, `sw.js`); `python -m pytest tests -q` → 161 passed, 1 warning; `python -m flake8 . --count --select=E9,F63,F7,F82 --show-source --statistics` → 0. Two live-network tests in `tests/test_endpoints.py` were made deterministic by seeding `SEARCH_CACHE` with the exact keys `("test", 16, False, "")` and `("test", 16, False, "guest")` used by `search_tracks()` and `THUMB_COLOR_CACHE["4NRXx6U8ABQ"]`, so the suite no longer depends on YouTube/i.ytimg latency.
  - **Debug APK**: `npx cap sync android` + `gradlew.bat assembleDebug` (JDK 21) produced `mobile/android/app/build/outputs/apk/debug/app-debug.apk`, 7,048,189 bytes, SHA-256 `450D5C40EADCC8332051C1373CE48CA86CFDD522BC7E3330E705CA2448035A7A`. `aapt2 dump badging` reports `package: name='com.songbuddy.app' versionCode='5' versionName='1.4'`, minSdk 26, targetSdk 37, and the six permissions `INTERNET`, `ACCESS_LOCAL_NETWORK`, `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_MEDIA_PLAYBACK`, `POST_NOTIFICATIONS`, `WAKE_LOCK` (plus the Capacitor dynamic-receiver permission). Bundled `assets/public` files are hash-identical to `public/` (`index.html`, `app.js`, `styles.css`, `api-config.js`, `firebase-cloud.js`, `sw.js`, `manifest.json`, `assets/avatar-guest.svg`). The same APK was installed in place with `adb install -r` on the vivo phone and the Android 17 emulator.
  - **Release pipeline (v1.4)**: `python release/release_pipeline.py check-contracts` passes for all four contracts and the pinned toolchain (toolchain lock SHA-256 `7c9416504d50cf17b04e6b2d3bf743683bc8910130c49456d220270209f63a5f`). `build-unsigned --out release\out` produced unsigned `app-release-unsigned.apk` (2,966,879 bytes, SHA-256 `9a7ffef8941149252d88515c201ac06cfc48cb687c5a24103b689df7e1cc5752`) and `app-release.aab` (3,412,303 bytes, SHA-256 `900442addaf281ebc6c0134ab5a277ae3defef9abf4a0818005ee441ca6f2b6f`) plus `release/out/build-provenance.json` (identical source tree hash before/after; `dirty=true` is expected pre-commit). `python release/selftest.py --artifacts release/out` passed 37/37 checks. Real signing identities remain `UNPROVISIONED`/`pending`; nothing was uploaded or published, and the workflow has not run on GitHub Actions.
  - **Physical phone (vivo V2204, Android 12 / API 31, `10BCCN11KF002Z3`, 720×1600, 300 dpi, WebView 159.0.8154.107)**: installed with `adb install -r` (`versionCode=5`, `versionName=1.4`, `firstInstallTime` preserved, app data intact); layout renders at the 384×853 CSS viewport (DPR 1.875); hosted API and YouTube `YT.Player` playback work; foreground service, MediaStyle notification, and `SongBuddy:playback` wake lock activate.
    - **Lock screen**: Pause sent `nativeAction pause` (YouTube state 2, plugin `playing:false`, wake lock released); Play resumed the same track (`eGwCrf-64w0`, 177.8 s → 180.0 s, plugin `playing:true`); Next loaded `xnP7qKxwzjg` ("Dracula" / Tame Impala) with notification title/artist/artwork updated; Prev restarted the current track when past 3 s and moved to the previous track within 3 s.
    - **Notification shade**: Pause/Play resumed the same track (79.6 s → 81.1 s); Next loaded `FM7MFYoylVs`; Prev twice restarted the current track then returned to `xnP7qKxwzjg`; tapping the card body opened SongBuddy.
    - **MediaSession and media keys**: `dumpsys media_session` lists tag `SongBuddy`, media-button session `SongBuddy`; `input keyevent 127` paused (wake lock REL), `126` played (wake lock ACQ), `87` skipped to `av5JD1dfj_c`, and `86` stopped playback (`nativeAction stop`, `stopCurrentPlayback`, YouTube `stopVideo` state 5 at t=0, plugin `active:false`, service gone, notification removed from the active Notification List, wake lock REL). After Stop, locking again returns `visibilityState:'hidden'`.
    - **Screen-Off toggle**: OFF showed `Screen-Off Audio: OFF`; locking paused with `lastPauseReason:'screen_off_off'` (YouTube state 2, plugin `playing:false`, wake lock REL); toggling back ON stored `songbuddy_screenoff='true'` and showed `Screen-Off Audio: ON`.
    - **Action handlers**: injected `handleNativePlaybackAction({action:'seek', positionMs:60000})` called `ytPlayer.seekTo(60)` (position 60.9 s, plugin `positionMs:60874`); `{action:'noisy'}` paused with reason `noisy` (YouTube state 2, wake lock REL); `{action:'play'}` resumed at 64.1 s.
    - **Recents cleanup and relaunch**: swiping the SongBuddy task out of recents stopped `PlaybackService` (0 records), removed the active notification (0), released the wake lock, and destroyed the WebView page; `am start -n com.songbuddy.app/.MainActivity` relaunched with the last track restored, paused, Screen-Off Audio ON, plugin inactive.
    - **Real sleep test**: with `svc power stayon false` restored (`mStayOn=false`) and the screen locked (`mWakefulness=Asleep`), YouTube playback advanced 88.6 s → 100.9 s → 113.3 s over 27 s while `document.visibilityState` stayed `'visible'` and the partial wake lock `SongBuddy:playback` was held. The ADB USB link dropped after this test, so the phone was left with Screen-Off ON and the track possibly still playing until the link re-enumerates.
  - **Android 17 emulator (API 37, `emulator-5554`)**: verified the foreground service (`foregroundServiceType=mediaPlayback`, `isForeground=true`, notification ID 4201), `MediaSession` tag `SongBuddy`, expanded-shade MediaStyle controls/actions, `POST_NOTIFICATIONS` flow, wake-lock acquire/release, screen and noisy broadcast receivers, track switching/race fixes, recents swipe cleanup, and `HTMLAudioElement` background playback. Because Android 12+ MediaStyle cards are non-clearable and `cmd notification` has no dismiss command on API 37, the notification `deleteIntent` path was exercised through its exact equivalent (`run-as com.songbuddy.app am startservice -a com.songbuddy.app.playback.STOP`): JS logged `nativeAction stop` / `stopCurrentPlayback`, service count 0, active notifications 0, wake lock REL, plugin `active:false`, `lastPauseReason:'stop'`. The `AUDIO_BECOMING_NOISY` broadcast itself cannot be sent from the shell (`SecurityException`), so the noisy path was verified via `handleNativePlaybackAction({action:'noisy'})` and receiver registration.
- **UI and upgrade verification (v1.3 baseline)**:
  - `node --check` passes for `public/app.js`, `public/api-config.js`, `public/sw.js`; `python -m pytest tests -q` → 161 passed, 1 warning.
  - Playwright (Chrome, 384×853, `is_mobile` + `has_touch`, external network blocked) ran 57 checks, all passing: cold load lands on Home (`body.mobile-tab-explore`, `state.activeView === 'home'`, player panel height 0); masthead renders the time-of-day greeting and `Guest` chip; quick grid is 2 columns with 56 px cards and hidden hover play discs; Wrapped hero is 186 px tall; ribbon is one horizontally scrollable row of 44 px pills with a working Podcasts pill; mini-player is white with ink border, ink/acid play disc and rose progress, sitting 12 px above the 4-item labelled dock (58×50, active = ink/acid); the account popover opens above the dock with the mini-player hidden, Guest Listener / Local Only / Sign In / Cloud Sync, five 44 px rows; the Now Playing header fits with Search + Queue only; `.neu-btn-play` computes ink/acid both at rest and while `:hover` matches under `(hover: none)`; the top search box is read-only and opens the drawer with a rose focus ring, carries the query back out, and does not reopen on focus restore; `songBuddyControls.goHomeTab()` returns from search and from the Now Playing tab to Home. Zero page exceptions; only blocked-external-request console noise.
  - Debug APK (`npx cap sync android` + `gradlew.bat assembleDebug`, JDK 21): `mobile/android/app/build/outputs/apk/debug/app-debug.apk`, 6,635,378 bytes, SHA-256 `A377E140761D20EE40B4BBC05048FF63A8100C0BEFC4436D2584E1F879335618`. Installed in place over v1.2 on emulator-5554 (`adb install -r`): `versionCode=4`, `versionName=1.3`, `firstInstallTime` unchanged (`2026-12-27 14:01:13`), and the pre-upgrade Local Storage `leveldb` files (`000005.ldb`, `000008.ldb` from 14:02) remain in `app_webview/Default/Local Storage/leveldb`.
  - Release pipeline (v1.3): `python release/release_pipeline.py check-contracts` passes for all four contracts and the pinned toolchain; `build-unsigned` (JDK 21, build-tools 36.0.0, platform android-37.0, Node 26.14.0, npm 11.21.3, Python 3.14.10) produced unsigned `app-release-unsigned.apk` (2,950,848 bytes, SHA-256 `e98d5202347828f6edd81fef832ea6b76cba75631f62124501a444ad0b343d68`) and `app-release.aab` (3,389,231 bytes, SHA-256 `18de4d5a3c45b38fa861701e4268c730f74717288de269819ecb6d3a103ed465`) plus `build-provenance.json`. `python release/selftest.py --artifacts release/out` passed 37/37 checks with throwaway keys: test APK and Play AAB signing/verification, ephemeral workspace cleanup, no keystore in repo, pending handoff, unauthorized gates denied, idempotent reruns, APK/AAB tamper and forged-receipt rejection, wrong package/debug cert/wrong cert/`UNPROVISIONED`/missing-credential/dirty-worktree/untrusted-branch rejections. The workflow YAML parses with PyYAML; it has not run on GitHub Actions yet. Real signing identities are intentionally `UNPROVISIONED` (nothing was uploaded or published). Test-channel upgrade evidence: two clean temporary fixture repos (v1.2/3 and v1.3/4) signed with a throwaway test key passed `check-upgrade --verify` (`COMPATIBLE lineage=testKey versionCode 3 -> 4`); on emulator-5554 the signed v1.2→v1.3 `adb install -r` kept `firstInstallTime=2026-12-27 15:37:21` and updated to `versionCode=4`/`versionName=1.3` (file-level LevelDB preservation was verified on the debug-signed build above; the release APK is not debuggable on the production emulator image). Full runbook: [`release/README.md`](release/README.md).
- **Build (v1.2 final)**: `node --check` passes for `public/app.js`, `public/api-config.js`, and `public/sw.js`; `python -m pytest tests -q` → 138 passed, 1 warning; `npx cap sync android` and `gradlew.bat assembleDebug` (JDK 21) build `mobile/android/app/build/outputs/apk/debug/app-debug.apk` (6,716,916 bytes, SHA-256 `02590F9C90A7DF702480A0B7DCFE3364AEC3110177E53FBC8B4B8CD9C08B399C`); `aapt2 dump badging` reports `package: name='com.songbuddy.app' versionCode='3' versionName='1.2'` (minSdk 26, targetSdk 37); bundled `assets/public` files are hash-identical to `public/` (`sw.js` is `songbuddy-app-v30` with the delayed, unawaited client navigation).
- **Upgrade from v1.1 → v1.2 (emulator AVD `songbuddy_test`, Android 17 / API 37, WebView 145)** — the exact broken state reproduced first: v1.1 (`versionCode 2`) with `localStorage.songbuddy_api_url = http://10.0.2.2:8000`, `?v=78` page served by the active worker v28, `controller = http://localhost/sw.js`, cache `songbuddy-app-v28`.
  - After `adb install -r` v1.2 (final): first launch fetched the new worker through the old page's own registration, logged `Removing deprecated cache: songbuddy-app-v28`, reached `activated` (no longer stuck in `activating`), and auto-reloaded `/` → `/app.js?v=79`. The new page reported `window.SONGBUDDY_BUILD === '1.2.0'`, `apiConfig.build === '1.2.0'`, resources `styles.css?v=79`, `api-config.js`, `app.js?v=79`; its sweep unregistered the worker (`regs: []`) and cleared all caches (`keys: []`).
  - Next cold start: only a `page` DevTools target (no `service_worker`), `navigator.serviceWorker.controller === null`, 0 registrations, 0 caches, `baseUrl = https://songbuddy-swart.vercel.app`, no modal. The second cold start after the alias cleanup had `saved = null`, no toast, and `baseUrl` hosted from the start.
  - Regression caught during this test: an intermediate build awaited `client.navigate()` inside the worker's `activate` `waitUntil`, which deadlocked in Android WebView (`state: "activating"`, old `?v=78` page still on screen). Fixed by scheduling the navigation on `setTimeout(0)` after activation settles; re-tested end-to-end above.
- **Phone upgrade and QA (vivo V2204, Android 12 / API 31, `10BCCN11KF002Z3`)**:
  - Pre-upgrade v1.1 evidence: active worker v28 on `http://localhost`, cache `songbuddy-app-v28`, saved and runtime `baseUrl = http://10.0.2.2:8000` (unreachable emulator alias), yet the shell served was `?v=78` (the previous APK's code).
  - Final v1.2 installed in place with `adb install -r` (`versionCode=3`, `versionName=1.2`, `lastUpdateTime=2026-12-27 14:05:13`, app data preserved). First cold start: `baseUrl = https://songbuddy-swart.vercel.app`, one-time toast `Your server is unreachable — using SongBuddy Cloud for now.`, stale `10.0.2.2` alias removed from `localStorage`. Next cold start: `saved: null`, hosted base directly, no toast, no modal, `build: "1.2.0"`, `controller: null`, 0 registrations, 0 caches, no `service_worker` DevTools target.
  - Search drawer on the final APK: opened to `Popular right now` with 24 rows, focus added `search-input-focused`, clear button hidden. Typing `kesariya` painted 1 built-in row within 80 ms (`Matches for "kesariya" — searching online...`, rows dimmed) and then `Results for "kesariya" (20):` with 20 rows from SongBuddy Cloud. Clear **×** emptied the input, hid itself and restored `Popular right now` (24 rows). Typing `khesari lal` (no catalog match) kept the 24 rows on screen dimmed with `Searching for "khesari lal"...`; an Android-style `keydown` with `keyCode 229` was ignored and the `search` event produced `Results for "khesari lal" (20):` with Hindi/Punjabi results, writing `songbuddy_search_cache_v1` (~16 KB).
  - Search error path on the phone (search fetch stubbed to reject): status `Offline — built-in matches for "kesariya"`, card title `Couldn't reach the search service`, `Server: https://songbuddy-swart.vercel.app`, buttons **Retry search** and **Server settings**, section label `Built-in matches for "kesariya"` with the `Kesariya` row, rows not dimmed. Restoring fetch and tapping **Retry search** returned `Results for "kesariya" (20):` with 20 rows. **Cancel** closed the drawer, removed `search-input-focused`, and returned focus to the header search button.
  - Server Connection modal on the phone: `App build 1.2.0 · Cloud: songbuddy-swart.vercel.app`, URL field prefilled with `https://songbuddy-swart.vercel.app`, presets `SongBuddy Cloud` and `Android Emulator`.
  - Hosted `/api/search` probe from the PC: 34 queries all returned 200 with 20 tracks in 1.7–5.4 s; no setup modal appears when hosted health is slow or unreachable.
- **Carried over from v1.1 (not re-run end-to-end on v1.2)**: 101-track built-in catalog, offline Top Charts/radio fallbacks, YouTube IFrame playback with `/api/stream` fallback and 3-failure auto-skip guard, Android 17 Nearby devices flow, back-button order. The Python test suite still passes (161 tests).

## Project structure

```
SongBuddy/
├── public/                        # Web client (also synced into the app)
│   ├── index.html
│   ├── app.js
│   ├── styles.css
│   ├── api-config.js              # Capacitor / Electron bridge + Server Connection modal + LNP flow
│   ├── firebase-cloud.js          # Lazy Firebase cloud auth (loads on demand, emits songbuddy:cloud-ready)
│   ├── assets/avatar-guest.svg    # Bundled guest avatar (no external image requests)
│   ├── manifest.json
│   └── sw.js
├── mobile/
│   ├── package.json
│   ├── capacitor.config.json
│   ├── scripts/generate_brand_assets.py
│   └── android/
│       ├── app/src/main/
│       │   ├── AndroidManifest.xml
│       │   ├── java/com/songbuddy/app/
│       │   │   ├── MainActivity.java
│       │   │   ├── LocalNetworkPlugin.java
│       │   │   ├── PlaybackPlugin.java   # Capacitor Playback bridge
│       │   │   ├── PlaybackService.java  # mediaPlayback FGS + MediaSession + notification
│       │   │   └── PlaybackWebView.java  # Keeps WebView visible while playing off-screen
│       │   └── res/               # Branded mipmaps, splash drawables, colors, styles, media icons, bridge layout
│       ├── build.gradle           # AGP 9.4.1
│       └── variables.gradle       # minSdk 26, compileSdk/targetSdk 37
├── server.py                      # Python streaming backend
└── README_APP.md                  # This guide
```

## Troubleshooting

- **Search fails or the app looks like the old version after installing an update**: v1.2 unregisters the old PWA service worker and clears its caches automatically (see "Web shell updates and stale Service Worker cleanup"), and search falls back to the built-in catalog/recent searches plus SongBuddy Cloud even when the saved server is dead. Open **avatar → Server Connection** and check the line `App build 1.4.0 · Cloud: songbuddy-swart.vercel.app`; if it shows an older build, the APK did not install over the app (check **Settings → Apps → SongBuddy** version) or the web shell is still controlled by a pre-1.2 worker — keep the app foreground for ~5 s so the new worker can activate and reload, then cold-start it. As a last resort, clear the app's storage (this erases local favourites/queue) or reinstall.
- **"No server answered"**: if you have not saved a custom URL, the app points at SongBuddy Cloud (`https://songbuddy-swart.vercel.app/api/health`). If that host is down or the phone has no internet, v1.2 opens no modal — Top Charts and mobile search still work from the built-in catalog and recent-search cache. To use a local server on the emulator, make sure `python server.py` is running and `GET http://127.0.0.1:8000/api/health` returns 200 on the host, then save `http://127.0.0.1:8000` (after `adb reverse tcp:8000 tcp:8000`) or `http://10.0.2.2:8000`. On this workspace's AVD `10.0.2.2` does not answer (emulator 37.2.12.0 / virtio-wifi), so `adb reverse` + `127.0.0.1` is the reliable route. If a saved server is unreachable at startup, the app falls back to SongBuddy Cloud for the session (toast: "Your server is unreachable — using SongBuddy Cloud for now."). A real LAN URL is retried next launch; a loopback/emulator alias (`localhost`, `127.x`, `10.0.2.2`, `10.0.3.2`) is removed so the next launch starts cleanly on SongBuddy Cloud.
- **"Local network access is blocked"**: allow Nearby devices via **Open App Settings → Permissions → Nearby devices → Allow**, then tap **Test Connection** again. (If the app was freshly granted, restarting it or tapping Save & Connect reloads with access.) If SongBuddy Cloud is reachable, the app uses it automatically while the permission is blocked.
- **Phone cannot connect to my own server**: `server.py` binds `127.0.0.1` by default — start it with `HOST=0.0.0.0`, confirm the phone and PC are on the same Wi-Fi network, allow inbound TCP 8000 in the firewall, and allow the Nearby devices prompt in the app. You do not need a local server for normal use: a fresh install uses SongBuddy Cloud.
- **App shows "isn't responding" on first launch in the emulator**: the first WebView frame is slow on software-GPU emulators. Tap **Wait** (or let the dialog clear once the UI appears); the app recovers and loads normally.
- **A track is skipped with "Could not play this track — skipping to the next one..."**: the hosted backend's `/api/stream` currently answers 502 for some videos, so playback relies on the YouTube IFrame; when a video cannot play on either transport the app advances automatically. Three failures in a row stop playback with a message — pick another track or check your connection.
- **No media controls in the notification shade or lock screen**: media controls appear only while a track is playing (or paused after starting) and require notification permission on Android 13+. If the permission prompt was declined, allow notifications via **Settings → Apps → SongBuddy → Notifications**, then play a track again. If the app was force-stopped or swiped out of recents, launch it and start playback again; the service is intentionally `START_NOT_STICKY` and does not resurrect a dead session.
- **Music pauses or stops when the screen locks**: open the dock popover and confirm **Screen-Off Audio: ON**. With it OFF, locking the phone pauses playback on purpose (pause reason `screen_off_off`). Also check that the phone's battery optimiser is not force-stopping SongBuddy (Settings → Apps → SongBuddy → Battery → Unrestricted). On vivo/OriginOS, enable autostart and allow background activity for SongBuddy if the system aggressively kills background apps.
- **Music keeps playing after swiping SongBuddy out of recents**: on stock Android 12–17 the task swipe destroys the activity and stops `PlaybackService`. If a vendor skin keeps the process alive, stop playback from the notification **Stop** action or media key Stop before swiping.
- **Plain HTTP backend fails with a mixed-content error**: keep `server.androidScheme` at `http` in `mobile/capacitor.config.json` and re-run `npx cap sync android` before rebuilding.
- **Gradle asks for a newer Java**: set `JAVA_HOME` to JDK 21 before running `gradlew.bat`.
- **Build fails resolving SDK 37**: install Android SDK Platform 37 (or the `android-37.0` package) through Android Studio's SDK Manager.
- **"App not installed" when updating a phone build**: the debug APK is signed with the workspace debug keystore. If the installed copy was signed with a different key, uninstall it once (`adb uninstall com.songbuddy.app` or Settings → Apps → SongBuddy → Uninstall) and install the new APK.
