# SongBuddy Production Deployment Guide

This document provides complete instructions for deploying SongBuddy in a hardened, containerized, production environment with TLS/HTTPS, automated health checks, reverse proxy routing, and structured logging.


## Production Architecture Overview

```text
       Internet Traffic (Clients / Browsers / AI Agents)
                            │
                      HTTPS (Port 443)
                            ▼
     ┌─────────────────────────────────────────────────┐
     │              Nginx Reverse Proxy                │
     │  - TLSv1.2 / TLSv1.3 Termination (Let's Encrypt) │
     │  - Rate Limiting Zone (15 req/s with burst)     │
     │  - Gzip Compression for static assets           │
     │  - HTTP 206 Partial Content Range Proxy         │
     │  - Defense-in-depth Security Response Headers   │
     └──────────────────────┬──────────────────────────┘
                            │
               HTTP (Internal Docker Network)
                            ▼
     ┌─────────────────────────────────────────────────┐
     │            SongBuddy Application                │
     │  - Python 3.11-slim Container (Non-root user)   │
     │  - Advanced Multi-Tier Rate Limiter & Ban Guard │
     │  - Argon2 Password Hashing & JWT Auth           │
     │  - In-Memory Stream Buffer (0 Disk Overhead)    │
     │  - Built-in Healthcheck (/api/health)           │
     └─────────────────────────────────────────────────┘
```


## Option 1: Docker Compose with Nginx (Recommended)

This is the standard, zero-downtime deployment method.

### 1. Prerequisites

