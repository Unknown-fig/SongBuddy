# SongBuddy Mobile App (Android)

SongBuddy ships as an installable Android app: a Capacitor 9.2.1 native shell around the complete `public/` web client. The full site experience is in the app — Editorial Light theme, player, search, lyrics, Automix queue, Wrapped, Social Jukebox, library, playlists — and it talks to the Python `server.py` backend over HTTP.

**Current release: 1.3 (versionCode 4).** A fresh install points at the hosted **SongBuddy Cloud** backend (`https://songbuddy-swart.vercel.app`) so it plays, searches, and builds its queue on a physical phone with zero server setup. A saved LAN/local server URL still takes priority, and a built-in catalog of 101 verified YouTube tracks keeps Top Charts, search fallbacks, and Auto Playlist populated whenever the backend is unreachable. Version 1.3 opens on the **Home** page instead of the Now Playing screen, keeps the Editorial Light palette (paper `#f6f1e6`, ink `#0b0b12`, rose `#e11d48`, acid `#c8f536`) and retires the leftover violet accents, and polishes the phone layout: editorial masthead, single-row quick ribbon with a Podcasts pill, compact Wrapped hero, 2-column quick grid, white ink-bordered mini-player with an ink/acid play disc, a labelled 4-button dock, a full-width account sheet that no longer hides behind the mini-player, unified search (top box opens the search drawer and carries the query in/out), and a Home-first Android back-button order. Version 1.2's search resilience, stale Service Worker cleanup, and hosted fallback remain in place.

## What lives where

| Path | Role |
|---|---|
| `public/` | Web client — single source of truth; synced into the app with `cap sync` |
| `public/api-config.js` | Native bridge: backend URL resolution and persistence, startup health check + hosted fallback, status bar styling, Android back button, Server Connection modal, Android 17 local-network permission flow |
| `public/sw.js` | PWA service worker for the web build only (`songbuddy-app-v31`, Version 1.3.0); native shells unregister it and clear its caches |
| `mobile/` | Capacitor project (`com.songbuddy.app`) |
| `mobile/android/` | Generated Android project (AGP 9.4.1, Gradle 9.8.2, compileSdk/targetSdk 37, minSdk 26) |
| `mobile/android/app/src/main/java/com/songbuddy/app/MainActivity.java` | `BridgeActivity` subclass; registers `LocalNetworkPlugin` before `super.onCreate` |
| `mobile/android/app/src/main/java/com/songbuddy/app/LocalNetworkPlugin.java` | Capacitor plugin for Android 17 `ACCESS_LOCAL_NETWORK` (`check`, `request`, `openSettings`) |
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
- Server Connection modal shows `App build 1.3.0 · Cloud: songbuddy-swart.vercel.app` under the description so the installed shell version and active cloud host are visible at a glance.

### Android 17 Local Network Protection (Nearby devices)

With `targetSdk 37`, Android 17 enforces the runtime permission `android.permission.ACCESS_LOCAL_NETWORK`, shown to users as **Nearby devices** ("Allow SongBuddy to find, connect to, and determine the relative position of nearby devices?"). It is declared in `AndroidManifest.xml` and bridged by `LocalNetworkPlugin`, which reports `{ granted, required }` and opens the app's system settings page. On Android 16 and older the plugin reports `granted: true, required: false` and never prompts.

- **When it prompts**: the app asks for the permission only when the target server is a local-network address — `10.0.0.0/8` (includes the emulator preset `10.0.2.2`), `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`, `0.0.0.0`, IPv6 ULA/link-local, `.local` / `.lan` / `.home.arpa`, or single-label hostnames. Loopback (`127.x.x.x`, `localhost`, `::1`) and public hosts (including the SongBuddy Cloud default) do not prompt at startup. If a public-looking saved hostname fails the connection test, the app retries once with a permission prompt in case the name resolves onto the LAN.
- **Grant**: at startup the app reloads the WebView once after a successful prompt (guarded by `sessionStorage.sb_lnp_reloaded`) so the initial data fetches run with permission. **Save & Connect** also reloads; **Test Connection** continues in place.
- **Deny**: if SongBuddy Cloud answers, the app falls back to it for the session instead of blocking; otherwise the Server Connection modal shows "Local network access is blocked…" with an **Open App Settings** button that lands on Android's App info screen. Re-enable under **Permissions → Nearby devices → Allow**, then tap **Test Connection** again.

