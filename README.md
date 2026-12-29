# SongBuddy
> **Real-Time Streaming Audio Client & Model Context Protocol (MCP) Engine**

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Python 3.10+](https://img.shields.io/badge/python-3.10+-blue.svg)](https://www.python.org/downloads/)
[![CI / Tests](https://img.shields.io/badge/tests-15%20passed-brightgreen.svg)](.github/workflows/ci.yml)
[![Docker Ready](https://img.shields.io/badge/docker-ready-blue.svg)](Dockerfile)
[![FFmpeg Required](https://img.shields.io/badge/dependency-FFmpeg-red.svg)](https://ffmpeg.org/download.html)

SongBuddy is a streaming-first audio application modeled after the modern Spotify user experience. It uses upstream content delivery infrastructure (YouTube Music's CDN & InnerTube API) for real-time in-memory audio buffering with **zero local disk overhead** during playback.

The repository also includes the companion **spot-extractor** CLI and Model Context Protocol (MCP) Server for automated Spotify metadata inspection and offline tagging to a designated downloads directory.

## Preview

![SongBuddy Web Client Dashboard](assets/dashboard.png)

<p align="center">
  <em>High-fidelity glassmorphism interface with real-time playback, trending charts, and synchronized karaoke lyrics via LRCLIB.</em>
</p>

<details>
  <summary><b>View Synchronized Lyrics Interface</b></summary>

  ![SongBuddy Synchronized Lyrics](assets/lyrics.png)
</details>

## Key Features

- In-memory audio streaming delivers Pipes high-fidelity Opus (~160 kbps) and AAC (~128 kbps) audio streams directly into browser memory with HTTP 206 Partial Content (Range requests) via lightweight `yt-dlp` stream resolution.
- Clean audio pipeline resolves Pure audio bitstreams are resolved and proxied on the fly without heavy video container rendering or unnecessary client-side player overhead.
- Security hardening includes Equipped with Argon2 password hashing, signed JWT sessions, Pydantic input sanitization, multi-tier sliding-window rate limiting, and an `/api/health` observability endpoint.
- Deployment includes Production-ready with non-root `Dockerfile`, `docker-compose.prod.yml`, automated health checks, and Nginx reverse proxy configurations.
- Continuous automix radio queues Starts an infinite radio queue from any seed track using YouTube Music's `RDAMVM` algorithmic endpoint (25–50 acoustically coherent tracks per batch).
- Synchronized lyrics integrate Integrated with the LRCLIB API to display synchronized, auto-scrolling lyrics where clicking any lyric line jumps playback directly to that timestamp.
- Frontend interface provides High-fidelity dark/light theme, emerald accents, animated equalizer indicators, responsive queue drawer, and quick play grids.
- Vanilla web architecture uses Built with pure HTML5, modern CSS, and modular JavaScript, served directly by the Python server without requiring Node.js, npm, or bundler build steps.
- Operating system media session syncs Bridges playback state, cover art, and transport controls to OS media overlays, lock screen controls, and keyboard media keys.
- Extractor tool suite includes Exposes `inspect_spotify_url` and `download_spotify_track` tools to AI agents (Cursor, Claude Desktop, Antigravity).

## System Architecture

```text
┌─────────────────────────────────────────────────────────────┐
│                      SongBuddy Web Client                   │
│  - Modern Glassmorphism Theme & Zero-Build Vanilla Stack    │
│  - Persistent Scrubber, Queue Drawer & Mini-Player          │
│  - Real-time Synchronized Scrolling Lyrics (LRCLIB)         │
└──────────────────────────────┬──────────────────────────────┘
                               │
               HTTP Requests (Range Audio & REST)
                               ▼
┌─────────────────────────────────────────────────────────────┐
│                   SongBuddy Streaming Engine                │
│  - In-Memory Stream Proxy with HTTP 206 Byte-Ranges         │
│  - Advanced Multi-Tier Rate Limiter & Ban Guard             │
│  - Argon2 Password Security & JWT Token Authentication      │
│  - Direct AAC/Opus CDN Resolver with LRU Caching            │
│  - Observability & Metrics Endpoint (/api/health)           │
└──────────────────────────────┬──────────────────────────────┘
                               │
                Companion Agent Server (Stdio)
                               ▼
┌─────────────────────────────────────────────────────────────┐
│                 spot-extractor MCP Server                   │
│  - inspect_spotify_url: Canonical metadata inspection       │
│  - download_spotify_track: ID3 tagging & high-res artwork   │
└─────────────────────────────────────────────────────────────┘
```

## Quickstart

### Docker Quickstart

#### **Local Development**

```bash
# Start with live reload
docker-compose up

# Access at http://localhost:8000
```

#### **Production Deployment**

```bash
# Configure environment
cp .env.example .env

# Start production stack with Nginx reverse proxy
docker-compose -f docker-compose.prod.yml up -d

# View logs
docker-compose -f docker-compose.prod.yml logs -f
```

#### **Deploy to Vercel (Serverless Cloud)**

```bash
npx vercel --prod
```

See [`DEPLOYMENT.md`](DEPLOYMENT.md) for complete Docker, Vercel, and systemd deployment guides.

### Local Python Setup

#### 1. Prerequisites & Installation

- **Python 3.10+**
- **[FFmpeg](https://ffmpeg.org/download.html)** installed and available on your system `PATH` (required by `spot-extractor` for stream conversion to MP3 and embedded metadata tagging).
- Static assets are served directly without Node.js or npm build steps. No Node.js, Vite, or npm build required, static assets are served directly by the Python backend.

Clone the repository and install dependencies:

```bash
pip install -r requirements.txt
```

*(Optional: Set up environment configuration)*

```bash
# Linux / macOS / PowerShell:
cp .env.example .env

# Windows Command Prompt (cmd.exe):
copy .env.example .env
```

#### 2. Launch the SongBuddy Streaming App

Run the streaming server:

```bash
python server.py
```

Open your browser at **[http://127.0.0.1:8000/](http://127.0.0.1:8000/)**.

- Select any trending track or search for an artist. Click on any trending track or search for any song/artist.
- Use Automix Radio to generate a continuous queue matching tempo and genre. Tap **"Start Automix Radio"** to generate a continuous 50-song queue matching the track's tempo and genre.
- Open synchronized lyrics in the player panel or press L. Tap the **Lyrics** button in the bottom player bar or press `L` to view real-time scrolling karaoke lyrics.
- Keyboard shortcuts include Space (Play/Pause), Ctrl+Right (Next), Ctrl+Left (Previous), L (Lyrics), Q (Queue). `Space` (Play/Pause), `Ctrl+Right` (Next), `Ctrl+Left` (Previous), `L` (Lyrics), `Q` (Queue).

### Android App

The whole web client also ships as an installable Android app in [`mobile/`](mobile/) (Capacitor 9.2.1 wrapper around `public/`), locked to the Editorial Light theme. Version 1.3 (`versionCode 4`) opens on the Home page first, keeps the Editorial Light palette (letterhead masthead, 2-column quick grid, compact Wrapped hero, white ink-bordered mini-player, labelled four-button dock, full-width account sheet, one unified search drawer, Home-first back button) and points at the hosted SongBuddy Cloud backend (`https://songbuddy-swart.vercel.app`) by default, so a fresh install searches, plays, and builds its queue on a phone with no server setup; a built-in catalog of 101 verified YouTube tracks keeps Top Charts, search fallbacks, and Auto Playlist alive if the backend is unreachable. v1.2's upgrade fixes remain: native shells unregister any leftover PWA service worker and clear its caches, the worker (`songbuddy-app-v31`) purges old caches and reloads stale pages once, a dead saved loopback/emulator URL is dropped after the hosted fallback, and mobile search paints built-in matches instantly while retrying the hosted backend. Release signing and verification live in [`release/README.md`](release/README.md): pinned release contracts per channel (`android-play` AAB upload key with a separate Google Play App Signing key record, `android-direct` release-key APK, `android-test` test-key APK, reserved `ios-appstore`), pinned toolchain/dependencies (`release/toolchain.lock.json`), credential-free unsigned builds, protected ephemeral signing with expected-fingerprint and debug-certificate rejection, exact-artifact SHA-256 receipts, re-verification, `prepare`-only gates, pending-submission handoff without rebuild, upgrade lineage checks, and a manual `main`-only GitHub Actions workflow. Real signing keys are not provisioned yet (`UNPROVISIONED`), and nothing is uploaded or published by the pipeline. To use your own `server.py` instead, save `http://<your-computer-lan-ip>:8000` in **Server Connection** (or `http://10.0.2.2:8000` on the Android emulator, or `http://127.0.0.1:8000` after `adb reverse tcp:8000 tcp:8000` if `10.0.2.2` is unreachable); if the saved server cannot be reached, the app falls back to SongBuddy Cloud for that session. On Android 17 the app requests the Nearby devices (`ACCESS_LOCAL_NETWORK`) permission only when connecting to a local-network server. Build steps, server setup, verification notes, and troubleshooting are in [`README_APP.md`](README_APP.md).

## Spot-Extractor CLI & MCP Server

### Standalone CLI

To inspect or download a Spotify track/playlist with ID3 tags:

```bash
python main.py "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT"
```

### Model Context Protocol (MCP) Server

SongBuddy provides an MCP server compatible with Claude Desktop, Cursor, and Antigravity.

#### Tool Configuration

Add this entry to your client configuration file (e.g. `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "songbuddy-extractor": {
      "command": "python",
      "args": [
        "/absolute/path/to/SongBuddy/mcp_server.py"
      ],
      "env": {
        "SPOTIPY_CLIENT_ID": "your_spotify_client_id_here",
        "SPOTIPY_CLIENT_SECRET": "your_spotify_client_secret_here",
        "DOWNLOAD_DIR": "./downloads"
      }
    }
  }
}
```

#### Available MCP Tools

- `inspect_spotify_url(spotify_url: str)`: Returns canonical title, artists, album, duration, ISRC, and cover artwork without downloading.
- `download_spotify_track(spotify_url: str, custom_output_dir: str)`: Resolves stream, converts to MP3, and embeds ID3 tags and album art into the output directory.

## Backend REST Endpoints

| Endpoint | Method | Description | Auth Required |
|---|---|---|---|
| `/` | `GET` | Serves the SongBuddy web application. | No |
| `/api/health` | `GET` | Minimal liveness payload (`status` and `demo_account_enabled` only). | No |
| `/api/health/detailed` | `GET` | System metrics, uptime, cache, and environment observability. | Operator (`X-Operator-Secret`) |
| `/api/health/cookies` | `GET` | Cookie pool health, rotation, and expiry diagnostics. | Operator (`X-Operator-Secret`) |
| `/api/cookies/rotate` | `POST` | Manually rotates the active YouTube cookie session. | Operator (`X-Operator-Secret`) |
| `/api/trending` | `GET` | Featured and top chart tracks for discovery. | No |
| `/api/search?q=<query>` | `GET` | Fast flat-extracted search results with sanitization. | Configurable |
| `/api/stream?id=<videoId>` | `GET` | Direct in-memory byte-range streaming proxy (HTTP 206). | Configurable |
| `/api/radio?id=<videoId>` | `GET` | 25–50 YouTube Music Automix recommendations. | Configurable |
| `/api/lyrics?track=...` | `GET` | Synchronized `.lrc` and plain text lyrics from LRCLIB. | Configurable |
| `/api/auth/register` | `POST` | User registration with Argon2 password hashing. | No |
| `/api/auth/login` | `POST` | User authentication returning signed JWT token. | No |
| `/api/auth/logout` | `POST` | Revokes active JWT token session. | Yes (Bearer) |

Operator endpoints require the `X-Operator-Secret` header matching the
`OPERATOR_SECRET` environment variable (minimum 32 characters). Bearer JWTs are
not accepted for these routes, and the header is intentionally excluded from
CORS allow-lists. Missing, mismatched, unset, or too-short secrets all return
the same JSON `403` response.

## Testing

Run automated tests:

```bash
# Install dev dependencies
pip install -r requirements-dev.txt

# Run tests with coverage
pytest -v --cov

# Run linting
flake8 --exclude=.venv,downloads
```

## Known Limitations

- Stream resolution relies on yt-dlp. Stream resolution depends on `yt-dlp`. If YouTube or YouTube Music updates their player algorithms or response schemas, audio extraction may temporarily degrade until `yt-dlp` is updated (`pip install -U yt-dlp`).
- Tracks may be subject to regional restrictions based on server IP. Certain tracks, official music videos, or regional releases may be geo-restricted depending on the server/host's public IP address.
- Lyrics sync uses the crowdsourced LRCLIB database. Real-time synchronized lyrics are powered by the crowdsourced [LRCLIB](https://lrclib.net/) database. Obscure, indie, or newly released songs may have unsynced lyrics or no lyrics available.
- Spotify metadata queries follow standard API rate quotas. Metadata resolution via `spot-extractor` requires Spotify Developer credentials and is subject to standard Spotify Web API rate limits.

## License & Disclaimer

Distributed under the **MIT License**. See [`LICENSE`](LICENSE) for more information. For full production guidelines, review [`DEPLOYMENT.md`](DEPLOYMENT.md).

SongBuddy is an open-source educational implementation demonstrating real-time in-memory streaming pipelines, decoupled UI architecture, and the Model Context Protocol. For the streaming web client, audio bitstreams are piped directly into volatile browser memory without persistent disk caching. Offline MP3 downloads and ID3 metadata tagging are handled explicitly and exclusively by the optional `spot-extractor` utility when initiated by the user.