- Linux Server (Ubuntu 22.04 LTS / Debian 12 / RHEL 9 recommended)
- [Docker](https://docs.docker.com/engine/install/) (v24+) & [Docker Compose](https://docs.docker.com/compose/install/) (v2.20+)
- Domain Name pointed to your server's public IP (A/AAAA records)

### 2. Clone and Configure

```bash
git clone https://github.com/<your-username>/SongBuddy.git
cd SongBuddy

# Generate a strong 32-character secret key
python3 -c "import secrets; print(secrets.token_urlsafe(32))"

# Create production .env file
cp .env.example .env
```

Edit `.env` to set production values:

```ini
ENVIRONMENT=production
SECRET_KEY="<YOUR_GENERATED_SECRET_KEY>"
HOST=0.0.0.0
PORT=8000
LOG_LEVEL=INFO
LOG_FORMAT=json
```

### 3. Launch Services

```bash
docker compose -f docker-compose.prod.yml up -d --build
```

Verify containers are healthy:

```bash
docker compose -f docker-compose.prod.yml ps
```


## Option 2: Native Linux Host Deployment with Systemd

For bare-metal or single-VM deployments without Docker.

### 1. Install System Dependencies

```bash
sudo apt update && sudo apt install -y python3-pip python3-venv ffmpeg curl
```

### 2. Create Service User & Virtualenv

```bash
sudo useradd -r -s /bin/false -d /opt/songbuddy songbuddy
sudo mkdir -p /opt/songbuddy /opt/songbuddy/downloads
sudo chown -R songbuddy:songbuddy /opt/songbuddy

cd /opt/songbuddy
sudo -u songbuddy python3 -m venv venv
sudo -u songbuddy /opt/songbuddy/venv/bin/pip install -r requirements.txt
```

### 3. Install Systemd Service Unit

Create `/etc/systemd/system/songbuddy.service`:

```ini
[Unit]
Description=SongBuddy Streaming Audio Service
After=network.target

[Service]
Type=simple
User=songbuddy
Group=songbuddy
WorkingDirectory=/opt/songbuddy
EnvironmentFile=/opt/songbuddy/.env
ExecStart=/opt/songbuddy/venv/bin/python server.py
Restart=always
RestartSec=5s
LimitNOFILE=65535

# Security sandbox
ProtectSystem=full
ProtectHome=true
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

Enable and start the service:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now songbuddy
sudo systemctl status songbuddy
```


## Option 3: Deploy to Vercel (Serverless Cloud)

SongBuddy is configured for **Vercel** with a hybrid edge static frontend and Python serverless API architecture.

### Architecture on Vercel
- Frontend is served globally via Vercel's Edge CDN directly from [`public/`](public/) with instant loading and 0ms cold start.
- Backend API is handled by Python Serverless Functions in [`api/index.py`](api/index.py) via [`vercel.json`](vercel.json).
- Audio streaming optimization: in serverless environments, `/api/stream` issues an `HTTP 307 Temporary Redirect` to YouTube/Google's CDN audio bitstream, allowing browsers to stream full-length tracks with HTTP Range seeking while completely bypassing Vercel's 10-second serverless execution limits.

### Method A: Deploy via GitHub (Recommended)

1. Push the repository to GitHub:
   ```bash
   git remote add origin https://github.com/<your-username>/songbuddy.git
   git branch -M main
   git push -u origin main
   ```
2. Import the repository into Vercel:
   - Go to [vercel.com/new](https://vercel.com/new).
   - Select your **`songbuddy`** repository and click **Import**.
   - Under **Environment Variables**, optionally add:
     - `SECRET_KEY`: High-entropy 32-character token
     - `SPOTIPY_CLIENT_ID`: (Optional) Spotify Client ID
     - `SPOTIPY_CLIENT_SECRET`: (Optional) Spotify Client Secret
3. Run the initial deployment:
   - Click **Deploy**. Vercel will build and assign your live production URL (e.g. `https://songbuddy.vercel.app`).

### Method B: Deploy via Vercel CLI

1. Authenticate with Vercel CLI in your terminal:
   ```bash
   npx vercel login
   ```
2. Deploy a preview build:
   ```bash
   npx vercel
   ```
3. Deploy to production:
   ```bash
   npx vercel --prod
   ```

### Persistent User Storage & Authentication on Vercel

Serverless functions on Vercel are ephemeral and recycle containers regularly. To guarantee that user registrations (`/api/auth/register`) persist across cold starts:

1. Provision Vercel KV storage:
   - In your Vercel project dashboard, navigate to the **Storage** tab.
   - Click **Create Database** -> Select **KV** (Serverless Redis powered by Upstash).
   - Click **Connect Project** to link it to your `songbuddy` project.
   - *SongBuddy automatically detects `KV_REST_API_URL` and `KV_REST_API_TOKEN` and persists registered accounts across all global edge instances!*

2. Configure the JWT secret:
   - `SECRET_KEY` is configured as a production secret in Vercel (`vercel env add SECRET_KEY production`).
   - If missing, SongBuddy derives a stable deployment key rather than an ephemeral random token, preventing random user session logouts.

3. Demo account behavior (all environments):
   - No demo account is created by default, in any environment, and there is no default password.
   - To seed the `dave` demo user, set **both** `ENABLE_DEMO_ACCOUNT=true` and a non-empty `DEMO_ACCOUNT_PASSWORD`. If the flag is set without a password, seeding is skipped and a warning is logged.
   - Existing persisted users are never deleted; disabling the flag only stops seeding new demo users.

4. Private API authentication:
   - Every private API route requires a valid Bearer JWT in all environments (development, test, production, Vercel). There is no `REQUIRE_AUTH` toggle, guest fallback, or test-mode bypass.
   - Public catalog, search, playback, recommendation, feedback, and feature-gated party/share routes remain anonymous as before.

5. OpenSubsonic credentials:
   - OpenSubsonic has no default username, password, or API key. Set `SUBSONIC_USER` and `SUBSONIC_PASSWORD` (and/or `SUBSONIC_API_KEY`) explicitly.
   - When no `SUBSONIC_*` values are configured, every authenticated `/rest/*` request is rejected with an authentication error while the public extension-discovery endpoint keeps working.

6. Background job queue on Vercel:
   - `JOB_QUEUE_BACKEND=auto` selects the Upstash/Vercel KV REST backend whenever `VERCEL` is set. Reuse the KV database created above (`KV_REST_API_URL` / `KV_REST_API_TOKEN`, or `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`).
   - Serverless functions cannot run a background thread, so schedule a minute-by-minute request to `GET` (or `POST`) `https://<your-app>/api/jobs/process` with header `Authorization: Bearer <CRON_SECRET>` (set `CRON_SECRET` to a random value of at least 32 characters). Vercel Cron sends this header automatically when the `CRON_SECRET` environment variable exists; external schedulers such as cron-job.org, GitHub Actions, or Upstash QStash work the same way. `X-Operator-Secret: $OPERATOR_SECRET` is also accepted for this endpoint.
   - Do not use the `sqlite` backend on Vercel: the serverless filesystem is ephemeral, so queued jobs would disappear between invocations.


## SSL / TLS Certificate Setup with Let's Encrypt

To obtain a free, auto-renewing SSL certificate with Certbot:

```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d yourdomain.com -d www.yourdomain.com
```

Certbot automatically handles certificate generation and sets up renewal cron timers.


## Environment Variables Reference

| Variable | Default | Description |
|---|---|---|
| `ENVIRONMENT` | `development` | Set to `production` for production mode. |
| `SECRET_KEY` | *(auto-generated)* | Cryptographic key for JWT token signing. |
| `HOST` | `127.0.0.1` | Network binding interface. Use `127.0.0.1` for local, `0.0.0.0` in containers. |
| `PORT` | `8000` | HTTP listening port. |
| `USE_SSL` | `false` | Enable built-in TLS on the Python server socket. |
| `SSL_CERT_PATH` | `server-cert.pem` | Path to public SSL certificate file. |
| `SSL_KEY_PATH` | `server-key.pem` | Path to private SSL certificate key. |
| `ENABLE_DEMO_ACCOUNT` | `false` | Opt-in demo account seeding (requires `DEMO_ACCOUNT_PASSWORD`). |
| `DEMO_ACCOUNT_PASSWORD` | *(empty)* | Explicit password for the seeded `dave` demo user; no default exists. |
| `SUBSONIC_USER` | *(empty)* | Explicit OpenSubsonic gateway username; no default exists. |
| `SUBSONIC_PASSWORD` | *(empty)* | Explicit OpenSubsonic gateway password; no default exists. |
| `SUBSONIC_API_KEY` | *(empty)* | Optional explicit OpenSubsonic API key; no default exists. |
| `CORS_ORIGIN` | `*` | Allowed CORS origin (e.g. `https://yourdomain.com`). |
| `LOG_LEVEL` | `INFO` | Logging verbosity (`DEBUG`, `INFO`, `WARNING`, `ERROR`). |
| `LOG_FORMAT` | `text` | Log format (`text` or `json` for Datadog/ELK/CloudWatch). |
| `SPOTIPY_CLIENT_ID` | `None` | Spotify Developer Client ID (optional). |
| `SPOTIPY_CLIENT_SECRET` | `None` | Spotify Developer Client Secret (optional). |
| `DOWNLOAD_DIR` | `./downloads` | Directory where offline MP3s are exported. |
| `YOUTUBE_COOKIES` | `None` | Raw Netscape cookie format string to authenticate with YouTube on cloud IPs. |
| `YOUTUBE_COOKIES_B64` | `None` | Base64-encoded Netscape cookie string (prevents newline/tab mangling). |
| `YOUTUBE_PROXY` | `None` | HTTP/HTTPS residential/datacenter proxy URL for YouTube extraction. |
| `JOB_QUEUE_BACKEND` | `auto` | `auto`, `sqlite`, or `upstash`. `auto` uses SQLite locally/Docker and Upstash on Vercel. |
| `JOB_QUEUE_DB_PATH` | `./job_queue.db` | SQLite queue file (Docker image sets `/app/data/job_queue.db` on the `songbuddy_data` volume). |
| `JOB_MAX_ATTEMPTS` | `3` | Attempts per job before it is logged as failed. |
| `JOB_RETRY_BASE_SECONDS` | `30` | First retry backoff delay (doubles per attempt). |
| `JOB_RETRY_MAX_SECONDS` | `3600` | Maximum retry backoff delay. |
| `JOB_LEASE_SECONDS` | `300` | Lease duration for a running job; expired leases are reclaimed safely. |
| `JOB_DEDUPE_WINDOW_SECONDS` | `600` | Window after completion during which duplicate submissions are rejected. |
| `JOB_LOCAL_WORKER` | *(auto)* | Blank enables the local worker for SQLite only; `true`/`false` overrides. |
| `JOB_WORKER_POLL_SECONDS` | `2` | Local worker idle poll interval. |
| `JOB_WORKER_BATCH` / `JOB_PROCESS_BATCH` | `5` | Jobs processed per local worker cycle / per `/api/jobs/process` call. |
| `CRON_SECRET` | *(empty)* | At least 32 chars; Bearer secret for `/api/jobs/process`. |
| `KV_REST_API_URL` / `KV_REST_API_TOKEN` | *(empty)* | Upstash/Vercel KV REST credentials used by the `upstash` queue backend. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_FROM` | *(empty / 587)* | SMTP settings for the `email.send` job handler. |
| `SMTP_USE_TLS` / `SMTP_USE_SSL` | `true` / `false` | STARTTLS (port 587) or implicit TLS (port 465) for SMTP. |
| `AI_API_KEY`, `AI_API_BASE_URL`, `AI_MODEL` | *(empty)* / `https://api.openai.com/v1` / `gpt-4o-mini` | OpenAI-compatible chat completions settings for the `ai.generate` handler. |


### Configuring YouTube Cookies for Vercel / Cloud Datacenters

YouTube blocks unauthenticated requests from commercial cloud datacenter IP ranges (AWS Lambda on Vercel, GCP, Azure) with *"Sign in to confirm you're not a bot"*. To enable live YouTube stream resolution on Vercel:

1. Export cookies from a browser:
   - Open Chrome, Brave, or Firefox and go to [youtube.com](https://www.youtube.com).
   - Use the open-source extension **"Get cookies.txt LOCALLY"** or **"Cookie-Editor"** to export cookies for `youtube.com` in **Netscape HTTP Cookie format**.
2. Encode the cookie file as base64:
   - In terminal:
     ```bash
     # Linux / macOS:
     base64 -w 0 cookies.txt
     
     # Windows PowerShell:
     [Convert]::ToBase64String([IO.File]::ReadAllBytes("cookies.txt"))
     ```
3. Add the cookie variable to Vercel:
   - Go to your Vercel Project -> **Settings** -> **Environment Variables**.
   - Add variable name: `YOUTUBE_COOKIES_B64` (paste the base64 string), or `YOUTUBE_COOKIES` (paste the raw cookies).
   - Select targets: **Production**, **Preview**, **Development**.
   - Save and redeploy!


## Observability & Health Monitoring

SongBuddy exposes a minimal public liveness endpoint at `/api/health`:

```bash
curl -f http://localhost:8000/api/health
```

Sample JSON response:

```json
{
  "status": "healthy",
  "demo_account_enabled": false
}
```

The public payload intentionally excludes uptime, memory/CPU, cache stats, rate
limiter data, auth backend details, cookie health, environment, and version.

Use `/api/health` for:
- Docker `HEALTHCHECK`
- Kubernetes `livenessProbe` and `readinessProbe`
- AWS ALB / Cloudflare Health Monitors
- Prometheus Blackbox Exporter or Uptime Kuma

Detailed diagnostics and cookie controls are operator-only. Set
`OPERATOR_SECRET` to a random value of at least 32 characters (for example,
`python -c "import secrets; print(secrets.token_urlsafe(32))"`); if it is unset
or shorter than 32 characters, all operator requests are denied. Send it in the
`X-Operator-Secret` header:

```bash
# Detailed metrics (uptime, memory/CPU, cache, environment, version)
curl -f -H "X-Operator-Secret: $OPERATOR_SECRET" \
  http://localhost:8000/api/health/detailed

# Cookie pool health and expiry diagnostics
curl -f -H "X-Operator-Secret: $OPERATOR_SECRET" \
  http://localhost:8000/api/health/cookies

# Manual cookie session rotation
curl -f -X POST -H "X-Operator-Secret: $OPERATOR_SECRET" \
  http://localhost:8000/api/cookies/rotate

# Persistent failed background jobs (last 30 days, newest first, no payloads)
curl -f -H "X-Operator-Secret: $OPERATOR_SECRET" \
  "http://localhost:8000/api/jobs/failed?limit=50"
```

Bearer JWTs are not accepted for these operator routes, and
`X-Operator-Secret` is deliberately not a CORS-allowed header because these are
server-to-operator controls.

## Background Job Queue

Slow work runs asynchronously with persistent retries, an operator-visible
failed-job log, duplicate-submission protection, and a UI status pill in the top
bar (polling `/api/jobs/summary` every 15 seconds).

### Backends

| Deployment | Backend | Processing |
|---|---|---|
| Local / Docker / systemd | `sqlite` (`JOB_QUEUE_DB_PATH`, default `./job_queue.db`) | In-process worker thread starts with `server.py` (`JOB_LOCAL_WORKER` override). Docker persists `/app/data/job_queue.db` on the `songbuddy_data` volume. |
| Vercel serverless | `upstash` (Vercel KV / Upstash REST via `KV_REST_API_URL` + `KV_REST_API_TOKEN`) | Schedule `GET`/`POST /api/jobs/process` with `Authorization: Bearer $CRON_SECRET` (or `X-Operator-Secret`). |

### API

| Endpoint | Auth | Purpose |
|---|---|---|
| `GET /api/jobs/summary` | Public | Aggregate counts only (`status`, `backend`, `queued`, `running`, `retrying`, `completed`, `failed`, `active`, `updated_at`) for the UI indicator. |
| `GET /api/jobs/<job_id>` | Bearer JWT (owner only) | Job status and result; other users' jobs return 404. |
| `POST /api/import/playlist` | Bearer JWT | Validates the URL and enqueues a `playlist.import` job, returning HTTP 202 with `job_id`, `status`, `duplicate`, `status_url`, and `summary_url`. Duplicate active/recently completed submissions return the existing job (`duplicate: true`). |
| `GET`/`POST /api/jobs/process` | `X-Operator-Secret` or `Authorization: Bearer $CRON_SECRET` (min 32 chars) | Claims and processes up to `limit` (1–20, default `JOB_PROCESS_BATCH`) due jobs and returns a report plus queue summary. JWTs are rejected with 403. |
| `GET /api/jobs/failed` | `X-Operator-Secret` | Operator-only failed-job log (`limit` 1–200, default 50), newest first, excluding payloads and owner ids. |

Retries use exponential backoff (`JOB_RETRY_BASE_SECONDS`, capped by
`JOB_RETRY_MAX_SECONDS`). Permanent errors (invalid input, bad credentials,
malformed documents) fail immediately; transient errors retry until
`JOB_MAX_ATTEMPTS` is exhausted. A running job holds a lease; expired leases are
reclaimed without allowing a stale worker to overwrite the newer result.
Failed jobs can be resubmitted immediately (dedupe does not block them).

### Built-in job handlers

| Type | Payload | Notes |
|---|---|---|
| `playlist.import` | `{"url": "https://open.spotify.com/..."}` | Used by `POST /api/import/playlist`; only allow-listed Spotify/YouTube/Apple Music hosts. |
| `email.send` | `{"to", "subject", "body", "html"?, "reply_to"?}` | SMTP via `SMTP_*` env vars (STARTTLS by default, `SMTP_USE_SSL=true` for port 465). |
| `pdf.parse` | `{"pdf_base64", "max_pages"?, "max_chars"?, "password"?}` | Uses `pypdf`; returns `pages`, `extracted_pages`, `text`, `truncated`. Max 10 MB PDF, 500 pages, 500k chars. |
| `ai.generate` | `{"prompt", "system"?, "messages"?, "model"?, "max_tokens"?, "temperature"?, "json_mode"?}` | OpenAI-compatible `/chat/completions` via `AI_API_KEY`, `AI_API_BASE_URL`, `AI_MODEL`. |

### Scheduling the processor

```bash
# Any external scheduler (cron-job.org, GitHub Actions, QStash, systemd timer):
curl -f -H "Authorization: Bearer $CRON_SECRET" \
  "https://your-domain.example/api/jobs/process?limit=5"
```

Vercel Cron automatically sends `Authorization: Bearer $CRON_SECRET` when a
`CRON_SECRET` environment variable is configured. Cron frequency limits depend
on the Vercel plan (Hobby plans allow only daily crons), so an external
minute-level scheduler is recommended on Hobby.


## Testing Before Deployment

Always run the test suite prior to deploying new releases:

```bash
# Run complete test suite with coverage
pytest --cov=. --cov-report=term-missing

# Run code style and syntax checks
flake8 . --exclude=.venv,downloads
```