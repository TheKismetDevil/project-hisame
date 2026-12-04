import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { KeepLiveWS } from "@laplace.live/chat-sdk/ws";
import { AdminHttpServer } from "./admin-http.mjs";
import {
  BilibiliRiskControlError,
  fetchDanmuInfo,
  fetchRoomInfo,
  fetchWbiKeys,
} from "./bilibili.mjs";
import { createLogger, loadCollectorConfig, redactSecrets } from "./config.mjs";
import { CredentialManager, parseCredentialsInput } from "./credentials.mjs";
import { submitSessionPr } from "./pr-submitter.mjs";
import { SessionRecorder, writeJsonAtomic } from "./session.mjs";

/**
 * Wraps `@laplace.live/chat-sdk/ws`'s `KeepLiveWS` while disabling KeepLive's
 * internal `setTimeout(() => this.connect(), 3000)` stale-key reconnect loop.
 */
export class ManagedKeepLiveWS extends KeepLiveWS {
  connect(reconnect = true) {
    if (reconnect || this.closed) return;
    return super.connect(false);
  }
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export class LockContentionError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "LockContentionError";
    this.details = details;
  }
}

export class DataDirLock {
  constructor(dataDir, { recorderId = "default", leaseTtlMs = 45_000, nowFn = () => Date.now() } = {}) {
    this.dataDir = path.resolve(dataDir);
    this.lockPath = path.join(this.dataDir, ".collector.lock");
    this.reclaimPath = path.join(this.dataDir, ".collector.lock.reclaim");
    this.recorderId = recorderId;
    this.leaseTtlMs = leaseTtlMs;
    this.nowFn = nowFn;
    this.instanceId = crypto.randomUUID();
    this.acquired = false;
    this.heartbeatTimer = null;
  }

  _buildDoc() {
    const now = this.nowFn();
    return {
      instance_id: this.instanceId,
      pid: process.pid,
      hostname: os.hostname(),
      recorder_id: this.recorderId,
      started_at_ms: now,
      heartbeat_ms: now,
      lease_ttl_ms: this.leaseTtlMs,
    };
  }

  _readLockDoc() {
    try {
      return JSON.parse(fs.readFileSync(this.lockPath, "utf8"));
    } catch {
      return null;
    }
  }

  _isExistingLockActive(doc) {
    if (!doc || typeof doc !== "object") {
      try {
        const st = fs.statSync(this.lockPath);
        return this.nowFn() - st.mtimeMs < 5000;
      } catch {
        return false;
      }
    }
    const now = this.nowFn();
    const hb = Number(doc.heartbeat_ms || doc.started_at_ms || 0);
    const ttl = Number(doc.lease_ttl_ms || this.leaseTtlMs);
    const leaseFresh = now - hb < ttl;
    if (!leaseFresh) return false;

    if (doc.hostname && doc.hostname !== os.hostname()) {
      // Cross-container / shared volume: PID namespaces differ, so fresh lease proves liveness
      return true;
    }
    return isPidAlive(doc.pid);
  }

