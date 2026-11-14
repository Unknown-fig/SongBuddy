# 🎵 SongBuddy Studio — Cross-Platform App Guide

Welcome to the converted **SongBuddy Full Working App** workspace! 
The web interface has been converted into a unified cross-platform application supporting both **Desktop (Windows/Mac/Linux via Electron)** and **Mobile (Android via Capacitor)** from a single codebase.

---

## 🚀 Quick Start

### 1. Run the Desktop App
To launch the native desktop application with custom titlebar, system tray, and taskbar controls:
```bash
npm run desktop
```
> **Note**: Electron will automatically detect if your Python streaming server (`server.py`) is already running on port 8000. If not, it will automatically spawn it in the background and terminate it cleanly when you close the app.

Alternatively, to run both the server and desktop app in development mode:
```bash
npm run dev
```

---

### 2. Run / Build the Android Mobile App
The native Android studio project has already been generated in the `android/` directory!

#### To open in Android Studio:
```bash
npm run mobile:open
```
Inside Android Studio:
1. Click **Run 'app'** (Green play button) to launch directly on your connected Android phone or Android Emulator.
2. Or go to **Build > Build Bundle(s) / APK(s) > Build APK(s)** to generate the installable `.apk` file!

#### Whenever you update UI files in `public/`:
```bash
npm run mobile:sync
```
This instantly syncs all changes into `android/app/src/main/assets/public`.

---

## ✨ Native App Enhancements

### 🖥️ Desktop (Electron)
- **Custom Frameless Titlebar**: Sleek draggable header matching SongBuddy's dark theme with animated song ticker and native minimize, maximize, and close buttons.
- **Windows Taskbar Thumbnail Controls**: Hover over SongBuddy in your Windows taskbar to see Previous, Play/Pause, and Next buttons directly in the preview thumbnail.
- **System Tray Integration**: Minimize to tray with quick menu for play/pause, next track, and app restore.
- **Hardware Media Keys**: Responds to hardware media keys on your keyboard (`MediaPlayPause`, `MediaNextTrack`, `MediaPreviousTrack`).
- **Native OS Notifications**: Displays song title, artist, and album art notification when a new track starts.
- **Background Audio**: Audio continues playing smoothly when minimized.

### 📱 Android Mobile (Capacitor)
- **Native Hardware Back Button**:
  - If lyrics or drawer is open: smoothly closes the overlay.
  - If on search or library: returns to home.
  - If on home: prompts double-tap to cleanly exit.
- **Safe-Area Insets**: Automatically adapts to camera notches, pinholes, and modern gesture navigation bars.
- **Lock Screen & Notification Media Controls**: Integrated MediaSession API allows lock screen playback control.
- **Backend Connection Switcher**: Tap the server icon in the top bar to connect to your local PC IP (e.g. `http://192.168.1.X:8000`), Android Emulator (`http://10.0.2.2:8000`), or a remote cloud server with real-time latency ping testing.

---

## 📁 Project Architecture

```
SB_App_DEV/
├── android/                 # Native Android Studio / Gradle project
│   ├── app/src/main/assets/ # Synced web app assets
│   └── AndroidManifest.xml  # Configured with audio & network permissions
├── electron/                # Electron Desktop Main & Preload scripts
│   ├── main.js              # Native window, tray, shortcuts & server manager
│   └── preload.js           # Secure IPC bridge for renderer
├── public/                  # Unified Frontend Web / App
│   ├── api-config.js        # Cross-platform API resolver & device bridge
│   ├── app.js               # Audio driver, lyrics & state manager
│   ├── index.html           # Desktop titlebar & connection switcher UI
│   └── styles.css           # Safe-area & desktop titlebar styles
├── server.py                # Python streaming backend (yt-dlp + audio engine)
├── capacitor.config.json    # Capacitor configuration
├── package.json             # NPM scripts & cross-platform dependencies
└── requirements.txt         # Python dependencies
```
