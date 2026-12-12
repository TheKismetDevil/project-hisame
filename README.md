# hisame-live-collector

English | [简体中文](./README.zh-CN.md)

A **24×7 standalone Bilibili live-room collector** built on **Node.js 24 ESM**, `@laplace.live/chat-sdk@1.0.1`, `@laplace.live/ws@8.2.0`, and WBI-authenticated `getDanmuInfo` (pre-configured for **不怜水Hisame**, room `1907445415`). Features crash-safe automatic cookie renewal, dual-WebSocket active-active capture, and automatic post-stream GitHub Pull Request submission.

---

## 1. 5-Minute Quick Start (for New Contributors)

> [!TIP]
> **[`.env.example`](./.env.example) already pre-fills the production room and upstream target**: `ROOM_ID=1907445415`, `STREAMER_UID=3707022289668908`, `GITHUB_UPSTREAM_REPO=TheKismetDevil/project-hisame-assets`, and `GITHUB_BASE_BRANCH=main`. **New users only need to set a unique node ID, import a Bilibili alt-account cookie, and optionally add their GitHub Fork + PAT.**

### Prerequisites Checklist

- **Host & Runtime**: A Linux VPS (recommended for 24×7 uptime) or local Windows / macOS machine with **Git** and **Node.js >= 24 LTS** (`node -v`), or **Docker + Docker Compose**.
- **Bilibili Cookie (Recommended)**: A **Bilibili alt-account** browser cookie header (anonymous mode masks viewer UIDs; an alt account is only used for read-only stream monitoring).
- **GitHub Account (Optional, for crowdsourced PRs)**: Needed only if you want sealed sessions automatically submitted to [`TheKismetDevil/project-hisame-assets`](https://github.com/TheKismetDevil/project-hisame-assets). Skip Step 1 if you only want local files.

### Step 1: Fork the Data Repo & Create a Classic PAT (Skip for Local-Only Capture)

1. Open [`TheKismetDevil/project-hisame-assets`](https://github.com/TheKismetDevil/project-hisame-assets) and click **Fork** to create `<your-github-username>/project-hisame-assets`.
2. In GitHub `Settings -> Developer settings -> Personal access tokens -> Tokens (classic) -> Generate new token (classic)`:
   - Expand `repo` and check **ONLY `public_repo`** (do **not** check the parent `repo` box so private repositories remain untouched).
   - > **Why Classic PAT instead of Fine-grained PAT?** GitHub's Fine-grained PATs cannot open cross-fork pull requests against another user's public upstream repository (the PR creation call fails with `HTTP 403`). A Classic PAT with only `public_repo` allows committing to your public fork and opening PRs to the public upstream repo.
3. Copy the token and keep it strictly in your local `.env` (`.gitignore` already excludes `.env`; **never commit real tokens to Git**).

### Step 2: Clone & Install Dependencies

```bash
git clone https://github.com/TheKismetDevil/project-hisame.git hisame-collector
cd hisame-collector
npm ci --omit=dev
mkdir -p data credentials
chmod 700 credentials
cp .env.example .env
```

> If running via **Linux Docker Compose**, match directory ownership to the container's `node` user (`1000:1000`):
> ```bash
> sudo chown -R 1000:1000 data credentials
> ```

### Step 3: Edit `.env` (Only These Fields Need Changing)

Leave `ROOM_ID`, `STREAMER_UID`, `GITHUB_UPSTREAM_REPO`, and `GITHUB_BASE_BRANCH` at their pre-filled defaults, and update only:

```env
# 1. Unique node tag: lowercase [a-z0-9][a-z0-9_-]{1,31} (distinct per VPS/node)
RECORDER_ID=my-vps-node

# 2. Recommended: connect 2 disjoint WS clusters concurrently with packet dedup
WS_DUAL_ACTIVE=true

# 3. Optional local admin write token (leave empty to allow read-only GET /health only)
HTTP_ADMIN_TOKEN=

# 4. Auto-submit sealed captures via PR (keep GITHUB_PR_ENABLED=false for local-only storage)
GITHUB_PR_ENABLED=true
GITHUB_FORK_REPO=<your-github-username>/project-hisame-assets
GITHUB_TOKEN=<your_classic_public_repo_pat>
```

> **Docker Compose note**: [`docker-compose.yml`](./docker-compose.yml) mounts `./data` -> `/app/data` and `./credentials` -> `/app/credentials`, and the container runs with `WORKDIR /app`. Keep the default relative paths `DATA_DIR=./data` and `CREDENTIALS_FILE=./credentials/credentials.json` in `.env` so both host commands (such as `import-credentials.mjs` in Step 4) and the Docker container write to the same directories. If you customize `CREDENTIALS_FILE` to a container-only path like `/app/credentials/credentials.json`, pass `--out ./credentials/credentials.json` when running `import-credentials.mjs` on the host.

### Step 4: Import Your Bilibili Alt-Account Cookie

1. Sign into your **Bilibili alt account** in an incognito browser window, open any live room, and press `F12 -> Network` to copy the full `Cookie:` request header (must include `SESSDATA`, `bili_jct`, `DedeUserID`, `buvid3`).
2. *(Optional, enables automatic daily cookie renewal)* Run `localStorage.getItem("ac_time_value")` in `F12 -> Console` and copy the value.
3. Import via stdin (avoids leaking cookies into shell history) and verify immediately:

```bash
node src/import-credentials.mjs --stdin --ac-time-value "<OPTIONAL_AC_TIME_VALUE>" --verify <<'EOF'
SESSDATA=...; bili_jct=...; DedeUserID=...; buvid3=...
EOF
```

### Step 5: Start & Verify

Pick one launch method:

- **Option A — Linux VPS with PM2 (Recommended for 24×7)**:
  ```bash
  npm install -g pm2
  pm2 install pm2-logrotate
  pm2 start ecosystem.config.cjs
  pm2 save
  pm2 startup systemd   # Run the sudo env PATH=... command printed by pm2 startup
  ```
- **Option B — Docker Compose**:
  ```bash
  docker compose up -d --build
  docker compose logs -f
  ```
- **Option C — Windows / Local Foreground**:
  ```bash
  npm start
  ```

#### Quick Health Verification

```bash
pm2 status                              # PM2: verify status is online
pm2 logs hisame-collector --lines 50    # Inspect structured JSON logs
curl -sS http://127.0.0.1:19074/health  # Local loopback health check (-sS surfaces errors)
```

Confirm you see:
1. `"Bilibili startup auth verified."` (`auth_mode: "cookie"`), `"Started local loopback health/admin HTTP server."`, and `"WebSocket room welcome accepted."` in logs.
2. `/health` returns JSON with `"status": "ok"` and `"ws_connected": true` (plus `ws.secondary` connected when `WS_DUAL_ACTIVE=true`).

---

## 2. Daily Operations Cheat Sheet

- **Upgrade & restart**:
  ```bash
  git pull --ff-only && npm ci --omit=dev && pm2 restart hisame-collector
  ```
- **Zero-downtime cookie reload**: Re-run `node src/import-credentials.mjs ... --verify`; the collector auto-reloads `credentials.json` within `CRED_WATCH_INTERVAL_SEC` (default `60s`), or reload immediately on Linux via `pm2 sendSignal SIGHUP hisame-collector` (or HTTP Admin API below).
- **Manual PR retry / offline lossless replay**:
  ```bash
  npm run submit-pr -- --session ./data/sessions/2026-12/20261203-2100
  npm run replay -- --session ./data/sessions/2026-12/20261203-2100
  ```
- **Built-in resilience**:
  - **600s end-of-stream grace window (`END_GRACE_SEC=600`)**: Uses official `live_time_sec` to seamlessly resume drops vs. cleanly split back-to-back streams.
  - **Crash-safe offline ledger**: Pre/post-stream chat and all offline paid events (`sc`/`guard`/`gift`) persist in `data/state/room_<id>_<rec>/offline_ledger.jsonl` across restarts.
  - **Exclusive directory lock & faulty-node cooldown**: `DATA_DIR/.collector.lock` prevents double-writing; short-lived or silent WS hosts automatically enter exponential cooldown (`5m -> 15m -> 30m`) while preferring healthy disjoint clusters.

---

<details>
<summary>🧪 Testing, Admin HTTP API & Diagnostics (Test on Any Live Room / Unit Tests / TCP Probe)</summary>

### A. Quick Temporary Test on Any Live Streamer's Room (Zero Code Changes)

Verify the full capture and sealing flow against any currently-live Bilibili room before Hisame goes live:

1. **Prepare isolated config & directory**:
   ```bash
   cd hisame-collector
   cp .env.example .env
   mkdir -p credentials data-test
   # On Linux Docker, match container UID/GID (node = 1000:1000):
   sudo chown -R 1000:1000 credentials data-test
   ```
2. **Edit `.env` for temporary test mode**:
   ```env
   ROOM_ID=21452505                 # Replace with any currently-live room ID
   STREAMER_UID=auto                # Locks automatically to whoever owns ROOM_ID
   RECORDER_ID=vps-test             # Node tag for testing
   DATA_DIR=./data-test             # Isolated from production ./data
   CREDENTIALS_FILE=./credentials/credentials.json
   POLL_INTERVAL_SEC=30
   GITHUB_PR_ENABLED=false          # NEVER open PRs to Hisame data repo during test!
   SEAL_ON_EXIT=true                # Immediately gzips & seals session_meta.json on Ctrl+C / stop
   ALLOW_ANONYMOUS_FALLBACK=false   # Recommended false (set true only for anonymous WS smoke tests)
   ```
   > Notice: Even if you ever point `DATA_DIR` at the main repo later, the Python archive pipeline (`pipeline/lib/self_capture.py`) strictly filters out any capture whose `room_id != 1907445415` or `streamer_uid != 3707022289668908`.
3. **Import alt-account cookies** (if not already done in Step 4 above).
4. **Start the test run**:
   - Directly with Node 24: `npm start`
   - With Docker Compose ([`docker-compose.yml`](./docker-compose.yml) mounts `./data:/app/data` and `./credentials:/app/credentials`; use a separate test folder with `DATA_DIR=./data` and `CREDENTIALS_FILE=./credentials/credentials.json`, or update the Compose volume mount to `./data-test:/app/data`): `docker compose up -d --build && docker compose logs -f`
5. **Verify healthy capture output**:
   - Logs confirm `"Bilibili startup auth verified."`, `"[TEST MODE] STREAMER_UID=auto locked onto room streamer."`, `"Started new live capture session."`, and `"WebSocket room welcome accepted."`.
   - Inspect `data-test/sessions/YYYY-MM/YYYYMMDD-HHMM/` (`raw_events.jsonl`, `laplace_events.jsonl` with `is_anon: false` and positive `uid`, `online_series.jsonl`, `session_meta.json`) and `data-test/health.json`.
   - Press `Ctrl+C` (or `docker compose stop`) to auto-seal `.jsonl.gz` files and `seal_manifest`.
6. **Switch back to production**: Restore `ROOM_ID=1907445415`, `STREAMER_UID=3707022289668908`, `RECORDER_ID=<your-node-id>`, `DATA_DIR=./data`, `SEAL_ON_EXIT=false`, `GITHUB_PR_ENABLED=true`, and delete `data-test/`.

> [!WARNING]
> **Running a separate test directory alongside production on the same VPS**:
> 1. Change `HTTP_PORT=19075` (or `HTTP_API_ENABLED=false`) in the test `.env` to avoid colliding with production port `19074` (`EADDRINUSE`).
> 2. Keep a separate `DATA_DIR` so it never contends for production `.collector.lock`.
> 3. **Never share `ac_time_value` with production**: If copying `credentials.json` into a test folder, strip `ac_time_value` and `pending_confirm` and set `COOKIE_CHECK_INTERVAL_HOURS=168` so the test instance cannot refresh/invalidate the production `SESSDATA` (or use a second alt account / `ALLOW_ANONYMOUS_FALLBACK=true`).

---

### B. Unit & Integration Test Suite

```bash
npm test
```

---

### C. Local Loopback Admin HTTP API

[`AdminHttpServer`](./src/admin-http.mjs) binds **strictly to loopback** (`127.0.0.1` by default; non-loopback `HTTP_HOST` refuses to start).

- **Local read-only health check** (no secrets exposed):
  ```bash
  curl -sS http://127.0.0.1:19074/health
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
- **Other authenticated admin routes**: `POST /admin/reload-credentials`, `POST /admin/reconnect`, `POST /admin/check-cookie`.

---

### D. WebSocket Routing & Host TCP Probe Diagnostics

- **Optional `.env` variables** (see [`.env.example`](./.env.example)):
  - `WS_PREFERRED_HOSTS` / `WS_AVOID_HOSTS`: Comma-separated soft host substring preferences/avoidance (never pins unhealthy nodes in cooldown).
  - `WS_DIAGNOSTIC_LOG_SEC=60`: Emits periodic event-loop `p99/max`, `fsync` duration, frame counts, and heartbeat RTT summaries during LIVE sessions (`0` disables).
  - `WS_DUAL_ACTIVE=false`: Set `true` to connect two disjoint WS clusters concurrently and deduplicate within `WS_DUAL_DEDUP_WINDOW_MS=30000`.
- **Read-only host TCP + CPU/IOwait probe** ([`scripts/watch-ws-tcp.sh`](./scripts/watch-ws-tcp.sh)):
  ```bash
  cd /path/to/hisame-collector
  nohup bash scripts/watch-ws-tcp.sh > /tmp/tcp_probe.err 2>&1 &
  # Or run for a bounded duration:
  # nohup timeout 6h bash scripts/watch-ws-tcp.sh > /tmp/tcp_probe.err 2>&1 &
  ```
  Writes kernel `recv_q`, `send_q`, `rtt_ms`, `rto_ms`, `retrans`, `lastrcv_ms` and 10s host `iowait_pct`/`steal_pct` to `./data/diagnostics/tcp_probe.jsonl` (`20 MB × 3` rotation). Check or stop with `pgrep -af watch-ws-tcp.sh` / `pkill -f watch-ws-tcp.sh`.

</details>

<details>
<summary>🛠️ Maintainer-Only Guide (Two-Repo Bootstrap, Branch Protection, Same-Repo Mode & Windows Sync)</summary>

### 1. Two-Repo Architecture & Bootstrap

Keep **this code repository (`TheKismetDevil/project-hisame`, initialized from `collector/`)** separate from the **public crowdsourced data repository (`TheKismetDevil/project-hisame-assets`, initialized from [`data-repo-template/`](./data-repo-template))**:
- **Code repo (`project-hisame`)**: Holds `src/`, `Dockerfile`, `docker-compose.yml`, `ecosystem.config.cjs`, `package.json`, `package-lock.json`, `test/`, `.env.example`. `credentials/`, `data/`, and `.env` are strictly gitignored. Maintain a single `main` branch (`git pull --ff-only && npm ci --omit=dev && pm2 restart hisame-collector` on VPS).
- **Data repo (`project-hisame-assets`)**: Holds ONLY normalized gzipped bundles under `captures/YYYY-MM/YYYYMMDD-HHMM/<recorder_id>/` plus [`.github/workflows/validate-pr.yml`](./data-repo-template/.github/workflows/validate-pr.yml) and [`scripts/validate-pr.mjs`](./data-repo-template/scripts/validate-pr.mjs). Separating repos prevents binary/stream history bloat and keeps CI path whitelists minimal.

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

### 2. Branch Protection for `TheKismetDevil/project-hisame-assets` (`main`)

In GitHub `Settings -> Branches` (or `Rules -> Rulesets`), enable for `main`:
1. **Require a pull request before merging**.
2. **Require status checks to pass**: Select **`validate`** (`.github/workflows/validate-pr.yml` uses `pull_request_target` with `contents: read` only and loads validator code from `base.sha` to verify PR `head.sha`).
3. **Require review from Code Owners** (optional, recommended): Protect `/.github/` and `/scripts/` via `.github/CODEOWNERS`.
4. Enable **Automatically delete head branches** under `Settings -> General -> Pull Requests`.

---

### 3. Maintainer Same-Repo PR Mode vs. Contributor Fork PR Mode

[src/pr-submitter.mjs](./src/pr-submitter.mjs) creates an atomic single commit via GitHub Git Data API (`blobs -> tree -> commit -> non-force fast-forward PATCH`) on branch `capture/<session_dir>-<recorder_id>` targeting `GITHUB_BASE_BRANCH=main` (never `raw_events.jsonl`, credentials, or `force: true`; idempotent retries skip identical commits; foreign modifications outside the capture prefix raise `PrBranchConflictError`).

- **Maintainer same-repo mode**: Set `GITHUB_UPSTREAM_REPO` and `GITHUB_FORK_REPO` both to `TheKismetDevil/project-hisame-assets` with a **Fine-grained PAT** scoped to that repo (`Contents: Read and write`, `Pull requests: Read and write`).
- **Contributor fork mode**: Contributors run against their own fork using a **Classic PAT with ONLY `public_repo`** (Fine-grained PATs fail with `HTTP 403` on cross-account upstream PRs); the collector syncs `<fork>@main` via `/merge-upstream` (`PrForkConflictError` on conflict), commits to `<fork>:capture/...`, and opens a cross-repo PR to `TheKismetDevil/project-hisame-assets@main` for maintainer review & merge.

---

### 4. Pulling Captures Locally on Windows (Main Archive Pipeline)

Inside your main archive repository root (`<path-to-archive-repo>`):

1. Enable `self_capture` in `pipeline/config.yaml`:
   ```yaml
   self_capture:
     enabled: true
     root_dir: media_cache/self_capture
     auto_git_pull: true
     git_proxy: null                    # Optional proxy, e.g. http://127.0.0.1:<proxy-port>
     trusted_recorders: ["vps-main"]
     allow_ccu_backfill: false
   ```
2. One-time clone:
   ```powershell
   .\collector\pull.ps1 -RemoteUrl https://github.com/TheKismetDevil/project-hisame-assets.git
   # Optional local HTTP proxy:
   # .\collector\pull.ps1 -RemoteUrl https://github.com/TheKismetDevil/project-hisame-assets.git -Proxy http://127.0.0.1:<proxy-port>
   ```
3. During normal incremental updates, `python pipeline/update.py` automatically runs `git -C media_cache/self_capture pull --ff-only` before `01_sync_sessions.py` -> `02_fetch_danmu.py` -> `02b_reconcile_danmu.py`.
4. Direct single-VPS rsync fallback (before setting up GitHub PRs):
   ```powershell
   .\collector\pull.ps1 -SshHost user@vps -RemoteDataDir /opt/hisame-collector/data
   ```

</details>