  _writeInitialLock() {
    const fd = fs.openSync(this.lockPath, "wx", 0o600);
    try {
      const payload = JSON.stringify(this._buildDoc(), null, 2) + "\n";
      fs.writeSync(fd, payload, 0, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    this.acquired = true;
    this._startHeartbeat();
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    const intervalMs = Math.max(1000, Math.min(10_000, Math.floor(this.leaseTtlMs / 4)));
    this.heartbeatTimer = setInterval(() => {
      if (!this.acquired) return;
      this.renewLease();
    }, intervalMs);
  }

  _stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  renewLease() {
    if (!this.acquired || !fs.existsSync(this.lockPath)) return false;
    try {
      const doc = this._readLockDoc();
      if (!doc || doc.instance_id !== this.instanceId) {
        return false;
      }
      doc.heartbeat_ms = this.nowFn();
      const fd = fs.openSync(this.lockPath, "r+");
      try {
        const buf = Buffer.from(JSON.stringify(doc, null, 2) + "\n", "utf8");
        fs.ftruncateSync(fd, 0);
        fs.writeSync(fd, buf, 0, buf.length, 0);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch {
      return false;
    }
  }

  acquire() {
    if (this.acquired) return true;
    fs.mkdirSync(this.dataDir, { recursive: true });

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        this._writeInitialLock();
        return true;
      } catch (err) {
        if (err?.code !== "EEXIST") throw err;
      }

      const existing = this._readLockDoc();
      if (this._isExistingLockActive(existing)) {
        throw new LockContentionError(
          `DATA_DIR is locked by active collector instance (pid=${existing?.pid}, host=${existing?.hostname}, instance=${existing?.instance_id})`,
          { existing }
        );
      }

      // Race-free reclaim: atomic O_EXCL mutex on .collector.lock.reclaim prevents simultaneous reclaimers
      // from deleting each other's newly created lock files!
      const staleId = existing?.instance_id || null;
      let recFd = null;
      try {
        recFd = fs.openSync(this.reclaimPath, "wx", 0o600);
        fs.writeSync(recFd, JSON.stringify({ instance_id: this.instanceId, pid: process.pid, at: this.nowFn() }));
        fs.fsyncSync(recFd);
        fs.closeSync(recFd);
        recFd = null;
      } catch (recErr) {
        if (recFd !== null) {
          try {
            fs.closeSync(recFd);
          } catch {
            // ignore
          }
        }
        if (recErr?.code === "EEXIST") {
          try {
            const rst = fs.statSync(this.reclaimPath);
            if (this.nowFn() - rst.mtimeMs > 10_000) {
              fs.unlinkSync(this.reclaimPath);
              continue;
            }
          } catch {
            continue;
          }
          throw new LockContentionError("Lock reclaim contention: another process is currently reclaiming stale lock");
        }
        throw recErr;
      }

      try {
        const recheck = this._readLockDoc();
        if (recheck && this._isExistingLockActive(recheck)) {
          throw new LockContentionError(
            `DATA_DIR lock acquired concurrently by another instance (pid=${recheck.pid})`,
            { existing: recheck }
          );
        }
        if (recheck && recheck.instance_id !== staleId && recheck.instance_id !== undefined) {
          throw new LockContentionError("DATA_DIR lock changed hands during reclaim check", {
            existing: recheck,
          });
        }
        if (fs.existsSync(this.lockPath)) {
          fs.unlinkSync(this.lockPath);
        }
        this._writeInitialLock();
        return true;
      } finally {
        try {
          if (fs.existsSync(this.reclaimPath)) {
            const recDoc = JSON.parse(fs.readFileSync(this.reclaimPath, "utf8"));
            if (recDoc.instance_id === this.instanceId) {
              fs.unlinkSync(this.reclaimPath);
            }
          }
        } catch {
          // ignore
        }
      }
    }

    throw new LockContentionError(`Failed to acquire exclusive DATA_DIR lock at ${this.lockPath}`);
  }

  release() {
    this._stopHeartbeat();
    if (!this.acquired) return;
    this.acquired = false;
    try {
      const doc = this._readLockDoc();
      if (doc && doc.instance_id === this.instanceId) {
        fs.unlinkSync(this.lockPath);
      }
    } catch {
      // ignore on shutdown
    }
  }
}

export function inspectBilibiliFrameWelcome(rawBuffer) {
  const buf = Buffer.isBuffer(rawBuffer)
    ? rawBuffer
    : Buffer.from(rawBuffer instanceof ArrayBuffer ? rawBuffer : rawBuffer.buffer || rawBuffer);

  let offset = 0;
  let foundWelcome = false;
  while (offset + 16 <= buf.length) {
    const size = buf.readInt32BE(offset);
    if (!Number.isFinite(size) || size < 16 || offset + size > buf.length) break;
    const protocol = buf.readInt16BE(offset + 6);
    const operation = buf.readInt32BE(offset + 8);
    const body = buf.subarray(offset + 16, offset + size);
    offset += size;

    if (protocol === 2) {
      const inner = inspectBilibiliFrameWelcome(zlib.inflateSync(body));
      if (inner.found) return inner;
      continue;
    }
    if (protocol === 3) {
      const inner = inspectBilibiliFrameWelcome(zlib.brotliDecompressSync(body));
      if (inner.found) return inner;
      continue;
    }
    if (operation === 8) {
      foundWelcome = true;
      if (protocol === 1 && body.length === 4) {
        const code = body.readUInt32BE(0);
        return code === 0 ? { found: true, ok: true, code: 0 } : { found: true, ok: false, code };
      }
      const text = body.toString("utf8").trim();
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.code === 0) {
          return { found: true, ok: true, code: 0, parsed };
        }
        return {
          found: true,
          ok: false,
          code: parsed?.code ?? "missing_code",
          parsed,
        };
      } catch {
        return { found: true, ok: false, code: "invalid_welcome_json", raw: text };
      }
    }
  }
  return { found: foundWelcome, ok: true, code: 0 };
}

/**
 * Wraps the underlying WebSocket factory before `@laplace.live/ws` sees incoming `op=8` packets.
 * `@laplace.live/ws` blindly fires `"live"` on ANY `op=8`; this rejects non-zero auth codes!
 */
export function wrapCreateWebSocketWithAuthCheck(baseCreateWs, { onAuthAccepted, onAuthRejected, onTransportClose, onTransportError } = {}) {
  return (address) => {
    const rawWs = baseCreateWs ? baseCreateWs(address) : new WebSocket(address);
    const proxy = new EventTarget();
    let rejected = false;

    Object.defineProperty(proxy, "readyState", { get: () => rawWs.readyState });
    Object.defineProperty(proxy, "binaryType", {
      get: () => rawWs.binaryType,
      set: (v) => {
        rawWs.binaryType = v;
      },
    });
    Object.defineProperty(proxy, "address", { get: () => rawWs.address || address });
    Object.defineProperty(proxy, "_rawWs", { get: () => rawWs });

    proxy.send = (data) => rawWs.send(data);
    proxy.close = () => rawWs.close();

    rawWs.addEventListener("open", () => {
      if (!rejected) proxy.dispatchEvent(new Event("open"));
    });
    rawWs.addEventListener("close", (ev) => {
      onTransportClose?.(ev);
      proxy.dispatchEvent(new Event("close"));
    });
    rawWs.addEventListener("error", (ev) => {
      onTransportError?.(ev);
      proxy.dispatchEvent(new Event("error"));
    });
    rawWs.addEventListener("message", (e) => {
      if (rejected) return;
      try {
        const check = inspectBilibiliFrameWelcome(e.data);
        if (check.found) {
          if (!check.ok) {
            rejected = true;
            onAuthRejected?.(check);
            try {
              rawWs.close();
            } catch {
              // ignore
            }
            return; // NEVER forward failing op=8 to LiveWSBase!
          }
          onAuthAccepted?.(check);
        }
      } catch {
        // Non-welcome binary/decode errors handled normally
      }
      proxy.dispatchEvent(new MessageEvent("message", { data: e.data }));
    });

    return proxy;
  };
}

