# hisame-live-collector

[English](./README.md) | 简体中文

基于 **Node.js 24 ESM**、`@laplace.live/chat-sdk@1.0.1`、`@laplace.live/ws@8.2.0`、WBI 签名 `getDanmuInfo` 与防丢落盘架构构建的 **24×7 B 站直播间独立实时采集服务**，支持 Cookie 崩溃恢复自动续期、回环运维热更新，以及下播后自动发起 GitHub Pull Request 提交压缩数据包。

---

## 1. 双仓库与双分支架构说明（GitHub 具体操作指南）

强烈建议将 **采集器代码仓库** 与 **公开数据接收仓库** 拆分为两个独立的 GitHub 仓库托管：

- **仓库 1 — 采集器代码仓（[`TheKismetDevil/project-hisame`](https://github.com/TheKismetDevil/project-hisame)，可设为私有或公开）**
  - 来源：本目录 [`collector/`](./)（含 `src/`、`Dockerfile`、`docker-compose.yml`、`ecosystem.config.cjs`、`package.json`、`package-lock.json`、`test/`、`.env.example`）。
  - 作用：存放部署代码、PM2/Docker 运行配置与测试；Linux VPS 部署后只需 `git pull && npm ci --omit=dev && pm2 restart hisame-collector`（或 Docker 重新构建）即可更新程序。
  - 注意：`credentials/`、`data/`、`.env` 已被 `.gitignore` 严格忽略，**切勿取消忽略或提交 Cookie / Token / 真实 PAT**。
- **仓库 2 — 公开数据接收仓（[`TheKismetDevil/project-hisame-assets`](https://github.com/TheKismetDevil/project-hisame-assets)，公开）**
  - 来源：由 [`data-repo-template/`](./data-repo-template) 初始化。
  - 作用：**仅**存放各采集节点封场上传的合规数据包（`captures/YYYY-MM/YYYYMMDD-HHMM/<recorder_id>/{laplace_events.jsonl.gz,online_series.jsonl.gz,session_meta.json}`），内置 [`.github/workflows/validate-pr.yml`](./data-repo-template/.github/workflows/validate-pr.yml) 与 [`scripts/validate-pr.mjs`](./data-repo-template/scripts/validate-pr.mjs) 自动审包。
  - 分仓原因：代码仓与流式数据包隔离可避免仓库体积膨胀，让 CI 路径白名单保持最小化，社区贡献者只需 Fork/PR 数据仓而无需触碰部署代码。

### 1.1 首次初始化两个 GitHub 仓库

在 GitHub 网页端确认已有两个仓库 `project-hisame` 与 `project-hisame-assets`，分别以主分支 `main` 推送初始内容（注：`main` 均为各自仓库的默认分支）：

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

### 1.2 为公开数据仓配置 `main` 分支保护（强烈建议）

进入 GitHub **公开数据仓 `TheKismetDevil/project-hisame-assets` -> `Settings` -> `Branches`（或 `Rules` -> `Rulesets`）**，对 `main` 分支启用以下保护规则：

1. **Require a pull request before merging**：禁止直接向 `main` 推送提交，所有数据包必须通过 PR 合入。
2. **Require status checks to pass**：勾选必需状态检查 **`validate`**（对应 `.github/workflows/validate-pr.yml` 中的 Job；该工作流使用 `pull_request_target` + 仅 `contents: read` 权限，强制从基线 `base.sha` 加载审包脚本并校验 PR `head.sha`，防止外部 PR 篡改审核规则或注入参数）。
3. **Require review from Code Owners**（可选，推荐开启）：在数据仓添加 `.github/CODEOWNERS` 文件，指定 `/.github/` 与 `/scripts/` 目录仅允许仓库管理员审核修改。
4. 建议在数据仓 `Settings -> General -> Pull Requests` 勾选 **Automatically delete head branches**，PR 合并后自动清理临时分支。

### 1.3 数据上传的两种 GitHub 分支操作模式

采集器在场次封场（或手动执行 `npm run submit-pr`）时，会自动调用 [src/pr-submitter.mjs](./src/pr-submitter.mjs) 通过 **GitHub Git Data API 单次原子提交**（`blobs -> tree -> commit -> 非强制快进 PATCH`）向数据仓发起 PR。采集器涉及 **两个固定角色分支**：

- **目标基线分支（`GITHUB_BASE_BRANCH`）**：默认为 **`main`**，只接收经审核合并后的正式采集数据包。
- **每次直播的提交分支**：自动生成为 **`capture/<session_dir>-<recorder_id>`**（例如 `capture/20261203-2100-vps-main`），严禁传 `raw_events.jsonl`、凭证或非 `100644` 文件，且绝不使用 `force: true` 强推。

根据你的维护权限，在 `.env` 中选择以下任一模式配置：

#### 模式 A：同仓分支模式（仓库维护者自采最简单）

适用于你本人（`TheKismetDevil`）或拥有数据仓写入权限的维护者：

1. 在 GitHub 生成 Fine-grained PAT（仅授予数据仓 `TheKismetDevil/project-hisame-assets` 权限）：
   - `Contents`: **Read and write**
   - `Pull requests`: **Read and write**
   - ⚠️ **安全提示**：PAT **只能写在本地未入库的 `.env` 文件中**，切勿写入 `.env.example`、README 或提交到 Git，否则 GitHub Secret Scanning 会自动吊销令牌。
2. 在 VPS 的 `.env` 中把上下游配置为同一个仓库：
   ```env
   GITHUB_PR_ENABLED=true
   GITHUB_UPSTREAM_REPO=TheKismetDevil/project-hisame-assets
   GITHUB_FORK_REPO=TheKismetDevil/project-hisame-assets
   GITHUB_BASE_BRANCH=main
   GITHUB_TOKEN=<your_fine_grained_pat>
   ```
3. **自动运行流程**：下播封场 -> 采集器拉取 `upstream@main` 最新 commit -> 在同一仓库新建分支 `capture/20261203-2100-vps-main` 并原子写入 3 个封场文件 -> 自动创建从 `capture/20261203-2100-vps-main` 到 `main` 的 PR -> 触发 `validate` 自动检查。
4. **你需要做的人工操作**：在 GitHub PR 页面确认 `validate` 绿勾后点击 **Merge pull request**（合并并删除 `capture/...` 分支）；本地 Windows 更新归档时 `git pull --ff-only` 即可拿到新场次。

#### 模式 B：Fork + PR 双仓跨分支模式（其他协作者 / 多人众包推荐）

适用于其他用户协助采集、或使用独立 Bot 账号贡献数据的场景（各自用自己的 Fork 仓与自己的 PAT，互不暴露主仓写权限）：

1. 在 GitHub 网页端 **Fork** [`TheKismetDevil/project-hisame-assets`](https://github.com/TheKismetDevil/project-hisame-assets) -> 得到 `<your-github-username>/project-hisame-assets`。
2. 在自己的 GitHub 账号下创建 Fine-grained PAT，仅授予 **自己的 Fork 仓 `<your-github-username>/project-hisame-assets`** 的：
   - `Contents`: **Read and write**
   - `Pull requests`: **Read and write**
   > 注：跨 Fork 向公共上游仓提 PR 时，PAT 对上游仓 `TheKismetDevil/project-hisame-assets` 不需要写权限。
3. 在采集节点的 `.env` 中设置唯一的 `RECORDER_ID` 并填入你自己的 Fork 仓与 PAT：
   ```env
   RECORDER_ID=vps-node-2
   GITHUB_PR_ENABLED=true
   GITHUB_UPSTREAM_REPO=TheKismetDevil/project-hisame-assets
   GITHUB_FORK_REPO=<your-github-username>/project-hisame-assets
   GITHUB_BASE_BRANCH=main
   GITHUB_TOKEN=<your_own_fine_grained_pat>
   ```
4. **自动运行流程**：
   - 采集器先调用 Fork 的 `/merge-upstream` 将 `<your-github-username>/project-hisame-assets@main` 与上游 `main` 对齐（若发现合并冲突会抛出 `PrForkConflictError` 并中止，等待人工解决）；
   - 从上游 `main` 的树结构建立原子提交到 Fork 的 **`capture/<YYYYMMDD-HHMM>-<recorder_id>`** 分支；
   - 向 `TheKismetDevil/project-hisame-assets` 发起跨仓 PR（`head: <your-github-username>:capture/...` -> `base: main`）；
   - 若同一场次重试上传内容完全一致会跳过重复 commit；若检测到分支被他人修改了前缀外文件（`PrBranchConflictError`）或分叉落后，拒绝覆盖并保留现场。
5. **维护者日常操作**：上游仓管理员审核 PR 确认无异常后点击 **Merge pull request** 合并入 `main`。

> [!TIP]
> **关于代码仓本身（`TheKismetDevil/project-hisame`）的分支**：平时只需维护单分支 `main` 即可；如需改动采集器功能，可临时切 `feat/...` 分支测试通过后合回 `main`，再到 VPS 上 `git pull && pm2 restart hisame-collector`。

---

## 2. 零代码修改，用其他正在直播的房间做临时测试

正式上线主直播间前，可先找任意一个正在开播的 B 站直播间验证完整采集链路：

### 第 1 步：准备配置文件与测试目录

```bash
cd collector
cp .env.example .env
mkdir -p credentials data-test
# 若使用 Linux Docker 运行，请匹配容器内 node 用户权限 (1000:1000)：
sudo chown -R 1000:1000 credentials data-test
```

### 第 2 步：在 `.env` 中填入临时测试参数

```env
ROOM_ID=21452505                 # 改为任意正在直播的测试房间号
STREAMER_UID=auto                # 自动锁定该测试房间当前开播主播的 UID
RECORDER_ID=vps-test             # 测试用节点标识（小写字母/数字/短横线/下划线）
DATA_DIR=./data-test             # 与正式 ./data 目录完全隔离
CREDENTIALS_FILE=./credentials/credentials.json
POLL_INTERVAL_SEC=30
GITHUB_PR_ENABLED=false          # 测试时务必设为 false，禁止向数据仓发 PR
SEAL_ON_EXIT=true                # 按 Ctrl+C / stop 退出时立刻 gzip 封场落盘
ALLOW_ANONYMOUS_FALLBACK=false   # 建议保持 false，确保真实验证带 Cookie 登录态采集
```

> 说明：测试采集目录下仅写入本地 `data-test/`，且上游 Python 归档流水线在 `pipeline/lib/self_capture.py` 中也会严格过滤 `room_id != 1907445415` 或 `streamer_uid != 3707022289668908` 的包，测试房数据绝不会污染正式归档。

### 第 3 步：导入 B 站小号 Cookie（强烈推荐）

使用无痕窗口登录 B 站小号后，在浏览器开发者工具复制完整 `Cookie:` 请求头（必须包含 `SESSDATA`、`bili_jct`、`DedeUserID`、`buvid3`），并可选在控制台读取 `localStorage.getItem("ac_time_value")`（用于自动续期）：

```bash
# 通过标准输入导入并立即走 /x/web-interface/nav 校验，避免令牌留在 shell 历史中：
node src/import-credentials.mjs --stdin --ac-time-value "<可选的_AC_TIME_VALUE>" --verify <<'EOF'
SESSDATA=...; bili_jct=...; DedeUserID=...; buvid3=...
EOF
```

### 第 4 步：启动测试运行（Node 直接启动或 Docker Compose）

- **直接用 Node 24 启动**：
  ```bash
  npm start
  ```
- **使用 Docker Compose**（注意 [docker-compose.yml](./docker-compose.yml) 将宿主机 `./data` 挂载到容器 `/app/data`，Docker 模式下请在 `.env` 使用 `DATA_DIR=/app/data` 与 `CREDENTIALS_FILE=/app/credentials/credentials.json`）：
  ```bash
  docker compose up -d --build
  docker compose logs -f
  ```

### 第 5 步：检查采集健康与产物文件

等待 1–2 分钟实时弹幕/心跳后检查：

1. 启动日志中应能看到：
   - `"Bilibili startup auth verified."`（`auth_mode: "cookie"`）
   - `"[TEST MODE] STREAMER_UID=auto locked onto room streamer."`
   - `"Started new live capture session."`（`session_dir: "YYYYMMDD-HHMM"`）
   - `"WebSocket transport opened; awaiting room welcome (op=8 code=0)."` 与成功接管实时帧。
2. 查看 `data-test/sessions/YYYY-MM/YYYYMMDD-HHMM/`：
   - `raw_events.jsonl` — B 站原始下行 JSON 与 `_HEARTBEAT` 逐条记录
   - `laplace_events.jsonl` — 解析后的 `dm` / `sticker` / `sc` / `guard` / `gift`，确认用户 `uid` 为真实正整数且 `is_anon: false`
   - `online_series.jsonl` — 分钟级在线/看过人数/心跳序列
   - `session_meta.json` — `auth_mode: "cookie"`、`identity_stats.anon_ratio` 接近 `0`、`title_timeline`
   - `data-test/health.json` — `"status": "ok"`、`"ws_connected": true`
3. 按 `Ctrl+C`（或 `docker compose stop`）停止后，因 `SEAL_ON_EXIT=true`，会话会自动压缩生成 `laplace_events.jsonl.gz`、`online_series.jsonl.gz` 及 `seal_manifest`。

### 第 6 步：切回不怜水Hisame 正式生产配置

修改 `.env` 恢复正式参数并清理 `data-test/`：

```env
ROOM_ID=1907445415
STREAMER_UID=3707022289668908
RECORDER_ID=vps-main
DATA_DIR=./data                  # 若使用 Docker Compose 则改为 /app/data
CREDENTIALS_FILE=./credentials/credentials.json
SEAL_ON_EXIT=false
GITHUB_PR_ENABLED=true
GITHUB_UPSTREAM_REPO=TheKismetDevil/project-hisame-assets
GITHUB_FORK_REPO=<your-github-username>/project-hisame-assets   # 仓库维护者可直接填 TheKismetDevil/project-hisame-assets
GITHUB_BASE_BRANCH=main
GITHUB_TOKEN=<your_fine_grained_pat>   # 仅填入本地 .env（已 .gitignore），切勿提交到 Git！
```

---

## 3. Linux VPS 轻量生产部署方案（推荐 PM2）

> **运行平台说明**：PM2 配置（[ecosystem.config.cjs](./ecosystem.config.cjs)、`pm2 startup systemd`、`pm2-logrotate`、`SIGHUP`）专为 **Linux VPS 24×7 托管** 设计；Windows 本地调试请直接运行 `node src/main.mjs`。两者均通过 `DATA_DIR/.collector.lock`（及原子抢占锁 `.collector.lock.reclaim`）保证单实例独占写入。

### 3.1 Linux VPS 首次安装与开机自启

1. 在 Linux VPS 安装 **Node.js 24 LTS** 与全局 **PM2**：
   ```bash
   npm install -g pm2
   pm2 install pm2-logrotate
   ```
2. 拉取采集器代码仓并完成初始化：
   ```bash
   git clone https://github.com/TheKismetDevil/project-hisame.git /opt/hisame-collector
   cd /opt/hisame-collector
   npm ci --omit=dev
   mkdir -p data credentials
   chmod 700 credentials
   cp .env.example .env
   # 编辑 .env：填写正式 ROOM_ID/STREAMER_UID、强随机 HTTP_ADMIN_TOKEN、GITHUB_* 参数
   node src/import-credentials.mjs --stdin --ac-time-value "<AC_TIME_VALUE>" --verify < /path/to/cookie.txt
   ```
3. 启动并注册 systemd 开机自启：
   ```bash
   pm2 start ecosystem.config.cjs
   pm2 save
   pm2 startup systemd   # 复制并执行该命令输出的 sudo env PATH=... 语句
   ```
4. 常用日常运维命令：
   ```bash
   pm2 status
   pm2 logs hisame-collector --lines 100
   ```

### 3.2 下播宽限期、离线边界与不间断录制机制

- **600 秒待封场宽限态（`END_GRACE_SEC=600`）**：断流/下播后进入 `ENDING_GRACE` 宽限窗，严格按官方 **`live_time_sec`**（误差 `<= 180s`）判断是同场断线重连（无缝恢复且不拆分场次）还是开启了下一场直播（检测到新 `live_time_sec` 立刻以无重叠中点切分旧场并开启新场）。
- **崩溃安全离线账本**：未开播与宽限态期间的聊天（`pre_stream` 600s / `post_stream` 300s 互斥边界）与全部付费事件（`sc` / `guard` / `gift`，含 `offline_paid`）持续落盘在按 `(roomId, recorderId)` 隔离的 `state/room_<id>_<rec>/offline_ledger.jsonl` 中，多子项 `SEND_GIFT_V2` 支持逐条断点恢复认领，进程意外重启也不会漏单或重单。

### 3.3 本地轻量 HTTP 运维接口与免停服 Cookie 热更新

采集器内置只绑定回环网卡的 [`AdminHttpServer`](./src/admin-http.mjs)（`HTTP_HOST` 默认 `127.0.0.1`，若配置非回环地址会直接拒绝启动）：

- **本机只读健康检查**（零密钥返回，输出真实 WS 链路心跳时间 `last_ws_heartbeat_at` 与挂钟更新时间 `updated_at`）：
  ```bash
  curl -s http://127.0.0.1:19074/health
  ```
- **通过 SSH 隧道远程热更新 Cookie**（需配置 `HTTP_ADMIN_TOKEN` 并带 `Bearer` 鉴权）：
  ```bash
  ssh -L 19074:127.0.0.1:19074 user@your-vps
  curl -X POST http://127.0.0.1:19074/admin/credentials \
    -H "Authorization: Bearer $HTTP_ADMIN_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{"cookie":"SESSDATA=...; bili_jct=...; DedeUserID=...; buvid3=...","ac_time_value":"..."}'
  ```
  > 热切换顺序：**先验证新 Cookie（`/nav`）-> 新建候选 WSS 连接并验证 `op=8 code=0` -> 成功后再原子写入 `credentials.json` 并无缝重叠切换后关闭旧连接**。若候选校验失败，旧健康连接与磁盘凭证完全不受影响。
- 其他带 Bearer 鉴权的运维接口：
  - `POST /admin/reload-credentials`（从磁盘重新校验并热加载）
  - `POST /admin/reconnect`（不换 Cookie 直接平滑重连获取新节点与签名）
  - `POST /admin/check-cookie`（立即触发一次 Cookie 健康巡检与自动续期，失效时若开启 `ALLOW_ANONYMOUS_FALLBACK=true` 可降级匿名模式）
- 磁盘文件监听与信号 reload：更新 `credentials.json` 后会在 `CRED_WATCH_INTERVAL_SEC`（默认 60s）内自动检测触发热加载，也可在 Linux 执行 `pm2 sendSignal SIGHUP hisame-collector` 立即重载。

### 3.4 手动补交 PR 与离线无损重放

- 若开播结束瞬间恰好断网（且重启自检之外需要手动重试提交）：
  ```bash
  npm run submit-pr -- --session ./data/sessions/2026-12/20261203-2100
  ```
- 根据保留的 `raw_events.jsonl`（默认保留 `RAW_RETENTION_DAYS=14` 天）离线无损重算 `laplace_events.jsonl` 与 `online_series.jsonl`（含 `_HEARTBEAT` 与 `offline_margin`）：
  ```bash
  npm run replay -- --session ./data/sessions/2026-12/20261203-2100
  ```

### 3.5 WebSocket 选点容错、双路并收实验与宝塔 VPS 联合排障

- **动态节点健康管理（自动生效）**：每次断线重连严格避开刚断开的节点；遇到建连失败、进房存活 `< 90s` 或 `>= 15s` 零推送的故障节点会自动指数冷却 `5m -> 15m -> 30m`；建连阶段失败会直接复用同一次 `getDanmuInfo` 的 `token` 快速切到其余候选节点。
- **可选环境变量**（详见 [`.env.example`](./.env.example)）：
  - `WS_PREFERRED_HOSTS` / `WS_AVOID_HOSTS`：逗号分隔的域名软偏好/软避让（仅对健康未冷却节点生效，绝不强绑故障节点）。
  - `WS_DIAGNOSTIC_LOG_SEC=60`：开播期间每 60 秒输出一次事件循环 `p99/max`、`fsync` 耗时、原始 WS 帧与心跳 RTT 摘要（设 `0` 可关闭）。
  - `WS_DUAL_ACTIVE=false`（实验开关）：设为 `true` 时会同时连接主/备两个不同集群节点（如 `hw-sg-live-comet-*` 与 `broadcastlv`），并在 `WS_DUAL_DEDUP_WINDOW_MS=30000` 窗口内做多重集去重并收；只要任一连接存活即不产生会话 `gap`。
- **宝塔面板 Node 部署下的宿主机 TCP 伴随观测**（只读脚本，不修改采集器核心逻辑）：
  ```bash
  cd /www/wwwroot/project-hisame   # 替换为你的 collector 目录
  nohup bash scripts/watch-ws-tcp.sh > /tmp/tcp_probe.err 2>&1 &
  ```
  - 脚本会自动从 `./data/health.json` 读取主进程 PID 与 `ws.local_port`（以及 `ws.secondary.local_port`），每秒记录 `recv_q`、`send_q`、`rtt_ms`、`rto_ms`、`retrans`、`lastrcv_ms` 及每 10 秒宿主机 `iowait_pct`/`steal_pct` 到 `./data/diagnostics/tcp_probe.jsonl`（自带 `20 MB × 3` 滚动轮转）。
  - 下播后用断连日志里的 `local_port` 与时间戳检索 `data/diagnostics/tcp_probe.jsonl`，即可一锤定音区分**跨境线路丢包/重传**与**本机事件循环/云盘 `fsync` 卡顿**。

---

## 4. Windows 本地归档同步与流水线联动

在主归档工程根目录（`<path-to-archive-repo>`）下操作：

1. 在 `pipeline/config.yaml` 中启用自建采集源（推荐将 VPS 节点 ID 写入优先级）：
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
3. 日常增量更新归档时，运行 `python pipeline/update.py` 会自动先对 `media_cache/self_capture` 执行 `git pull --ff-only`，再由 `01_sync_sessions.py` -> `02_fetch_danmu.py` -> `02b_reconcile_danmu.py` 完成对账补洞与离线营收边界裁决。
4. 若尚未配置 GitHub PR 仓，也可用 rsync 直接从 VPS 单节点增量拉取测试：
   ```powershell
   .\collector\pull.ps1 -SshHost user@vps -RemoteDataDir /opt/hisame-collector/data
   ```