### Web shell updates and stale Service Worker cleanup (v1.2)

The Android app bundles `public/` inside the APK, but older builds also registered the PWA service worker on `http://localhost`. That worker's cache-first/background-refresh strategy could keep serving the **previous** APK's `index.html`, `app.js`, and `api-config.js` after an in-place upgrade, so the new native shell's code never ran. v1.2 fixes this on both sides:

- **Native shells skip the worker**: `initPWA` in `public/app.js` checks `songBuddyApi.isCapacitor || songBuddyApi.isElectron`, never registers `/sw.js`, and runs `sweepNativeServiceWorkerState()` at 0 / 1500 / 4000 ms and on `pagehide`: unregister every service worker registration and delete every cache. Repeating the sweep catches a leftover controlling worker that writes an icon back into its cache right after the first pass; on the next cold start the page has no controller at all.
- **The new worker heals old installs**: `public/sw.js` is cache `songbuddy-app-v31` (Version 1.3.0). `install` precaches the current `?v=80` shell and calls `skipWaiting()`. `activate` purges every older cache, calls `clients.claim()`, and — only when an older cache existed — navigates same-origin window clients once so the page reloads straight into the new shell. The navigation is scheduled on a timer **after** `waitUntil` settles: awaiting `client.navigate()` inside `activate` deadlocks in Android WebView, leaving the worker stuck in `activating` and the old page on screen.
- **Serving strategy**: navigations are network-first (offline falls back to the cached shell); cross-origin requests (the hosted SongBuddy Cloud API) and `/api/search` are never cached by the worker; other same-origin `/api/*` calls are network-first with cache fallback; remaining static assets are stale-while-revalidate.
- **Upgrade path verified**: v1.1 (`?v=78` page controlled by worker v28, saved `http://10.0.2.2:8000`) → `adb install -r` v1.2 → first launch automatically installs/activates the new worker, deletes `songbuddy-app-v28`, reloads to `?v=79` / build 1.2.0, unregisters the worker, clears all caches, and drops the stale alias after falling back to SongBuddy Cloud. The next cold start has `controller === null`, zero registrations, zero caches, no toast, no modal.

### Networking details

- `server.androidScheme` is set to `http` in `mobile/capacitor.config.json`, so the WebView origin is `http://localhost` rather than `https://localhost`. This avoids WebView mixed-content blocking of plain `http://` LAN fetches.
- `server.cleartext: true` plus `res/xml/network_security_config.xml` permits plain HTTP backends; `android.allowMixedContent: true` is kept as an extra safety net.
- `server.py` sends `Access-Control-Allow-Origin` (default `*`), and `/api/stream` supports range requests, so the audio element streams directly.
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

The current release is `versionCode 4` / `versionName "1.3"` (`mobile/package.json` `1.3.0`, service worker cache `songbuddy-app-v31`, asset query `?v=80`, `APP_BUILD` `1.3.0`). `applicationId` stays `com.songbuddy.app`, so a debug build signed with the same debug key installs over the previous 1.0/1.1/1.2 builds via `adb install -r` and keeps app data. Release artifacts are built, signed, and verified by the pipeline in [`release/README.md`](release/README.md).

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
- **Playback**: YouTube IFrame when available, with automatic fallback to the backend `/api/stream` endpoint on stall or IFrame error, and capped auto-skip when a track cannot play on either transport.
- **Version**: `1.3` (`versionCode 4`).
- **Cold start on the test emulator**: on a software-GPU Android 17 emulator (SwiftShader), the system splash is visible for roughly 2.5 s, followed by blank paper until the WebView paints its first frame about 14–15 s after launch. The input dispatcher can raise one "SongBuddy isn't responding" dialog around the 10 s mark while the WebView main thread finishes its first frame; it clears on its own when the frame lands. Hardware-accelerated devices should start much faster (not exercised on physical hardware in this pass).

Regenerate icons and splash screens after changing the palette or wordmark:

```powershell
python mobile\scripts\generate_brand_assets.py
```

The script extracts the note silhouette from `public/assets/icons/icon-512.png`, requires Pillow, and rewrites the 26 PNGs under `mobile/android/app/src/main/res` (15 launcher PNGs + 11 splash drawables).