export function computePacketDedupSignature(cmd, payload) {
  if (!payload || typeof payload !== "object") return `${cmd}|${String(payload)}`;
  if (cmd === "DANMU_MSG" || cmd === "DANMU_MSG_MIRROR") {
    const info = Array.isArray(payload.info) ? payload.info : [];
    const uid = info[2]?.[0] ?? "";
    const ts = info[0]?.[4] ?? "";
    const text = info[1] ?? "";
    const ct = info[9]?.ct ?? "";
    return `${cmd}|${uid}|${ts}|${ct}|${text}`;
  }
  const d = payload.data || {};
  if (cmd === "SUPER_CHAT_MESSAGE" || cmd === "SUPER_CHAT_MESSAGE_JPN") {
    return `${cmd}|${d.id ?? ""}|${d.uid ?? ""}|${d.ts ?? d.start_time ?? ""}|${d.price ?? ""}|${d.message ?? ""}`;
  }
  if (cmd === "SEND_GIFT_V2") {
    if (d.pb) return `${cmd}|pb:${d.pb}`;
  }
  if (cmd === "SEND_GIFT" || cmd === "SEND_GIFT_V2") {
    if (d.tid || d.batch_combo_id) return `${cmd}|${d.tid || d.batch_combo_id}`;
    return `${cmd}|${d.uid ?? ""}|${d.timestamp ?? ""}|${d.giftId ?? ""}|${d.num ?? ""}|${d.total_coin ?? ""}`;
  }
  if (cmd === "USER_TOAST_MSG" || cmd === "USER_TOAST_MSG_V2") {
    return `${cmd}|${d.toast_id ?? ""}|${d.uid ?? d.sender_uinfo?.uid ?? ""}|${d.start_time ?? d.guard_info?.start_time ?? ""}|${d.price ?? d.pay_info?.price ?? ""}`;
  }
  return `${cmd}|${JSON.stringify(payload)}`;
}

/**
 * Windowed multiset deduplication for dual-socket overlap handoffs:
 * If connection A delivers two back-to-back identical legitimate gifts (multiplicity=2) and connection B
 * replays copies during cutover, multiplicity tracking guarantees EXACTLY 2 pass through (not 1 and not 4)!
 */
export class HandoffMultisetDedup {
  constructor(windowMs = 5000, nowFn = () => Date.now()) {
    this.windowMs = windowMs;
    this.nowFn = nowFn;
    this.entries = new Map();
  }

  _prune(now) {
    for (const [sig, st] of this.entries) {
      if (now - st.lastSeenMs > this.windowMs) {
        this.entries.delete(sig);
      }
    }
  }

  shouldEmit(genId, cmd, payload, { bypassDedup = false } = {}) {
    if (bypassDedup) return true;
    const now = this.nowFn();
    this._prune(now);
    const sig = computePacketDedupSignature(cmd, payload);
    let st = this.entries.get(sig);
    if (!st) {
      st = { countsByGen: new Map(), emittedCount: 0, lastSeenMs: now };
      this.entries.set(sig, st);
    }
    st.lastSeenMs = now;
    const prevGenCnt = st.countsByGen.get(genId) || 0;
    const nextGenCnt = prevGenCnt + 1;
    st.countsByGen.set(genId, nextGenCnt);
    if (nextGenCnt > st.emittedCount) {
      st.emittedCount = nextGenCnt;
      return true;
    }
    return false;
  }
}

