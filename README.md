# hisame-live-collector

English | [简体中文](./README.zh-CN.md)

24×7 standalone Bilibili live-room collector built on Node.js 24 ESM, `@laplace.live/chat-sdk`, WBI-authenticated `getDanmuInfo`, and crash-safe Bilibili cookie auto-renewal.

---

## 1. Repository Architecture (Two Separate GitHub Repos)

Keep **this code repository (`TheKismetDevil/project-hisame`, initialized from `collector/`)** separate from your **public crowdsourced data repository (`TheKismetDevil/project-hisame-assets`)**:

- **Repo 1 — Collector Code Repo** (`https://github.com/TheKismetDevil/project-hisame`): Private or public code repo storing `src/`, `Dockerfile`, `docker-compose.yml`, `ecosystem.config.cjs`, `package.json`, `package-lock.json`, `test/`, `.env.example`. Deploy this to any Linux VPS with `git pull && pm2 restart hisame-collector` (or `docker compose up -d --build`).
- **Repo 2 — Public Data-Capture Repo** (`https://github.com/TheKismetDevil/project-hisame-assets`, initialized from [`data-repo-template/`](./data-repo-template)): Stores ONLY normalized, gzipped capture bundles under `captures/YYYY-MM/YYYYMMDD-HHMM/<recorder_id>/` plus GitHub Actions PR validation (`.github/workflows/validate-pr.yml`).
  - Why separate? Keeping code and captured streams separate keeps collector clones small, keeps CI path whitelists simple (`captures/...` only), isolates DMCA/archive data history from software history, and lets community contributors fork/PR capture bundles without touching deployment code.

### Quick Initialization of Both Repos

```bash
# 1) Push collector/ as its own code repository:
cd collector
git init -b main
git add .
git commit -m "feat: initial hisame-live-collector"
git remote add origin https://github.com/TheKismetDevil/project-hisame.git
git push -u origin main

# 2) Push data-repo-template/ as the separate public data repository:
cd data-repo-template
git init -b main
git add .
git commit -m "chore: initialize crowdsourced capture repository template"
git remote add origin https://github.com/TheKismetDevil/project-hisame-assets.git
git push -u origin main
```

---

## 2. Quick Temporary Test on Any Live Streamer's Room (Zero Code Changes)

Want to deploy right now and verify live capture against another currently-live Bilibili room before Hisame goes live?

### Step 1: Prepare config & directories

```bash
cd collector
cp .env.example .env
mkdir -p credentials data-test
# On Linux Docker, match container UID/GID (node = 1000:1000):
sudo chown -R 1000:1000 credentials data-test
```

### Step 2: Edit `.env` for temporary test mode

Find any live Bilibili room URL (e.g. `https://live.bilibili.com/21452505`) and put these test settings in `.env`:

```env
ROOM_ID=21452505                 # Replace with the currently-live test room ID
STREAMER_UID=auto                # Locks automatically to whoever owns ROOM_ID
RECORDER_ID=vps-test             # Node tag for testing
DATA_DIR=./data-test             # Isolated from production ./data
CREDENTIALS_FILE=./credentials/credentials.json
POLL_INTERVAL_SEC=30
GITHUB_PR_ENABLED=false          # NEVER open PRs to Hisame data repo during test!
SEAL_ON_EXIT=true                # Immediately gzips & seals session_meta.json when you stop the test
ALLOW_ANONYMOUS_FALLBACK=false   # Recommended false (set true only to verify basic WS without cookies)
```

> Notice: Even if you ever forget and point `DATA_DIR` at the main repo later, the Python archive pipeline (`self_capture.py`) strictly filters out any capture whose `room_id != 1907445415` or `streamer_uid != 3707022289668908`, so test captures of another streamer can never pollute Hisame's archive.

### Step 3: Import Bilibili alt-account cookies (recommended for real unmasked UIDs)