## Verified behavior

Checked in this workspace on 2026-12-27:

- **Build & UI verification (v1.3)**:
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
│       │   │   └── LocalNetworkPlugin.java
│       │   └── res/               # Branded mipmaps, splash drawables, colors, styles
│       ├── build.gradle           # AGP 9.4.1
│       └── variables.gradle       # minSdk 26, compileSdk/targetSdk 37
├── server.py                      # Python streaming backend
└── README_APP.md                  # This guide
```

## Troubleshooting

- **Search fails or the app looks like the old version after installing an update**: v1.2 unregisters the old PWA service worker and clears its caches automatically (see "Web shell updates and stale Service Worker cleanup"), and search falls back to the built-in catalog/recent searches plus SongBuddy Cloud even when the saved server is dead. Open **avatar → Server Connection** and check the line `App build 1.3.0 · Cloud: songbuddy-swart.vercel.app`; if it shows an older build, the APK did not install over the app (check **Settings → Apps → SongBuddy** version) or the web shell is still controlled by a pre-1.2 worker — keep the app foreground for ~5 s so the new worker can activate and reload, then cold-start it. As a last resort, clear the app's storage (this erases local favourites/queue) or reinstall.
- **"No server answered"**: if you have not saved a custom URL, the app points at SongBuddy Cloud (`https://songbuddy-swart.vercel.app/api/health`). If that host is down or the phone has no internet, v1.2 opens no modal — Top Charts and mobile search still work from the built-in catalog and recent-search cache. To use a local server on the emulator, make sure `python server.py` is running and `GET http://127.0.0.1:8000/api/health` returns 200 on the host, then save `http://127.0.0.1:8000` (after `adb reverse tcp:8000 tcp:8000`) or `http://10.0.2.2:8000`. On this workspace's AVD `10.0.2.2` does not answer (emulator 37.2.12.0 / virtio-wifi), so `adb reverse` + `127.0.0.1` is the reliable route. If a saved server is unreachable at startup, the app falls back to SongBuddy Cloud for the session (toast: "Your server is unreachable — using SongBuddy Cloud for now."). A real LAN URL is retried next launch; a loopback/emulator alias (`localhost`, `127.x`, `10.0.2.2`, `10.0.3.2`) is removed so the next launch starts cleanly on SongBuddy Cloud.
- **"Local network access is blocked"**: allow Nearby devices via **Open App Settings → Permissions → Nearby devices → Allow**, then tap **Test Connection** again. (If the app was freshly granted, restarting it or tapping Save & Connect reloads with access.) If SongBuddy Cloud is reachable, the app uses it automatically while the permission is blocked.
- **Phone cannot connect to my own server**: `server.py` binds `127.0.0.1` by default — start it with `HOST=0.0.0.0`, confirm the phone and PC are on the same Wi-Fi network, allow inbound TCP 8000 in the firewall, and allow the Nearby devices prompt in the app. You do not need a local server for normal use: a fresh install uses SongBuddy Cloud.
- **App shows "isn't responding" on first launch in the emulator**: the first WebView frame is slow on software-GPU emulators. Tap **Wait** (or let the dialog clear once the UI appears); the app recovers and loads normally.
- **A track is skipped with "Could not play this track — skipping to the next one..."**: the hosted backend's `/api/stream` currently answers 502 for some videos, so playback relies on the YouTube IFrame; when a video cannot play on either transport the app advances automatically. Three failures in a row stop playback with a message — pick another track or check your connection.
- **Plain HTTP backend fails with a mixed-content error**: keep `server.androidScheme` at `http` in `mobile/capacitor.config.json` and re-run `npx cap sync android` before rebuilding.
- **Gradle asks for a newer Java**: set `JAVA_HOME` to JDK 21 before running `gradlew.bat`.
- **Build fails resolving SDK 37**: install Android SDK Platform 37 (or the `android-37.0` package) through Android Studio's SDK Manager.
- **"App not installed" when updating a phone build**: the debug APK is signed with the workspace debug keystore. If the installed copy was signed with a different key, uninstall it once (`adb uninstall com.songbuddy.app` or Settings → Apps → SongBuddy → Uninstall) and install the new APK.