export class LiveCollectorDaemon {
  constructor({
    config,
    fetchImpl = fetch,
    createWebSocket = undefined,
    logger = null,
    nowFn = () => Date.now(),
    preparingGraceMs = 30_000,
    handoffOverlapMs = 50,
    liveAckTimeoutMs = 15_000,
    lockLeaseTtlMs = 45_000,
    crashHook = null,
  }) {
    this.config = config;
    this.fetchImpl = fetchImpl;
    this.createWebSocket = createWebSocket;
    this.nowFn = nowFn;
    this.handoffOverlapMs = handoffOverlapMs;
    this.liveAckTimeoutMs = liveAckTimeoutMs;

    this.credManager = new CredentialManager({
      credentialsFile: config.credentialsFile,
      allowAnonymousFallback: config.allowAnonymousFallback,
      userAgent: config.userAgent,
      fetchImpl,
      logger: null,
    });

    this.logger =
      logger ||
      createLogger({
        component: "collector",
        secretProvider: () => [
          ...this.credManager.getSecretsForRedaction(),
          this.config.githubPr.token,
          this.config.httpApi?.adminToken,
        ],
      });
    this.credManager.logger = this.logger;

    this.dirLock = new DataDirLock(config.dataDir, {
      recorderId: config.recorderId,
      leaseTtlMs: lockLeaseTtlMs,
      nowFn,
    });

    this.recorder = new SessionRecorder({
      dataDir: config.dataDir,
      roomId: config.roomId,
      streamerUid: config.streamerUid,
      recorderId: config.recorderId,
      timezone: config.timezone,
      rawRetentionDays: config.rawRetentionDays,
      preparingGraceMs,
      preStreamChatSec: config.preStreamChatSec,
      postStreamChatSec: config.postStreamChatSec,
      endGraceSec: config.endGraceSec,
      offlinePaidToNext: config.offlinePaidToNext,
      minMarginDurationSec: config.minMarginDurationSec,
      authMode: "anonymous",
      logger: this.logger,
      nowFn,
      crashHook,
      onSessionSealed: async (sessionDir) => {
        try {
          await submitSessionPr(sessionDir, this.config, {
            fetchImpl: this.fetchImpl,
            forbiddenValues: [
              ...this.credManager.getSecretsForRedaction(),
              this.config.httpApi?.adminToken,
            ],
            logger: this.logger,
          });
        } catch (err) {
          this.logger.error("Failed post-seal PR submission (captured files remain safe locally).", {
            session_dir: path.basename(sessionDir),
            error: err.message,
          });
        }
      },
    });

    this.dedupRing = new HandoffMultisetDedup(5000, nowFn);
    this.adminServer =
      config.httpApi?.enabled
        ? new AdminHttpServer({
            host: config.httpApi.host,
            port: config.httpApi.port,
            adminToken: config.httpApi.adminToken,
            daemon: this,
            logger: this.logger,
          })
        : null;

    this.generationId = 0;
    this._nextGenSeq = 0;
    this.activeWs = null;
    this.wsConnected = false;
    this.lastWsHeartbeatAtMs = null;
    this.wsDisconnectedSinceMs = null;
    this.realRoomId = config.roomId;
    this.resolvedStreamerUid = config.streamerUid;
    this.wbiKeys = null;
    this.backoffAttempt = 0;
    this.startedAtMs = nowFn();
    this.stopped = false;
    this.reconnectTimer = null;
    this.pollTimer = null;
    this.cookieTimer = null;
    this.healthTimer = null;
    this.credWatchTimer = null;
    this.hostIndex = 0;
    this.lastRoomInfo = null;

    this._opChain = Promise.resolve();
    this._sighupRegistered = false;
  }

  _withOpLock(fn) {
    const p = this._opChain.then(() => fn());
    this._opChain = p.catch(() => {});
    return p;
  }

  async _ensureWbiKeys(force = false, credsOverride = undefined) {
    const effectiveCreds = credsOverride !== undefined ? credsOverride : this.credManager.getEffectiveCreds();
    if (!force && this.wbiKeys && this.nowFn() - this.wbiKeys.fetchedAtMs < 6 * 3600 * 1000) {
      return this.wbiKeys;
    }
    this.wbiKeys = await fetchWbiKeys(effectiveCreds, {
      fetchImpl: this.fetchImpl,
      userAgent: this.config.userAgent,
    });
    return this.wbiKeys;
  }

  async verifyAndPollRoom() {
    const info = await fetchRoomInfo(this.config.roomId, {
      fetchImpl: this.fetchImpl,
      userAgent: this.config.userAgent,
      creds: this.credManager.getEffectiveCreds(),
    });
    this.lastRoomInfo = info;
    this.realRoomId = info.room_id || this.config.roomId;

    if (this.config.streamerUidMode === "auto") {
      if (!this.resolvedStreamerUid) {
        this.resolvedStreamerUid = info.uid;
        this.recorder.setStreamerUid(info.uid);
        this.logger.warn("[TEST MODE] STREAMER_UID=auto locked onto room streamer.", {
          room_id: this.realRoomId,
          streamer_uid: this.resolvedStreamerUid,
          title: info.title,
        });
      } else if (this.resolvedStreamerUid !== info.uid) {
        throw new Error(
          `Room ${this.realRoomId} owner changed from ${this.resolvedStreamerUid} to ${info.uid}`
        );
      }
    } else if (String(info.uid) !== String(this.config.streamerUid)) {
      throw new Error(
        `Streamer UID mismatch for room ${this.realRoomId}: expected ${this.config.streamerUid}, got ${info.uid}`
      );
    }

    this.recorder.setRoomId(this.realRoomId);
    await this.recorder.handleRoomInfo(info, this.nowFn());
    this.writeHealthFile();
    return info;
  }

  getHealthSnapshot() {
    const snap = this.recorder.getStateSnapshot();
    const nowIso = new Date(this.nowFn()).toISOString();
    return {
      status: this.stopped ? "stopping" : "ok",
      pid: process.pid,
      uptime_sec: Math.round((this.nowFn() - this.startedAtMs) / 1000),
      room_id: this.realRoomId,
      streamer_uid: this.resolvedStreamerUid,
      recorder_id: this.config.recorderId,
      is_test_mode: this.config.isTestMode,
      auto_connect: this.config.autoConnect,
      ws_connected: this.wsConnected,
      last_ws_heartbeat_at:
        this.lastWsHeartbeatAtMs !== null ? new Date(this.lastWsHeartbeatAtMs).toISOString() : null,
      ws_disconnected_since:
        this.wsDisconnectedSinceMs !== null ? new Date(this.wsDisconnectedSinceMs).toISOString() : null,
      generation_id: this.generationId,
      auth: this.credManager.getSafeSummary(),
      session: snap,
      updated_at: nowIso,
      last_heartbeat_at:
        this.lastWsHeartbeatAtMs !== null ? new Date(this.lastWsHeartbeatAtMs).toISOString() : null,
    };
  }

  writeHealthFile() {
    const health = this.getHealthSnapshot();
    writeJsonAtomic(path.join(this.config.dataDir, "health.json"), health);
    return health;
  }

