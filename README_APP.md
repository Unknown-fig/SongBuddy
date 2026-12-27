# SongBuddy Mobile App (Android)

SongBuddy ships as an installable Android app: a Capacitor 9.2.1 native shell around the complete `public/` web client. The full site experience is in the app — Editorial Light theme, player, search, lyrics, Automix queue, Wrapped, Social Jukebox, library, playlists — and it talks to the Python `server.py` backend over HTTP.

**Current release: 1.1 (versionCode 2).** A fresh install points at the hosted **SongBuddy Cloud** backend (`https://songbuddy-swart.vercel.app`) so it plays, searches, and builds its queue on a physical phone with zero server setup. A saved LAN/local server URL still takes priority, and a built-in catalog of 101 verified YouTube tracks keeps Top Charts, search fallbacks, and Auto Playlist populated whenever the backend is unreachable.

## What lives where

| Path | Role |
|---|---|
| `public/` | Web client — single source of truth; synced into the app with `cap sync` |
| `public/api-config.js` | Native bridge: backend URL resolution and persistence, status bar styling, Android back button, Server Connection modal, Android 17 local-network permission flow |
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
- On first launch with no saved URL the app uses SongBuddy Cloud and opens no dialog when it answers. If the hosted backend itself also stops answering, the Server Connection dialog opens automatically with the error.
- If a **saved** server (LAN/emulator/custom) is unreachable at startup, or Nearby devices permission is denied, the app checks SongBuddy Cloud and — when it answers — switches to it for that session, shows the toast `Your server is unreachable — using SongBuddy Cloud for now.`, and leaves the saved URL in place so the LAN server is tried again next launch. If SongBuddy Cloud does not answer either, a saved URL gets a toast and a fresh install gets the Server Connection dialog.

### Android 17 Local Network Protection (Nearby devices)

With `targetSdk 37`, Android 17 enforces the runtime permission `android.permission.ACCESS_LOCAL_NETWORK`, shown to users as **Nearby devices** ("Allow SongBuddy to find, connect to, and determine the relative position of nearby devices?"). It is declared in `AndroidManifest.xml` and bridged by `LocalNetworkPlugin`, which reports `{ granted, required }` and opens the app's system settings page. On Android 16 and older the plugin reports `granted: true, required: false` and never prompts.

- **When it prompts**: the app asks for the permission only when the target server is a local-network address — `10.0.0.0/8` (includes the emulator preset `10.0.2.2`), `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`, `0.0.0.0`, IPv6 ULA/link-local, `.local` / `.lan` / `.home.arpa`, or single-label hostnames. Loopback (`127.x.x.x`, `localhost`, `::1`) and public hosts (including the SongBuddy Cloud default) do not prompt at startup. If a public-looking saved hostname fails the connection test, the app retries once with a permission prompt in case the name resolves onto the LAN.
- **Grant**: at startup the app reloads the WebView once after a successful prompt (guarded by `sessionStorage.sb_lnp_reloaded`) so the initial data fetches run with permission. **Save & Connect** also reloads; **Test Connection** continues in place.
- **Deny**: if SongBuddy Cloud answers, the app falls back to it for the session instead of blocking; otherwise the Server Connection modal shows "Local network access is blocked…" with an **Open App Settings** button that lands on Android's App info screen. Re-enable under **Permissions → Nearby devices → Allow**, then tap **Test Connection** again.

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
  - Typed query / preset tags: searches `/api/search?q=...&limit=20` with a 12 s timeout (the hosted search endpoint can cold-start slowly); the `Enter`/`Search` key on the virtual keyboard runs immediately. Real zero-result responses keep the "No tracks found" message.
  - Backend error: shows a `Couldn't search right now` card with the current server URL, **Retry search**, and **Server settings** buttons, followed by `Popular picks while offline (not search results)` with 16 catalog tracks. It never silently replaces results with the old 4 hero slides.
  - Every row has a **+ / ✓** queue button beside the play button. `+` adds the track to the queue (the icon turns to a red check and repeats of the same ID only show an "already in the queue" toast); tapping the row or play icon plays the track and closes the drawer.
