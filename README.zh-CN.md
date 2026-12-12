# hisame-live-collector

[English](./README.md) | 简体中文

基于 **Node.js 24 ESM**、`@laplace.live/chat-sdk@1.0.1`、`@laplace.live/ws@8.2.0` 与 WBI 签名 `getDanmuInfo` 构建的 **24×7 B 站直播间独立实时采集服务**（默认面向 **不怜水Hisame** 直播间 `1907445415`）。支持崩溃恢复 Cookie 自动续期、双路 WebSocket 并收抗抖动、以及下播后自动发起 GitHub Pull Request 提交压缩数据包。

---

## 1. 新用户 5 分钟快速部署与启动

> [!TIP]
> **[`.env.example`](./.env.example) 已预填好正式直播间参数**：`ROOM_ID=1907445415`、`STREAMER_UID=3707022289668908`、`GITHUB_UPSTREAM_REPO=TheKismetDevil/project-hisame-assets`、`GITHUB_BASE_BRANCH=main` 均已就绪，**新用户无需查找房间号或 UID，只需按下面 5 步填入自己的节点 ID、B 站小号 Cookie 与（可选的）GitHub Fork 配置即可启动。**

### 前置准备（Checklist）

- **运行环境**：Linux VPS（推荐 24×7 托管）或本地 Windows / macOS；需安装 **Git** 与 **Node.js >= 24 LTS**（运行 `node -v` 确认），或安装 **Docker + Docker Compose**。
- **B 站账号 Cookie（强烈推荐）**：准备一个 **B 站小号** 的网页端 Cookie（匿名模式会对用户 UID 打码，不利于弹幕归档；小号仅用于只读监听弹幕）。
- **GitHub 账号（可选，用于众包自动提 PR）**：如希望下播后自动把采集包提交到公开数据仓 [`TheKismetDevil/project-hisame-assets`](https://github.com/TheKismetDevil/project-hisame-assets)，需准备 GitHub 账号；若仅本地自存，可跳过第 1 步。

### 第 1 步：Fork 数据仓并生成 GitHub Classic PAT（仅本地留存可跳过）

1. 打开 [`TheKismetDevil/project-hisame-assets`](https://github.com/TheKismetDevil/project-hisame-assets) 点击右上角 **Fork**，得到你自己的 Fork 仓库 `<your-github-username>/project-hisame-assets`。
2. 进入你的 GitHub `Settings -> Developer settings -> Personal access tokens -> Tokens (classic) -> Generate new token (classic)`：
   - 在权限树中展开 `repo`，**只勾选子项 `public_repo`**（**不要**勾选整个 `repo`，因此不会触碰你账号下的任何私有仓库）。
   - > **为什么用 Classic PAT 而不是 Fine-grained PAT？** GitHub 的 Fine-grained PAT 无法对他人名下的公开上游仓库发起跨仓 PR（会在创建 PR 时报 `HTTP 403`）；而 Classic PAT 仅勾 `public_repo` 即可安全地往你的公开 Fork 写分支并向上游公开仓提 PR。
3. 复制生成的 Token（仅本地保存在 `.env` 中，`.gitignore` 已忽略 `.env`，**切勿提交到 Git**）。

### 第 2 步：拉取代码并安装依赖

```bash
git clone https://github.com/TheKismetDevil/project-hisame.git hisame-collector
cd hisame-collector
npm ci --omit=dev
mkdir -p data credentials
chmod 700 credentials
cp .env.example .env
```

> 若计划使用 **Linux Docker Compose** 运行，还需同步把挂载目录权限匹配给容器内的 `node` 用户（`1000:1000`）：
> ```bash
> sudo chown -R 1000:1000 data credentials
> ```

### 第 3 步：修改 `.env`（仅改下面几项即可）

打开 `.env`，上面提到的目标房间、主播 UID 和上游仓地址都已预填好，**只需修改以下关键字段**：

```env
# 1. 设为你的唯一节点标识（仅限小写字母/数字/短横线/下划线，多个节点不能重名）
RECORDER_ID=my-vps-node

# 2. 推荐开启双路 WS 并收（主备不同集群线路同时接收并自动去重，晚高峰更稳）
WS_DUAL_ACTIVE=true

# 3. 本地运维 HTTP Token（可留空：保留只读 GET /health，禁用远程 POST /admin/* 写入）
HTTP_ADMIN_TOKEN=

# 4. 自动向公开数据仓提交 PR（若仅本地保存请保持 GITHUB_PR_ENABLED=false）
GITHUB_PR_ENABLED=true
GITHUB_FORK_REPO=<your-github-username>/project-hisame-assets
GITHUB_TOKEN=<your_classic_public_repo_pat>
```

> **Docker Compose 用户注意**：[`docker-compose.yml`](./docker-compose.yml) 将宿主机 `./data` 与 `./credentials` 分别挂载到容器 `/app/data` 和 `/app/credentials`，而容器工作目录本身就是 `/app`。因此 `.env` 保持默认的相对路径 `DATA_DIR=./data` 与 `CREDENTIALS_FILE=./credentials/credentials.json` 即可同时兼容宿主机命令（如第 4 步 `import-credentials.mjs`）与容器运行；若你主动将 `.env` 改成了容器绝对路径 `/app/credentials/credentials.json`，在宿主机导入 Cookie 时必须显式追加 `--out ./credentials/credentials.json`。

### 第 4 步：导入 B 站小号 Cookie

1. 用浏览器无痕窗口登录你的 **B 站小号**，打开任意 B 站直播间，按 `F12 -> Network` 刷新页面，从任意请求头中复制完整 `Cookie:` 字符串（须包含 `SESSDATA`、`bili_jct`、`DedeUserID`、`buvid3`）。
2. （可选，开启自动续期）在浏览器 `F12 -> Console` 执行 `localStorage.getItem("ac_time_value")` 复制返回值。
3. 在 `hisame-collector` 目录中通过标准输入导入并立即校验（避免令牌留在 Shell 历史记录中）：

```bash
node src/import-credentials.mjs --stdin --ac-time-value "<可选的_AC_TIME_VALUE>" --verify <<'EOF'
SESSDATA=...; bili_jct=...; DedeUserID=...; buvid3=...
EOF
```

看到校验通过输出后，凭证已原子写入 `credentials/credentials.json`。

### 第 5 步：启动并验收

任选以下一种方式启动：

- **方式 A — Linux VPS + PM2（推荐 24×7 托管）**：
  ```bash
  npm install -g pm2
  pm2 install pm2-logrotate
  pm2 start ecosystem.config.cjs
  pm2 save
  pm2 startup systemd   # 复制并执行该命令输出的 sudo env PATH=... 开机自启指令
  ```
- **方式 B — Docker Compose**：
  ```bash
  docker compose up -d --build
  docker compose logs -f
  ```
- **方式 C — Windows / 本地前台直接运行**：
  ```bash
  npm start
  ```

#### 启动后 10 秒内快速验收

```bash
pm2 status                              # PM2 用户：确认 status 为 online
pm2 logs hisame-collector --lines 50    # 查看结构化 JSON 日志
curl -sS http://127.0.0.1:19074/health  # 本地健康检查（-sS 会真实暴露连接错误）
```

确认出现以下关键信息即表示部署成功：
1. 日志中先后打印 `"Bilibili startup auth verified."`（`auth_mode: "cookie"`）、`"Started local loopback health/admin HTTP server."` 与 `"WebSocket room welcome accepted."`。
2. `/health` 返回 JSON，其中 `"status": "ok"`、`"ws_connected": true`（若开启 `WS_DUAL_ACTIVE=true`，可同时看到 `ws.address` 与 `ws.secondary.address` 已连接）。

---

## 2. 日常运维速查

- **拉取代码更新并平滑重启**：
  ```bash
  git pull --ff-only && npm ci --omit=dev && pm2 restart hisame-collector
  ```
- **免停服更换 / 续期 Cookie**：重新运行第 4 步的 `node src/import-credentials.mjs ... --verify` 覆盖 `credentials/credentials.json`，采集器会在 `CRED_WATCH_INTERVAL_SEC`（默认 `60s`）内自动热重载；在 Linux 上也可执行 `pm2 sendSignal SIGHUP hisame-collector` 立即重载（或使用下面折叠区里的 HTTP 运维接口）。
- **断网后手动补交 PR / 离线无损重放**：
  ```bash
  npm run submit-pr -- --session ./data/sessions/2026-12/20261203-2100
  npm run replay -- --session ./data/sessions/2026-12/20261203-2100
  ```
- **内置可靠性机制（无需手动干预）**：
  - **600 秒下播宽限期（`END_GRACE_SEC=600`）**：断流/重启后按官方 `live_time_sec` 判定同场恢复还是新场切分，不拆场、不丢尾。
  - **崩溃安全离线账本**：未开播与宽限态聊天/付费事件持久化在 `data/state/room_<id>_<rec>/offline_ledger.jsonl`，重连或重启后断点恢复认领。
  - **单实例互斥锁 & 故障节点冷却**：通过 `DATA_DIR/.collector.lock` 防止多进程双写同一数据目录；踩到短命或零推送 WS 节点会自动指数冷却（`5m -> 15m -> 30m`）并优先切往不同集群。

---

<details>
<summary>🧪 临时测试、运维接口与排障指南（用其他在播房间测试 / 单元测试 / TCP 探针）</summary>

### A. 零代码修改，用其他正在直播的 B 站房间做临时测试

正式守播前，可找任意正在开播的 B 站房间（如 `https://live.bilibili.com/21452505`）跑通完整采集、压缩封档流程：

1. **准备独立配置与测试目录**（切勿与正式服共用 `DATA_DIR`）：
   ```bash
   cd hisame-collector
   cp .env.example .env
   mkdir -p credentials data-test
   # 若使用 Linux Docker 运行：
   sudo chown -R 1000:1000 credentials data-test
   ```
2. **在 `.env` 中填入测试参数**：
   ```env
   ROOM_ID=21452505                 # 改为任意正在直播的测试房间号
   STREAMER_UID=auto                # 自动锁定该测试房间当前开播主播的 UID
   RECORDER_ID=vps-test             # 测试用节点标识
   DATA_DIR=./data-test             # 与正式 ./data 目录完全隔离
   CREDENTIALS_FILE=./credentials/credentials.json
   POLL_INTERVAL_SEC=30
   GITHUB_PR_ENABLED=false          # 测试时务必设为 false，禁止向数据仓发 PR
   SEAL_ON_EXIT=true                # 按 Ctrl+C / stop 退出时立刻 gzip 封场落盘
   ALLOW_ANONYMOUS_FALLBACK=false   # 建议保持 false，验证带 Cookie 真实 UID 采集
   ```
   > 说明：即使误用测试包，主归档流水线 `pipeline/lib/self_capture.py` 也会严格过滤 `room_id != 1907445415` 或 `streamer_uid != 3707022289668908` 的记录，不会污染正式归档。
3. **导入 B 站小号 Cookie**（若当前目录尚未导入，执行第 4 步 `import-credentials.mjs`）。
4. **启动测试**：
   - Node 直接运行：`npm start`
   - Docker Compose 运行（[`docker-compose.yml`](./docker-compose.yml) 默认挂载 `./data:/app/data` 与 `./credentials:/app/credentials`；建议复制一份独立测试目录后保持 `DATA_DIR=./data` 与 `CREDENTIALS_FILE=./credentials/credentials.json`，或同步修改 Compose 挂载源为 `./data-test:/app/data`）：`docker compose up -d --build && docker compose logs -f`
5. **检查采集产物**：
   - 日志应出现 `"Bilibili startup auth verified."`、`"[TEST MODE] STREAMER_UID=auto locked onto room streamer."`、`"Started new live capture session."` 与 `"WebSocket room welcome accepted."`。
   - 检查 `data-test/sessions/YYYY-MM/YYYYMMDD-HHMM/` 下的 `raw_events.jsonl`、`laplace_events.jsonl`（确认 `is_anon: false` 且 `uid` 为正整数）、`online_series.jsonl`、`session_meta.json` 以及 `data-test/health.json`。
   - 按 `Ctrl+C`（或 `docker compose stop`）后，因 `SEAL_ON_EXIT=true`，会自动生成 `.jsonl.gz` 与 `seal_manifest`。
6. **切回正式配置**：将 `.env` 改回 `ROOM_ID=1907445415`、`STREAMER_UID=3707022289668908`、`RECORDER_ID=<your-node-id>`、`DATA_DIR=./data`、`SEAL_ON_EXIT=false`、`GITHUB_PR_ENABLED=true`，并清理 `data-test/`。

> [!WARNING]
> **若在同一台已跑正式服的 VPS 上再开一个独立测试目录做压测，务必注意 3 点防撞车**：
> 1. 必须改端口：`HTTP_PORT=19075`（或 `HTTP_API_ENABLED=false`），否则会与正式服占用的 `19074` 报 `EADDRINUSE`。
> 2. 必须独立 `DATA_DIR=./data`（放在新克隆的测试目录里），避免抢占正式服的 `.collector.lock`。
> 3. **严禁与正式服共用 `ac_time_value`**：若从正式服复制 `credentials.json` 到测试目录，请务必删掉其中的 `ac_time_value` 和 `pending_confirm` 字段并设置 `COOKIE_CHECK_INTERVAL_HOURS=168`，防止测试实例触发自动续期导致正式服 `SESSDATA` 失效；或直接使用另一个小号 Cookie / 匿名模式（`ALLOW_ANONYMOUS_FALLBACK=true`）。

---

### B. 运行内置单元测试

```bash
npm test
```

覆盖凭证加解密与双阶段续期、弹幕/礼物/盲盒解析、断线退避与 `op=8` 鉴权拦截、PM2 入口兼容、多主机冷却选择、双路并收多重集去重，以及 Git Data API 原子 PR 提交。

---

### C. 本地轻量 HTTP 运维接口（免停服热更新）

采集器内置只绑定回环网卡的 [`AdminHttpServer`](./src/admin-http.mjs)（`HTTP_HOST` 默认 `127.0.0.1`，配置非回环地址会拒绝启动）：

- **本机只读健康检查**（零密钥返回，包含真实 WS 链路心跳时间 `last_ws_heartbeat_at` 与挂钟更新时间 `updated_at`）：
  ```bash
  curl -sS http://127.0.0.1:19074/health
  ```
- **通过 SSH 隧道远程热更新 Cookie**（需在 `.env` 配置强随机 `HTTP_ADMIN_TOKEN` 并带 `Bearer` 鉴权）：
  ```bash
  ssh -L 19074:127.0.0.1:19074 user@your-vps
  curl -X POST http://127.0.0.1:19074/admin/credentials \
    -H "Authorization: Bearer $HTTP_ADMIN_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{"cookie":"SESSDATA=...; bili_jct=...; DedeUserID=...; buvid3=...","ac_time_value":"..."}'
  ```
  > 热切换顺序：**先验证新 Cookie（`/nav`）-> 新建候选 WSS 连接并验证 `op=8 code=0` -> 成功后再原子写入 `credentials.json` 并无缝重叠切换后关闭旧连接**。若候选校验失败，旧健康连接与磁盘凭证完全不受影响。
- **其他带 Bearer 鉴权的运维接口**：
  - `POST /admin/reload-credentials`（从磁盘重新校验并热加载）
  - `POST /admin/reconnect`（不换 Cookie 直接平滑重连获取新节点与签名）
  - `POST /admin/check-cookie`（立即触发一次 Cookie 健康巡检与自动续期，失效时若开启 `ALLOW_ANONYMOUS_FALLBACK=true` 可降级匿名模式）

---

### D. WebSocket 选点参数与宿主机 TCP 联合排障

- **可选环境变量**（详见 [`.env.example`](./.env.example)）：
  - `WS_PREFERRED_HOSTS` / `WS_AVOID_HOSTS`：逗号分隔的域名软偏好/软避让（仅对健康未冷却节点生效，绝不强绑故障节点）。
  - `WS_DIAGNOSTIC_LOG_SEC=60`：开播期间每 60 秒输出一次事件循环 `p99/max`、`fsync` 耗时、原始 WS 帧与心跳 RTT 摘要（设 `0` 可关闭）。
  - `WS_DUAL_ACTIVE=false`：设为 `true` 时同时连接主/备两个不同集群节点（如 `hw-sg-live-comet-*` 与 `broadcastlv`），并在 `WS_DUAL_DEDUP_WINDOW_MS=30000` 窗口内做多重集去重并收；只要任一连接存活即不产生会话 `gap`。
- **宿主机 TCP 伴随观测脚本**（只读，不修改采集器核心逻辑；适用于 PM2 / 宝塔面板 / Docker）：
  ```bash
  cd /path/to/hisame-collector
  nohup bash scripts/watch-ws-tcp.sh > /tmp/tcp_probe.err 2>&1 &
  # 或指定运行 6 小时后自动停止：
  # nohup timeout 6h bash scripts/watch-ws-tcp.sh > /tmp/tcp_probe.err 2>&1 &
  ```
  - 脚本会自动从 `./data/health.json` 读取主进程 PID 与 `ws.local_port`（以及 `ws.secondary.local_port`），每秒记录 `recv_q`、`send_q`、`rtt_ms`、`rto_ms`、`retrans`、`lastrcv_ms` 及每 10 秒宿主机 `iowait_pct`/`steal_pct` 到 `./data/diagnostics/tcp_probe.jsonl`（自带 `20 MB × 3` 滚动轮转）。
  - 查看运行状态与手动优雅停止：
    ```bash
    pgrep -af watch-ws-tcp.sh
    pkill -f watch-ws-tcp.sh
    ```

</details>

<details>
<summary>🛠️ 项目维护者专用说明（双仓库初始化、分支保护、同仓模式、Windows 归档同步）</summary>

### 1. 双仓库隔离架构与首次初始化

项目拆分为两个独立的 GitHub 仓库：
- **仓库 1 — 采集器代码仓（[`TheKismetDevil/project-hisame`](https://github.com/TheKismetDevil/project-hisame)）**：由本目录初始化，存放部署代码、PM2/Docker 配置与测试；`credentials/`、`data/`、`.env` 已被 `.gitignore` 严格忽略，切勿取消忽略或提交真实凭据。平时只需维护单分支 `main`，改动可切临时分支测通后合回 `main`，再到 VPS 执行 `git pull --ff-only && pm2 restart hisame-collector`。
- **仓库 2 — 公开数据接收仓（[`TheKismetDevil/project-hisame-assets`](https://github.com/TheKismetDevil/project-hisame-assets)）**：由 [`data-repo-template/`](./data-repo-template) 初始化，**仅**存放封场数据包（`captures/YYYY-MM/YYYYMMDD-HHMM/<recorder_id>/{laplace_events.jsonl.gz,online_series.jsonl.gz,session_meta.json}`），内置 [`.github/workflows/validate-pr.yml`](./data-repo-template/.github/workflows/validate-pr.yml) 与 [`scripts/validate-pr.mjs`](./data-repo-template/scripts/validate-pr.mjs) 自动审包。分仓可防止数据包膨胀污染代码历史，并让 CI 路径白名单保持最小化。

```bash
# 1) 推送仓库 1：采集器代码仓（主分支 main）
cd collector
git init -b main
git add .
git commit -m "feat: initial hisame-live-collector"
git remote add origin https://github.com/TheKismetDevil/project-hisame.git
git push -u origin main

# 2) 推送仓库 2：公开数据接收仓（主分支 main）
cd data-repo-template
git init -b main
git add .
git commit -m "chore: initialize crowdsourced capture repository template"
git remote add origin https://github.com/TheKismetDevil/project-hisame-assets.git
git push -u origin main
```

---

### 2. 公开数据仓 `main` 分支保护规则（强烈建议）

进入 `TheKismetDevil/project-hisame-assets -> Settings -> Branches`（或 `Rules -> Rulesets`），对 `main` 分支启用：
1. **Require a pull request before merging**：禁止直接推送 `main`，所有数据包必须走 PR。
2. **Require status checks to pass**：勾选 **`validate`**（对应 `.github/workflows/validate-pr.yml`；工作流使用 `pull_request_target` + 仅 `contents: read` 权限，强制从基线 `base.sha` 加载审包脚本校验 PR `head.sha`）。
3. **Require review from Code Owners**（推荐）：通过 `.github/CODEOWNERS` 限制仅管理员可修改 `/.github/` 与 `/scripts/`。
4. 在 `Settings -> General -> Pull Requests` 勾选 **Automatically delete head branches**，PR 合并后自动清理 `capture/...` 临时分支。

---

### 3. 维护者同仓提交模式（模式 A）与底层提交机制

采集器通过 [src/pr-submitter.mjs](./src/pr-submitter.mjs) 调用 **GitHub Git Data API 单次原子提交**（`blobs -> tree -> commit -> 非强制快进 PATCH`）向 `GITHUB_BASE_BRANCH=main` 发起基于 **`capture/<session_dir>-<recorder_id>`** 分支的 PR（严禁上传 `raw_events.jsonl`、凭证或非 `100644` 文件，绝不 `force: true` 强推；同内容重试自动跳过；分支被他人修改前缀外文件会抛出 `PrBranchConflictError` 拒绝覆盖）。

- **维护者同仓模式（模式 A）**：持有 `TheKismetDevil/project-hisame-assets` 写权限时，可使用 **Fine-grained PAT**（仅授予该仓库 `Contents: Read and write` 与 `Pull requests: Read and write`），并在 `.env` 中把上下游设成同一仓库：
  ```env
  RECORDER_ID=vps-main
  GITHUB_PR_ENABLED=true
  GITHUB_UPSTREAM_REPO=TheKismetDevil/project-hisame-assets
  GITHUB_FORK_REPO=TheKismetDevil/project-hisame-assets
  GITHUB_BASE_BRANCH=main
  GITHUB_TOKEN=<your_fine_grained_pat>
  ```
- **众包协作者跨仓模式（模式 B）**：协作者在自己账号 Fork 仓库上运行（需使用仅勾 `public_repo` 的 **Classic PAT**，因为 Fine-grained PAT 无法向他人名下公开上游仓开 PR），采集器先调用 `/merge-upstream` 将 Fork `main` 与上游对齐（有冲突则抛 `PrForkConflictError` 中止），再推送到 Fork 的 `capture/...` 分支并向 `upstream:main` 发跨仓 PR。维护者确认 `validate` 绿勾后点击 **Merge pull request** 即可。

---

### 4. Windows 本地主归档流水线同步

在主归档工程根目录（`<path-to-archive-repo>`）下操作：

1. 在 `pipeline/config.yaml` 中启用自建采集源（将主节点 ID 写入优先级）：
   ```yaml
   self_capture:
     enabled: true
     root_dir: media_cache/self_capture
     auto_git_pull: true
     git_proxy: null                    # 如需代理可填写 http://127.0.0.1:<proxy-port>
     trusted_recorders: ["vps-main"]
     allow_ccu_backfill: false
   ```
2. 首次克隆公开数据仓到 `media_cache/self_capture`：
   ```powershell
   .\collector\pull.ps1 -RemoteUrl https://github.com/TheKismetDevil/project-hisame-assets.git
   # 如需走本地代理，可追加：
   # .\collector\pull.ps1 -RemoteUrl https://github.com/TheKismetDevil/project-hisame-assets.git -Proxy http://127.0.0.1:<proxy-port>
   ```
3. 日常更新运行 `python pipeline/update.py` 时，流水线会自动先对 `media_cache/self_capture` 执行 `git pull --ff-only`，再由 `01_sync_sessions.py` -> `02_fetch_danmu.py` -> `02b_reconcile_danmu.py` 完成多源对账补洞与离线营收边界裁决。
4. 若尚未走 GitHub PR 仓，也可用 rsync 直接从 VPS 单节点增量拉取本地调试：
   ```powershell
   .\collector\pull.ps1 -SshHost user@vps -RemoteDataDir /opt/hisame-collector/data
   ```

</details>
