# SongBuddy Mobile App (Android)

SongBuddy ships as an installable Android app: a Capacitor 9.2.1 native shell around the complete `public/` web client. The full site experience is in the app — Editorial Light theme, player, search, lyrics, Automix queue, Wrapped, Social Jukebox, library, playlists — and it talks to the Python `server.py` backend over HTTP.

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

The app bundles the frontend locally, so API calls go to whichever SongBuddy server URL is configured in the app (stored in `localStorage` as `songbuddy_api_url`).

| Where the app runs | Backend URL | How to start the backend |
|---|---|---|
| Android Emulator (default) | `http://10.0.2.2:8000` | `python server.py` on the host machine |
| Android Emulator (if `10.0.2.2` does not answer) | `http://127.0.0.1:8000` after `adb reverse tcp:8000 tcp:8000` | `python server.py` on the host machine |
| Phone on the same Wi-Fi | `http://<your-pc-lan-ip>:8000` | `$env:HOST="0.0.0.0"; python server.py`, then allow TCP port 8000 through Windows Firewall |
| Remote / hosted | `https://your-deployment.example` | Deploy `server.py` or use the hosted Vercel deployment |

To change the server inside the app: tap the **user avatar → Server Connection**, edit the URL (or use a preset), tap **Test Connection** (hits `/api/health`, 6 second timeout), then **Save & Connect**.

- On Android the only quick preset is **Android Emulator** (`http://10.0.2.2:8000`). The web/Electron build keeps **Local (127.0.0.1)**, **Android Emulator**, and **Current Origin**.
- A scheme-less URL such as `192.168.1.20:8000` is normalized to `http://192.168.1.20:8000`; only `http://` and `https://` URLs are accepted.
- **Save & Connect** stores the URL and reloads the WebView on Android so every view refetches from the new backend. On web/Electron it updates the URL and shows a toast without reloading.
- On first launch, if no server answers at the default URL and nothing has been saved yet, the Server Connection dialog opens automatically with the error. If a saved server later becomes unreachable, a toast points to the same menu.

### Android 17 Local Network Protection (Nearby devices)

With `targetSdk 37`, Android 17 enforces the runtime permission `android.permission.ACCESS_LOCAL_NETWORK`, shown to users as **Nearby devices** ("Allow SongBuddy to find, connect to, and determine the relative position of nearby devices?"). It is declared in `AndroidManifest.xml` and bridged by `LocalNetworkPlugin`, which reports `{ granted, required }` and opens the app's system settings page. On Android 16 and older the plugin reports `granted: true, required: false` and never prompts.

- **When it prompts**: the app asks for the permission only when the target server is a local-network address — `10.0.0.0/8` (includes the emulator default `10.0.2.2`), `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`, `0.0.0.0`, IPv6 ULA/link-local, `.local` / `.lan` / `.home.arpa`, or single-label hostnames. Loopback (`127.x.x.x`, `localhost`, `::1`) and public hosts do not prompt at startup. If a public-looking hostname fails the connection test, the app retries once with a permission prompt in case the name resolves onto the LAN.
- **Grant**: at startup the app reloads the WebView once after a successful prompt (guarded by `sessionStorage.sb_lnp_reloaded`) so the initial data fetches run with permission. **Save & Connect** also reloads; **Test Connection** continues in place.
- **Deny**: the Server Connection modal shows "Local network access is blocked…" with an **Open App Settings** button that lands on Android's App info screen. Re-enable under **Permissions → Nearby devices → Allow**, then tap **Test Connection** again.

### Networking details

- `server.androidScheme` is set to `http` in `mobile/capacitor.config.json`, so the WebView origin is `http://localhost` rather than `https://localhost`. This avoids WebView mixed-content blocking of plain `http://` LAN fetches.
- `server.cleartext: true` plus `res/xml/network_security_config.xml` permits plain HTTP backends; `android.allowMixedContent: true` is kept as an extra safety net.
- `server.py` sends `Access-Control-Allow-Origin` (default `*`), and `/api/stream` supports range requests, so the audio element streams directly.

## Update the app

```powershell
# 1. Edit files in public/ (and bump sw.js CACHE_NAME + ?v= query versions for cached assets)
# 2. Sync web assets and Capacitor config into the Android project
cd mobile
npm run sync      # npx cap sync android
# 3. Rebuild
cd android
.\gradlew.bat assembleDebug
```

`npx cap sync` rewrites `mobile/android/app/src/main/assets/public` (gitignored) and regenerates `capacitor.settings.gradle` / `capacitor.build.gradle` from installed plugins.

## Native behavior and branding