- **Auto Playlist**: `/api/radio` (7.5 s timeout) falls back to `/api/search` (6 s) and then tops up from the built-in catalog so it stays populated offline. When the backend failed and catalog picks were used, the Auto Playlist description reads `Offline picks from the built-in catalog (server unavailable)`. Empty-list auto-refill is throttled to one attempt every 9 s.
- **Playback failure handling**: a track that fails on both transports (for example the hosted `/api/stream` returning 502) is skipped after 1.2 s with a toast. Three consecutive failures stop playback with `Could not play 3 tracks in a row. Check your connection or Server Connection settings.` instead of burning through the queue. Autoplay-policy blocks (`NotAllowedError`) show `Tap play to start audio playback.` and never count as track failures.
- **Android back button** order: lyrics → mobile search drawer → Server Connection modal → queue drawer → return Home from another view → double-tap to exit (`Press back again to exit`).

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

The current release is `versionCode 2` / `versionName "1.1"` (`mobile/package.json` `1.1.0`, service worker cache `songbuddy-app-v28`, asset query `?v=78`). `applicationId` stays `com.songbuddy.app`, so a debug build signed with the same debug key installs over the previous 1.0 build via `adb install -r` and keeps app data.

`npx cap sync` rewrites `mobile/android/app/src/main/assets/public` (gitignored) and regenerates `capacitor.settings.gradle` / `capacitor.build.gradle` from installed plugins.

## Native behavior and branding

- **Theme**: locked to Editorial Light — paper `#f6f1e6`, ink `#0b0b12`, accent `#e11d48`, acid `#c8f536`.
- **Launcher icon**: ink tile with the acid note (adaptive icon with a monochrome layer for themed icons; legacy squircle and round PNGs for older launchers).
- **Launch splash**: the launch theme `AppTheme.NoActionBarLaunch` extends `Theme.SplashScreen.IconBackground` (needed for the icon background colour to map on Android 12+). On Android 12+ the system splash shows the paper `#F6F1E6` background with the ink disc and acid note icon, no spinner, then hands off to `AppTheme.NoActionBar`. `SplashScreen.launchShowDuration` is 600 ms with `launchAutoHide: true`. The serif wordmark and coral kicker are **not** shown on Android 12+; the generated `splash.png` lockup drawables (port/land density buckets) are legacy assets not rendered by the Android 12+ system splash.
- **Status bar**: paper `#f6f1e6` with dark icons.
- **Back button**: closes lyrics, then the mobile search drawer, then Server Connection, then the queue drawer, returns to Home from other views, then double-tap exits ("Press back again to exit").
- **Safe areas**: `html.is-capacitor body` respects notch and gesture-bar insets.
- **Playback**: YouTube IFrame when available, with automatic fallback to the backend `/api/stream` endpoint on stall or IFrame error, and capped auto-skip when a track cannot play on either transport.
- **Version**: `1.1` (`versionCode 2`).
- **Cold start on the test emulator**: on a software-GPU Android 17 emulator (SwiftShader), the system splash is visible for roughly 2.5 s, followed by blank paper until the WebView paints its first frame about 14–15 s after launch. The input dispatcher can raise one "SongBuddy isn't responding" dialog around the 10 s mark while the WebView main thread finishes its first frame; it clears on its own when the frame lands. Hardware-accelerated devices should start much faster (not exercised on physical hardware in this pass).

Regenerate icons and splash screens after changing the palette or wordmark:

```powershell
python mobile\scripts\generate_brand_assets.py
```

The script extracts the note silhouette from `public/assets/icons/icon-512.png`, requires Pillow, and rewrites the 26 PNGs under `mobile/android/app/src/main/res` (15 launcher PNGs + 11 splash drawables).

## Verified behavior

Checked in this workspace on 2026-12-27:

- **Build (v1.1)**: `node --check` passes for `public/app.js`, `public/api-config.js`, and `public/sw.js`; `npx cap sync android` and `gradlew.bat assembleDebug` (JDK 21) build `mobile/android/app/build/outputs/apk/debug/app-debug.apk` (6,702,623 bytes); `aapt2 dump badging` reports `package: name='com.songbuddy.app' versionCode='2' versionName='1.1'` (minSdk 26, targetSdk 37); permissions include `android.permission.INTERNET` and `android.permission.ACCESS_LOCAL_NETWORK`.
- **Emulator QA** (AVD `songbuddy_test`, Android 17 / API 37, WebView 145; default hosted SongBuddy Cloud backend):
  - Zero-setup first launch: fresh app data, no saved URL → `baseUrl = https://songbuddy-swart.vercel.app`, no Server Connection modal, `/api/trending` rendered live (8 featured tracks, 6 Top Charts rows), Editorial Light theme (`data-theme=neumorphic`). `ACCESS_LOCAL_NETWORK` stayed `granted=false` and no Nearby devices prompt appeared, because the hosted backend needs no local-network permission.
  - Mobile search, empty query: the drawer shows `Popular right now` with 24 unique rows, each with a play button and a **+** queue button; first row `Blinding Lights` / `The Weeknd` / `3:20` with a YouTube thumbnail; the clear button stays hidden and the **Trending** tag is active.
  - Mobile search, typed query: `blinding lights` → `Results for "blinding lights" (20):` in ~3.3 s, 20 rows. **+** on the first row added it to the queue (`queue.length` 1), turned the button into a red check (`aria-pressed=true`, title `In queue`) and left the drawer open. A second tap on the same button kept one entry and showed `"Blinding Lights" is already in the queue`; a second row added a second entry (`queue.length` 2). The queue drawer showed `2 tracks` manual and the Auto Playlist loaded 25 radio tracks (`2 queued • 25 auto`, "Continuous radio matching \"Way Down We Go\" vibe").
  - Tags, keyboard and empty results: the `The Weeknd` tag filled the input, activated the tag and returned 20 results in ~2.7 s; pressing Enter fired the search immediately (`defaultPrevented=true`, input blurred, status `Searching for "kaleo"...`). One cold start exceeded the old 9 s timeout and fell into the error card; **Retry search** returned `Results for "kaleo" (20):` in 445 ms, so the search timeout was raised to 12 s. A nonsense query produced `No exact matches for "…"` with the "No tracks found" message.
  - Search error card: with `/api/search` forced offline, the drawer showed `Couldn't search right now`, `Server: https://songbuddy-swart.vercel.app`, **Retry search** and **Server settings** buttons, and 16 catalog rows under `Popular picks while offline (not search results)` — none of the old 4 hero slides. Offline rows could still be queued. **Server settings** opened above the drawer (z-index 100000 vs 1100) with presets `SongBuddy Cloud` and `Android Emulator`, and closing it left the drawer open. After restoring the network, **Retry search** returned 20 results; **Clear** restored `Popular right now` with 24 rows, the **Trending** tag active and the clear button hidden.
  - Playback and queue: tapping a search result row closed the drawer, showed `Playing: The Weeknd` and played through the YouTube IFrame (`ytState=1`, progress advancing, `isPlaying=true`). Six consecutive next-track calls played through the manual queue (`Blinding Lights`, `Blinding Lights` by @TheWeeknd, `Starboy`) and then radio recommendations `Die For You (Remix)`, `Under The Influence`, `Attention` — all `ytState=1`, `isPlaying=true`, zero failures. Playback no longer stops after three or four songs.
  - Auto-skip guard: the failure counter steps 1 → 2 → 3, ignores a repeat of the same track within 2 s, schedules a skip timer at 1 and 2, advances exactly one track when the timer fires after 1.5 s, and at 3 stops with `Could not play 3 tracks in a row. Check your connection or Server Connection settings.` A simulated `NotAllowedError` showed `Tap play to start audio playback.` and did not count a failure; a `PLAYING` event reset the counter.
  - Offline trending and radio: with `/api/trending` rejecting (or returning an empty `[]` with 200), Top Charts filled with 24 catalog tracks, `trendingOffline=true`, 6 chart rows (`Blinding Lights`, `Starboy`, `Save Your Tears`, …), nothing written to the cache on failure, and mobile search labelled the list `Popular picks (offline catalog)` with 24 rows. With `/api/radio` and `/api/search` rejecting, Auto Playlist filled with 12 unique catalog tracks (seed excluded, YouTube thumbnails) in 38 ms, description `Offline picks from the built-in catalog (server unavailable)`, and an immediate refill was throttled. After restoring the network: live trending (8) and radio (25), offline flags false.
  - Saved unreachable LAN server: with `http://192.168.250.250:8000` saved and Nearby devices granted, startup switched to `https://songbuddy-swart.vercel.app` after ~4.5 s with the toast `Your server is unreachable — using SongBuddy Cloud for now.`, no modal, live trending (8), and the saved URL kept in `localStorage`. Removing the saved URL and reloading returned to the clean hosted default with no toast and no modal.
  - Back button: system back closed the open mobile search drawer and the app stayed alive.
  - Update in place: `adb install -r` over the previous build reported `Success` and kept existing app data (manual queue and radio queue intact).