Log in with a Bilibili alt account in your browser (incognito window recommended), open DevTools -> Application/Network, copy the `Cookie:` header (must contain `SESSDATA`, `bili_jct`, `DedeUserID`, `buvid3`), and optionally `localStorage.getItem("ac_time_value")`:

```bash
# Stdin avoids leaving secrets in shell history:
node src/import-credentials.mjs --stdin --ac-time-value "<OPTIONAL_AC_TIME_VALUE>" --verify <<'EOF'
SESSDATA=...; bili_jct=...; DedeUserID=...; buvid3=...
EOF
```

### Step 4: Start the test run (Node directly or Docker)

- **Directly with Node 24**:
  ```bash
  npm start
  ```
- **Or with Docker Compose** (note: `.env` in `docker-compose.yml` mounts `./data:/app/data`, so either set `DATA_DIR=/app/data` in `.env` inside Docker or keep `./data` clean during test and remove `./data/sessions` after test):
  ```bash
  # For Docker Compose, use container paths inside .env:
  # DATA_DIR=/app/data
  # CREDENTIALS_FILE=/app/credentials/credentials.json
  docker compose up -d --build
  docker compose logs -f
  ```

### Step 5: Verify healthy capture output

Watch the JSON logs and inspect files after 1–2 minutes of live danmu:

1. Startup logs confirm:
   - `"Bilibili startup auth verified."` (`auth_mode: "cookie"`)
   - `"[TEST MODE] STREAMER_UID=auto locked onto room streamer."`
   - `"Started new live capture session."` (`session_dir: "YYYYMMDD-HHMM"`)
   - `"Connected to Bilibili live WebSocket."`
2. Check live files under `data-test/sessions/YYYY-MM/YYYYMMDD-HHMM/`:
   - `raw_events.jsonl` — raw Bilibili WebSocket JSON lines
   - `laplace_events.jsonl` — parsed `dm` / `sticker` / `sc` / `guard` / `gift` with `is_anon: false` and positive `uid`
   - `online_series.jsonl` — minute-level `ONLINE_RANK_COUNT` / `WATCHED_CHANGE` / `heartbeat`
   - `session_meta.json` — `auth_mode: "cookie"`, `identity_stats.anon_ratio` near `0`, `title_timeline`
   - `data-test/health.json` — `"status": "ok"`, `"ws_connected": true`
3. Press `Ctrl+C` (or `docker compose stop`): with `SEAL_ON_EXIT=true`, the test session seals automatically and writes `laplace_events.jsonl.gz`, `online_series.jsonl.gz`, and `seal_manifest` into `session_meta.json`!

### Step 6: Switch back to Hisame production mode

Update `.env` back to production values:

```env
ROOM_ID=1907445415
STREAMER_UID=3707022289668908
RECORDER_ID=vps-main
DATA_DIR=/app/data               # For Docker Compose (or ./data for bare Node)
CREDENTIALS_FILE=/app/credentials/credentials.json
SEAL_ON_EXIT=false
GITHUB_PR_ENABLED=true
GITHUB_UPSTREAM_REPO=TheKismetDevil/project-hisame-assets
GITHUB_FORK_REPO=<your-github-username>/project-hisame-assets   # Maintainer may use TheKismetDevil/project-hisame-assets
GITHUB_TOKEN=<your_fine_grained_pat>   # Put ONLY in local .env (gitignored; NEVER commit real tokens!)
```

Delete the temporary `data-test/` directory (or move it aside) and run `docker compose up -d --build`.

---

## 3. Production VPS Deployment with PM2 (Recommended Lightweight Setup)

> **Platform Scope**: PM2 (`ecosystem.config.cjs`, `pm2 startup systemd`, `pm2-logrotate`, `SIGHUP`) is configured and supported for **Linux VPS** production hosts. For local **Windows** testing, run `node src/main.mjs` directly. Both Linux and Windows enforce single-writer exclusive locking via `DATA_DIR/.collector.lock` so PM2, Docker, and manual CLI invocations can never double-write the same data directory.

### 3.1 Linux VPS PM2 One-Time Setup