- **Theme**: locked to Editorial Light — paper `#f6f1e6`, ink `#0b0b12`, accent `#e11d48`, acid `#c8f536`.
- **Launcher icon**: ink tile with the acid note (adaptive icon with a monochrome layer for themed icons; legacy squircle and round PNGs for older launchers).
- **Launch splash**: the launch theme `AppTheme.NoActionBarLaunch` extends `Theme.SplashScreen.IconBackground` (needed for the icon background colour to map on Android 12+). On Android 12+ the system splash shows the paper `#F6F1E6` background with the ink disc and acid note icon, no spinner, then hands off to `AppTheme.NoActionBar`. `SplashScreen.launchShowDuration` is 600 ms with `launchAutoHide: true`. The serif wordmark and coral kicker are **not** shown on Android 12+; the generated `splash.png` lockup drawables (port/land density buckets) are legacy assets not rendered by the Android 12+ system splash.
- **Status bar**: paper `#f6f1e6` with dark icons.
- **Back button**: closes lyrics / Server Connection / queue drawer first, returns to Home from other views, then double-tap exits ("Press back again to exit").
- **Safe areas**: `html.is-capacitor body` respects notch and gesture-bar insets.
- **Playback**: YouTube IFrame when available, with automatic fallback to the backend `/api/stream` endpoint on stall or IFrame error.
- **Cold start on the test emulator**: on a software-GPU Android 17 emulator (SwiftShader), the system splash is visible for roughly 2.5 s, followed by blank paper until the WebView paints its first frame about 14–15 s after launch. The input dispatcher can raise one "SongBuddy isn't responding" dialog around the 10 s mark while the WebView main thread finishes its first frame; it clears on its own when the frame lands. Hardware-accelerated devices should start much faster (not exercised on physical hardware in this pass).

Regenerate icons and splash screens after changing the palette or wordmark:

```powershell
python mobile\scripts\generate_brand_assets.py
```

The script extracts the note silhouette from `public/assets/icons/icon-512.png`, requires Pillow, and rewrites the 26 PNGs under `mobile/android/app/src/main/res` (15 launcher PNGs + 11 splash drawables).

## Verified behavior

Checked in this workspace on 2026-12-27:

- **Build**: `node --check public/api-config.js` passes; `npx cap sync android` and `gradlew.bat assembleDebug` (JDK 21, AGP 9.4.1) build `app-debug.apk` successfully; `aapt2 dump permissions` reports `android.permission.INTERNET` and `android.permission.ACCESS_LOCAL_NETWORK`.
- **Emulator QA** (AVD `songbuddy_test`, Android 17 / API 37, WebView 145.0.7632.218; host `python server.py` on `127.0.0.1:8000` reached through `adb reverse tcp:8000 tcp:8000`):
  - Local-network permission grant: fresh install → system Nearby devices prompt → Allow → `LocalNetwork.check` returns `{granted:true,required:true}` → one startup reload → `/api/health` 200 and backend-driven Now Playing renders.
  - Local-network permission denial: fresh app data → prompt → Don't allow → Server Connection modal shows the blocked message and **Open App Settings** → button opens App info → Permissions → **Nearby devices** (not allowed) → Allow → back in the app, **Test Connection** re-checks `{granted:true,required:true}` and attempts the request.
  - Server config: on this AVD `http://10.0.2.2:8000` does not answer (see Troubleshooting); entering `http://127.0.0.1:8000` and tapping **Test Connection** returned "Connected! Latency: 293ms (Status: Healthy)", and **Save & Connect** reloaded the app, fetched `/api/trending` (200), and rendered Now Playing.
  - Playback: YouTube IFrame played from the UI (`/api/lyrics` and `/api/radio` 200, progress advancing); the backend fallback was invoked directly and streamed `/api/stream?id=...` (HTTP 206) into the audio element with no playback error.
  - Search: opened search from the top bar ("blinding lights") → `/api/search?q=Blinding%20lights&limit=20` 200, 20 results rendered, tapping play started the track.
  - Back button: single back on Home shows the "Press back again to exit" toast; double back finishes the activity.
  - Persistence: relaunching restored the saved `http://127.0.0.1:8000` URL and the paused Now Playing track, with no Server Connection modal.
  - Splash: screen recording confirms the Android 12+ splash is paper + ink disc + acid note, with no wordmark.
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

- **"No server answered" on the emulator**: make sure `python server.py` is running on the host and `GET http://127.0.0.1:8000/api/health` returns 200 on the host. The emulator normally reaches the host via `10.0.2.2`; if that address is refused or returns 503 on your AVD (observed with emulator 37.2.12.0 / virtio-wifi in this workspace), run `adb reverse tcp:8000 tcp:8000` and save `http://127.0.0.1:8000` in the app. Loopback needs no Nearby devices permission.
- **"Local network access is blocked"**: allow Nearby devices via **Open App Settings → Permissions → Nearby devices → Allow**, then tap **Test Connection** again. (If the app was freshly granted, restarting it or tapping Save & Connect reloads with access.)
- **Phone cannot connect**: `server.py` binds `127.0.0.1` by default — start it with `HOST=0.0.0.0`, confirm the phone and PC are on the same Wi-Fi network, allow inbound TCP 8000 in the firewall, and allow the Nearby devices prompt in the app.
- **App shows "isn't responding" on first launch in the emulator**: the first WebView frame is slow on software-GPU emulators. Tap **Wait** (or let the dialog clear once the UI appears); the app recovers and loads normally.
- **A track fails with "Could not load this stream"**: the backend could not extract that video via yt-dlp (HTTP 502); pick another track.
- **Plain HTTP backend fails with a mixed-content error**: keep `server.androidScheme` at `http` in `mobile/capacitor.config.json` and re-run `npx cap sync android` before rebuilding.
- **Gradle asks for a newer Java**: set `JAVA_HOME` to JDK 21 before running `gradlew.bat`.
- **Build fails resolving SDK 37**: install Android SDK Platform 37 (or the `android-37.0` package) through Android Studio's SDK Manager.