- **Backend tests**: `python -m pytest tests -q` → 138 passed, 1 warning.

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

- **"No server answered"**: if you have not saved a custom URL, the app points at SongBuddy Cloud (`https://songbuddy-swart.vercel.app/api/health`). If that host is down or the phone has no internet, the built-in catalog still populates Top Charts and mobile search picks. To use a local server on the emulator, make sure `python server.py` is running and `GET http://127.0.0.1:8000/api/health` returns 200 on the host, then save `http://127.0.0.1:8000` (after `adb reverse tcp:8000 tcp:8000`) or `http://10.0.2.2:8000`. On this workspace's AVD `10.0.2.2` does not answer (emulator 37.2.12.0 / virtio-wifi), so `adb reverse` + `127.0.0.1` is the reliable route. If a saved server is unreachable at startup, the app automatically falls back to SongBuddy Cloud for the session (toast: "Your server is unreachable — using SongBuddy Cloud for now.") and tries the saved URL again on the next launch.
- **"Local network access is blocked"**: allow Nearby devices via **Open App Settings → Permissions → Nearby devices → Allow**, then tap **Test Connection** again. (If the app was freshly granted, restarting it or tapping Save & Connect reloads with access.) If SongBuddy Cloud is reachable, the app uses it automatically while the permission is blocked.
- **Phone cannot connect to my own server**: `server.py` binds `127.0.0.1` by default — start it with `HOST=0.0.0.0`, confirm the phone and PC are on the same Wi-Fi network, allow inbound TCP 8000 in the firewall, and allow the Nearby devices prompt in the app. You do not need a local server for normal use: a fresh install uses SongBuddy Cloud.
- **App shows "isn't responding" on first launch in the emulator**: the first WebView frame is slow on software-GPU emulators. Tap **Wait** (or let the dialog clear once the UI appears); the app recovers and loads normally.
- **A track is skipped with "Could not play this track — skipping to the next one..."**: the hosted backend's `/api/stream` currently answers 502 for some videos, so playback relies on the YouTube IFrame; when a video cannot play on either transport the app advances automatically. Three failures in a row stop playback with a message — pick another track or check your connection.
- **Plain HTTP backend fails with a mixed-content error**: keep `server.androidScheme` at `http` in `mobile/capacitor.config.json` and re-run `npx cap sync android` before rebuilding.
- **Gradle asks for a newer Java**: set `JAVA_HOME` to JDK 21 before running `gradlew.bat`.
- **Build fails resolving SDK 37**: install Android SDK Platform 37 (or the `android-37.0` package) through Android Studio's SDK Manager.
- **"App not installed" when updating a phone build**: the debug APK is signed with the workspace debug keystore. If the installed copy was signed with a different key, uninstall it once (`adb uninstall com.songbuddy.app` or Settings → Apps → SongBuddy → Uninstall) and install the new APK.