  _clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  _scheduleReconnect(reason, delayMsOverride = null, details = {}) {
    if (this.stopped) return;
    this._clearReconnectTimer();
    const baseDelay =
      delayMsOverride !== null
        ? delayMsOverride
        : Math.min(60_000, 2000 * Math.pow(2, Math.min(this.backoffAttempt, 5)));
    const jitter = Math.floor(Math.random() * 1000);
    const delayMs = baseDelay + jitter;
    this.backoffAttempt += 1;
    const expectedGen = this.generationId;

    this.logger.warn("Scheduling WS reconnect with fresh getDanmuInfo token.", {
      reason,
      delay_ms: delayMs,
      attempt: this.backoffAttempt,
      generation_id: expectedGen,
      ...details,
    });

    // Intentionally NOT .unref() so Node stays alive through reconnect backoff!
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped || expectedGen !== this.generationId) return;
      void this.connectOnce().catch((err) => {
        this.logger.error("Reconnect attempt failed.", { error: err.message });
      });
    }, delayMs);
  }

  _closeWsInstance(ws) {
    if (!ws) return;
    ws._handoffActive = false;
    ws._retiringForHandoff = true;
    try {
      ws.close();
    } catch {
      // ignore close errors
    }
  }

  _closeActiveWs() {
    if (this.activeWs) {
      this._closeWsInstance(this.activeWs);
      this.activeWs = null;
    }
    if (this.wsConnected) {
      this.wsDisconnectedSinceMs = this.nowFn();
    }
    this.wsConnected = false;
  }

  async _createAndWireWsInstance({
    gen,
    effectiveCreds,
    awaitLiveAck = false,
  }) {
    const wbi = await fetchWbiKeys(effectiveCreds, {
      fetchImpl: this.fetchImpl,
      userAgent: this.config.userAgent,
    });
    this.wbiKeys = wbi;

    const danmuInfo = await fetchDanmuInfo(
      this.realRoomId,
      effectiveCreds,
      wbi,
      {
        fetchImpl: this.fetchImpl,
        userAgent: this.config.userAgent,
        nowSec: Math.floor(this.nowFn() / 1000),
      }
    );

    const address = danmuInfo.addresses[this.hostIndex % danmuInfo.addresses.length];
    this.hostIndex += 1;
    const uidNum = effectiveCreds?.DedeUserID ? Number(effectiveCreds.DedeUserID) : 0;
    const buvid = effectiveCreds?.buvid3 || undefined;

    let authAcceptedSeen = false;
    let transportOpened = false;
    let ended = false;
    let rawClose = null;
    let rawError = null;
    let lastHeartbeatReplyMs = null;
    let liveResolve;
    let liveReject;
    let ackTimeout = null;
    let livePromise = null;
    if (awaitLiveAck) {
      livePromise = new Promise((resolve, reject) => {
        liveResolve = resolve;
        liveReject = reject;
      });
      ackTimeout = setTimeout(() => {
        liveReject(new Error("Candidate WS timed out waiting for room enter welcome (op=8, code=0)"));
      }, this.liveAckTimeoutMs);
    }

    const wrappedCreateWs = wrapCreateWebSocketWithAuthCheck(this.createWebSocket, {
      onTransportClose: (ev) => { rawClose ??= ev; },
      onTransportError: (ev) => { rawError ??= ev; },
      onAuthAccepted: () => {
        authAcceptedSeen = true;
      },
      onAuthRejected: (res) => {
        this.logger.error("WebSocket join welcome (op=8) rejected by server.", {
          generation_id: gen,
          code: res.code,
        });
        if (awaitLiveAck) {
          clearTimeout(ackTimeout);
          liveReject(new Error(`WebSocket op=8 rejected with code=${res.code}`));
        }
      },
    });

    const wsOpts = {
      key: danmuInfo.token,
      address,
      uid: uidNum,
      buvid,
      protover: 3,
      createWebSocket: wrappedCreateWs,
    };

    const keep = new ManagedKeepLiveWS(this.realRoomId, wsOpts);

    keep.addEventListener("open", () => {
      if (ended || this.stopped || keep._retiringForHandoff) return;
      transportOpened = true;
      this.logger.info("WebSocket transport opened; awaiting room welcome (op=8 code=0).", {
        generation_id: gen,
        room_id: this.realRoomId,
        address,
      });
    });

    keep.addEventListener("live", () => {
      if (ended || this.stopped || keep._retiringForHandoff) return;
      if (!authAcceptedSeen) return;
      if (awaitLiveAck) {
        clearTimeout(ackTimeout);
        liveResolve({ keep, address, token: danmuInfo.token, gen });
        return;
      }
      if (gen !== this.generationId) return;
      const now = this.nowFn();
      this.logger.info("WebSocket room welcome accepted.", {
        generation_id: gen,
        address,
        disconnected_ms: this.wsDisconnectedSinceMs === null ? null : now - this.wsDisconnectedSinceMs,
      });
      this.wsConnected = true;
      this.wsDisconnectedSinceMs = null;
      this.lastWsHeartbeatAtMs = now;
      this.backoffAttempt = 0;
      this.recorder.recordConnectionOpen(now);
      this.writeHealthFile();
    });

    keep.addEventListener("heartbeat", (ev) => {
      if (ended || gen !== this.generationId || this.stopped || keep._retiringForHandoff) return;
      lastHeartbeatReplyMs = this.nowFn();
      this.lastWsHeartbeatAtMs = lastHeartbeatReplyMs;
      this.recorder.recordHeartbeat(ev.data, lastHeartbeatReplyMs);
    });

    keep.addEventListener("msg", (ev) => {
      if (this.stopped) return;
      if (gen !== this.generationId && !keep._handoffActive) return;
      const payload = ev.data;
      const cmd = String(payload?.cmd || payload?.msg?.cmd || "UNKNOWN");
      if (!this.dedupRing.shouldEmit(gen, cmd, payload)) {
        return;
      }
      this.recorder.handleRawCommand(cmd, payload, this.nowFn(), {
        onRequestRoomCheck: () => this.verifyAndPollRoom(),
      });
    });

    const finishDisconnect = (reason) => {
      if (ended) return;
      ended = true;
      if (awaitLiveAck) {
        clearTimeout(ackTimeout);
        liveReject(new Error(`Candidate WS disconnected before live ack (${reason})`));
      }
      if (gen !== this.generationId || this.stopped || keep._retiringForHandoff) return;
      const now = this.nowFn();
      this.wsConnected = false;
      this.wsDisconnectedSinceMs ??= now;
      this.recorder.recordConnectionGap(reason, now);
      this._closeWsInstance(keep);
      const secrets = this.credManager.getSecretsForRedaction();
      const closeReason = rawClose?.reason ? redactSecrets(String(rawClose.reason), secrets) : null;
      const errCode = rawError?.error?.code || rawError?.error?.cause?.code || rawError?.code || "";
      const errMsg = rawError?.message || rawError?.error?.message || rawError?.error?.cause?.message || "";
      let transportError = null;
      if (errCode || errMsg) {
        const rawText =
          errCode && errMsg
            ? String(errMsg).includes(String(errCode))
              ? String(errMsg)
              : `${errCode}: ${errMsg}`
            : String(errCode || errMsg);
        transportError = redactSecrets(rawText, secrets);
      }
      this._scheduleReconnect(reason, null, {
        address,
        transport_opened: transportOpened,
        welcome_received: authAcceptedSeen,
        last_heartbeat_age_ms: lastHeartbeatReplyMs === null ? null : now - lastHeartbeatReplyMs,
        close_code: rawClose?.code ?? null,
        close_reason: closeReason,
        was_clean: rawClose?.wasClean ?? null,
        transport_error: transportError,
      });
    };
    // The SDK synchronously emits close before its more specific timeout or error event.
    keep.addEventListener("close", () => queueMicrotask(() => finishDisconnect("ws_closed")));
    keep.addEventListener("timeout", () => finishDisconnect("ws_heartbeat_timeout"));
    keep.addEventListener("e", () => finishDisconnect("ws_error"));

    if (awaitLiveAck) {
      try {
        await livePromise;
      } catch (err) {
        clearTimeout(ackTimeout);
        this._closeWsInstance(keep);
        throw err;
      }
    }

    return { generationId: gen, address, token: danmuInfo.token, keep };
  }

  async connectOnce() {
    if (this.stopped) return null;
    const gen = ++this._nextGenSeq;
    this.generationId = gen;
    this._clearReconnectTimer();
    this._closeActiveWs();

    try {
      await this.verifyAndPollRoom();
      const effectiveCreds = this.credManager.getEffectiveCreds();
      const res = await this._createAndWireWsInstance({
        gen,
        effectiveCreds,
        awaitLiveAck: false,
      });

      if (this.stopped || gen !== this.generationId) {
        this._closeWsInstance(res.keep);
        return null;
      }
      this.activeWs = res.keep;
      return res;
    } catch (err) {
      if (this.stopped || gen !== this.generationId) return null;
      if (err instanceof BilibiliRiskControlError) {
        this.wbiKeys = null;
        const cooldownMs = (err.retryAfterSec || 240) * 1000;
        this.recorder.recordConnectionGap(`risk_control_${err.code}`, this.nowFn());
        this.logger.error("Risk control hit during getDanmuInfo; entering cooldown.", {
          code: err.code,
          cooldown_ms: cooldownMs,
        });
        this._scheduleReconnect(`risk_control_${err.code}`, cooldownMs);
        return null;
      }
      this.wsConnected = false;
      if (this.wsDisconnectedSinceMs === null) {
        this.wsDisconnectedSinceMs = this.nowFn();
      }
      this.recorder.recordConnectionGap("connect_error", this.nowFn());
      this.logger.error("Failed connecting to Bilibili live room.", {
        generation_id: gen,
        error: redactSecrets(err.message, this.credManager.getSecretsForRedaction()),
      });
      this._scheduleReconnect("connect_error");
      return null;
    }
  }

  /**
   * Zero-downtime / stage-then-commit connection swap:
   * Keeps existing healthy WS running while candidate authenticates with fresh WBI/getDanmuInfo + verifies
   * `op=8 code=0`. If candidate fails, closes candidate and leaves old WS untouched.
   */
  async hotSwapConnection({
    candidateCreds = undefined,
    commitNavResult = null,
    reason = "hot_swap",
    commitOnSuccess = false,
  } = {}) {
    if (this.stopped) {
      return { ok: false, error: "Daemon stopped" };
    }
    const oldWs = this.activeWs;
    const candGen = ++this._nextGenSeq;
    const credsToUse = candidateCreds !== undefined ? candidateCreds : this.credManager.getEffectiveCreds();

    let candRes = null;
    try {
      candRes = await this._createAndWireWsInstance({
        gen: candGen,
        effectiveCreds: credsToUse,
        awaitLiveAck: true,
      });
    } catch (err) {
      this.logger.warn("Candidate WS failed during hotSwapConnection; retaining existing healthy connection.", {
        reason,
        error: redactSecrets(err.message, this.credManager.getSecretsForRedaction()),
      });
      return { ok: false, error: err.message };
    }

    // Candidate proved op=8 code=0! Now commit candidate credentials atomically if staged.
    if (commitOnSuccess && candidateCreds) {
      await this.credManager.commitCredentials(candidateCreds, { navResult: commitNavResult });
      this.recorder.setAuthMode(this.credManager.getSafeSummary().auth_mode);
    }

    if (oldWs) {
      oldWs._retiringForHandoff = true;
      oldWs._handoffActive = true;
    }
    candRes.keep._handoffActive = true;
    this.activeWs = candRes.keep;
    this.generationId = candGen;
    this.wsConnected = true;
    this.wsDisconnectedSinceMs = null;
    this.lastWsHeartbeatAtMs = this.nowFn();
    this.backoffAttempt = 0;

    // Brief overlap window while multiset dedup prevents loss or double-counting
    if (oldWs && this.handoffOverlapMs > 0) {
      await new Promise((r) => setTimeout(r, this.handoffOverlapMs));
    }
    if (oldWs) {
      this._closeWsInstance(oldWs);
    }
    candRes.keep._handoffActive = false;

    this.writeHealthFile();
    this.logger.info("Completed zero-gap WebSocket hot swap.", {
      reason,
      generation_id: candGen,
      auth_mode: this.credManager.getSafeSummary().auth_mode,
    });
    return {
      ok: true,
      generation_id: candGen,
      auth: this.credManager.getSafeSummary(),
    };
  }

  async updateCredentialsViaAdmin(payload) {
    return this._withOpLock(async () => {
      let candidate;
      try {
        candidate = parseCredentialsInput(payload);
      } catch (err) {
        return { ok: false, error: err.message };
      }

      const check = await this.credManager.validateCandidateCredentials(candidate);
      if (!check.ok) {
        return {
          ok: false,
          error: `Candidate credentials failed Bilibili /nav verification: ${check.reason}`,
        };
      }

      if (!this.config.autoConnect || !this.activeWs) {
        await this.credManager.commitCredentials(candidate, { navResult: check.nav });
        this.recorder.setAuthMode(this.credManager.getSafeSummary().auth_mode);
        if (this.config.autoConnect) {
          await this.connectOnce();
        }
        return { ok: true, swapped: false, auth: this.credManager.getSafeSummary() };
      }

      const swap = await this.hotSwapConnection({
        candidateCreds: candidate,
        commitNavResult: check.nav,
        commitOnSuccess: true,
        reason: "admin_credentials_update",
      });
      return swap;
    });
  }

  async reloadCredentialsFromDisk(reason = "manual_reload", { force = false } = {}) {
    return this._withOpLock(async () => {
      if (!force && !this.credManager.hasDiskCredentialsChanged()) {
        return { ok: true, reloaded: false, reason: "unchanged", auth: this.credManager.getSafeSummary() };
      }
      if (!fs.existsSync(this.config.credentialsFile)) {
        return { ok: false, error: "Credentials file does not exist on disk" };
      }
      let diskDoc;
      try {
        diskDoc = JSON.parse(fs.readFileSync(this.config.credentialsFile, "utf8"));
      } catch (err) {
        return { ok: false, error: `Failed parsing credentials file: ${err.message}` };
      }
      const check = await this.credManager.validateCandidateCredentials(diskDoc);
      if (!check.ok) {
        this.logger.warn("Reloaded credentials from disk failed /nav check; keeping current session credentials.", {
          reason,
          error: check.reason,
        });
        return { ok: false, error: `Disk credentials invalid: ${check.reason}` };
      }
      if (!this.config.autoConnect || !this.activeWs) {
        await this.credManager.commitCredentials(diskDoc, { navResult: check.nav });
        this.recorder.setAuthMode(this.credManager.getSafeSummary().auth_mode);
        return { ok: true, reloaded: true, swapped: false, auth: this.credManager.getSafeSummary() };
      }
      const swap = await this.hotSwapConnection({
        candidateCreds: diskDoc,
        commitNavResult: check.nav,
        commitOnSuccess: true,
        reason: `reload_${reason}`,
      });
      return { ...swap, reloaded: swap.ok };
    });
  }

  async checkAndRefreshCookiesNow() {
    return this._withOpLock(async () => {
      const beforeSig = this.credManager.fileSignature;
      const res = await this.credManager.runDailyCheckAndRefresh();
      const summary = this.credManager.getSafeSummary();
      this.recorder.setAuthMode(summary.auth_mode);

      if (res.status === "invalid" && this.config.allowAnonymousFallback && this.activeWs) {
        // Degrade cleanly to anonymous mode: creds=null, uid=0, buvid=undefined!
        await this.hotSwapConnection({
          candidateCreds: null,
          commitOnSuccess: false,
          reason: "cookie_invalid_degrade_anonymous",
        });
      } else if (res.refreshed && this.credManager.fileSignature !== beforeSig && this.activeWs) {
        await this.hotSwapConnection({
          reason: "cookie_auto_refresh",
        });
      }
      this.writeHealthFile();
      return { ...res, auth: summary };
    });
  }

  async start() {
    this.dirLock.acquire();
    try {
      fs.mkdirSync(this.config.dataDir, { recursive: true });
      const authSummary = await this.credManager.init();
      this.recorder.setAuthMode(authSummary.auth_mode);
      await this.credManager.runDailyCheckAndRefresh();
      this.recorder.setAuthMode(this.credManager.getSafeSummary().auth_mode);

      if (this.config.isTestMode) {
        this.logger.warn(
          "Collector running in TEST/LOCAL mode (custom room, STREAMER_UID=auto, or GITHUB_PR_ENABLED=false).",
          {
            room_id: this.config.roomId,
            streamer_uid_mode: this.config.streamerUidMode,
            recorder_id: this.config.recorderId,
            data_dir: this.config.dataDir,
            github_pr_enabled: this.config.githubPr.enabled,
          }
        );
      }

      // First poll room + recover any unsealed sessions (including offline/new-stream ended while down!)
      // and retry any sealed sessions missing PR receipt.
      let initialRoomInfo = null;
      try {
        initialRoomInfo = await fetchRoomInfo(this.config.roomId, {
          fetchImpl: this.fetchImpl,
          userAgent: this.config.userAgent,
          creds: this.credManager.getEffectiveCreds(),
        });
        this.lastRoomInfo = initialRoomInfo;
        this.realRoomId = initialRoomInfo.room_id || this.config.roomId;
        if (this.config.streamerUidMode === "auto" && initialRoomInfo.uid) {
          this.resolvedStreamerUid = initialRoomInfo.uid;
          this.recorder.setStreamerUid(initialRoomInfo.uid);
        }
        this.recorder.setRoomId(this.realRoomId);
        await this.recorder.recoverStaleUnsealedSessions(initialRoomInfo, this.nowFn());
      } catch (err) {
        this.logger.warn("Initial room probe / unsealed recovery warning; continuing startup.", {
          error: err.message,
        });
      }

      for (const item of this.recorder.findSealedUnsubmittedSessions()) {
        try {
          await submitSessionPr(item.sessionDir, this.config, {
            fetchImpl: this.fetchImpl,
            forbiddenValues: [
              ...this.credManager.getSecretsForRedaction(),
              this.config.httpApi?.adminToken,
            ],
            logger: this.logger,
          });
        } catch (err) {
          this.logger.warn("Startup PR retry deferred.", {
            session_dir: item.meta.session_dir,
            error: err.message,
          });
        }
      }

      if (this.adminServer) {
        await this.adminServer.start();
      }

      if (this.config.autoConnect) {
        await this.connectOnce();
      } else {
        await this.verifyAndPollRoom();
      }

      // All persistent timers stay referenced so event loop never exits prematurely!
      const pollMs = this.config.pollIntervalSec * 1000;
      this.pollTimer = setInterval(() => {
        if (this.stopped) return;
        void this.verifyAndPollRoom().catch((err) => {
          this.logger.warn("Room/get_info poll error.", { error: err.message });
        });
      }, pollMs);

      const cookieMs = this.config.cookieCheckIntervalHours * 3600 * 1000;
      this.cookieTimer = setInterval(() => {
        if (this.stopped) return;
        void this.checkAndRefreshCookiesNow().catch((err) => {
          this.logger.error("Daily cookie refresh check error.", { error: err.message });
        });
      }, cookieMs);

      if (this.config.credWatchIntervalSec > 0) {
        this.credWatchTimer = setInterval(() => {
          if (this.stopped) return;
          if (this.credManager.hasDiskCredentialsChanged()) {
            void this.reloadCredentialsFromDisk("file_watch").catch((err) => {
              this.logger.warn("Credentials file watcher reload error.", { error: err.message });
            });
          }
        }, this.config.credWatchIntervalSec * 1000);
      }

      this.healthTimer = setInterval(() => {
        if (this.stopped) return;
        this.writeHealthFile();
      }, 30_000);

      this.writeHealthFile();
    } catch (err) {
      this.dirLock.release();
      throw err;
    }
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    this._clearReconnectTimer();
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.cookieTimer) clearInterval(this.cookieTimer);
    if (this.healthTimer) clearInterval(this.healthTimer);
    if (this.credWatchTimer) clearInterval(this.credWatchTimer);
    this.pollTimer = null;
    this.cookieTimer = null;
    this.healthTimer = null;
    this.credWatchTimer = null;
    this._closeActiveWs();
    if (this.adminServer) {
      await this.adminServer.stop();
    }
    await this.recorder.shutdown({ sealOnExit: this.config.sealOnExit });
    this.writeHealthFile();
    this.dirLock.release();
    this.logger.info("Collector stopped cleanly.", { seal_on_exit: this.config.sealOnExit });
  }
}

async function runCli() {
  const config = loadCollectorConfig();
  const daemon = new LiveCollectorDaemon({ config });

  const shutdown = async (signal) => {
    daemon.logger.info(`Received ${signal}; shutting down collector...`);
    try {
      await daemon.stop();
      process.exit(0);
    } catch (err) {
      daemon.logger.error("Error during shutdown.", { error: err.message });
      process.exit(1);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  if (process.platform !== "win32") {
    process.on("SIGHUP", () => {
      daemon.logger.info("Received SIGHUP; reloading credentials from disk.");
      void daemon.reloadCredentialsFromDisk("sighup", { force: true }).catch((err) => {
        daemon.logger.error("SIGHUP credential reload failed.", { error: err.message });
      });
    });
  }

  await daemon.start();
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runCli().catch((err) => {
    process.stderr.write(`Fatal collector error: ${err.message}\n`);
    process.exit(1);
  });
}