1. Install Node.js 24 LTS + PM2 globally (`npm install -g pm2 && pm2 install pm2-logrotate`).
2. Fork `https://github.com/TheKismetDevil/project-hisame-assets` (`<your-github-username>/project-hisame-assets`) and create your own Fine-grained PAT scoped to that fork (**Contents: Read and write**, **Pull requests: Read and write**). Maintainers may set `GITHUB_FORK_REPO=TheKismetDevil/project-hisame-assets`.
3. Clone & configure on Linux VPS:
   ```bash
   git clone https://github.com/TheKismetDevil/project-hisame.git /opt/hisame-collector
   cd /opt/hisame-collector
   npm ci --omit=dev
   mkdir -p data credentials
   chmod 700 credentials
   cp .env.example .env
   # Set production values, strong HTTP_ADMIN_TOKEN, GITHUB_PR_ENABLED=true, GITHUB_* repos & token
   node src/import-credentials.mjs --stdin --ac-time-value "<AC_TIME_VALUE>" --verify < /path/to/cookie.txt
   pm2 start ecosystem.config.cjs
   pm2 save
   pm2 startup systemd   # Run the command printed by pm2 startup
   ```

### 3.2 Zero-Downtime Cookie Hot-Reload & Local HTTP Ops Interface

`AdminHttpServer` binds **strictly to loopback** (`127.0.0.1` by default; non-loopback `HTTP_HOST` refuses to start).

- **Local read-only health check** (no secrets exposed):
  ```bash
  curl -s http://127.0.0.1:19074/health
  ```
- **Remote Cookie hot-swap via SSH tunnel** (requires `Authorization: Bearer <HTTP_ADMIN_TOKEN>`):
  ```bash
  ssh -L 19074:127.0.0.1:19074 user@vps
  curl -X POST http://127.0.0.1:19074/admin/credentials \
    -H "Authorization: Bearer $HTTP_ADMIN_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{"cookie":"SESSDATA=...; bili_jct=...; DedeUserID=...; buvid3=...","ac_time_value":"..."}'
  ```
  - Server validates via `/x/web-interface/nav`, opens a candidate WebSocket and verifies `op=8 code=0` BEFORE atomically committing `credentials.json` or closing the old connection.
  - Other authenticated admin routes: `POST /admin/reload-credentials`, `POST /admin/reconnect`, `POST /admin/check-cookie`.
  - Also reloads automatically within ~60s on `credentials.json` update (`CRED_WATCH_INTERVAL_SEC`) or immediately on `pm2 sendSignal SIGHUP hisame-collector` on Linux.

### 3.3 Manual PR Retry & Offline Raw Replay

- Manual PR retry if network dropped at stream end:
  ```bash
  npm run submit-pr -- --session ./data/sessions/2026-12/20261203-2100
  ```
- Offline re-parsing of saved `raw_events.jsonl` (including `_HEARTBEAT` and `offline_margin` envelopes):
  ```bash
  npm run replay -- --session ./data/sessions/2026-12/20261203-2100
  ```

---

## 4. Pulling Captures Locally on Windows

Inside your main archive repository root (`<path-to-archive-repo>`):

- Enable `self_capture.enabled: true` in `pipeline/config.yaml`.
- One-time clone:
  ```powershell
  .\collector\pull.ps1 -RemoteUrl https://github.com/TheKismetDevil/project-hisame-assets.git
  # Optional local HTTP proxy:
  # .\collector\pull.ps1 -RemoteUrl https://github.com/TheKismetDevil/project-hisame-assets.git -Proxy http://127.0.0.1:<proxy-port>
  ```
- During normal incremental updates, `python pipeline/update.py` automatically runs `git -C media_cache/self_capture pull --ff-only` before `01_sync_sessions.py`.
- Direct single-VPS rsync test (before setting up GitHub):
  ```powershell
  .\collector\pull.ps1 -SshHost user@vps -RemoteDataDir /opt/hisame-collector/data
  ```
