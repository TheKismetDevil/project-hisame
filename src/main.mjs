import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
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
import { createLogger, formatErrorDetails, loadCollectorConfig, redactSecrets } from "./config.mjs";
import { CredentialManager, parseCredentialsInput } from "./credentials.mjs";
import { HostSelector, getHostCluster } from "./host-selector.mjs";
import { submitSessionPr } from "./pr-submitter.mjs";
import { SessionRecorder, writeJsonAtomic } from "./session.mjs";
import {
  EventLoopObserver,
  UndiciWsDiagnostics,
  inspectBilibiliPacketHeader,
} from "./telemetry.mjs";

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

export class AuthRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = "AuthRequiredError";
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
    this.lastRenewMs = null;
    this.maxRenewMs = 0;
    this.slowRenewCount = 0;
  }

  getStats() {
    return {
      last_renew_ms: this.lastRenewMs,
      max_renew_ms: this.maxRenewMs,
      slow_renew_count: this.slowRenewCount,
    };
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
    const t0 = performance.now();
    let didWrite = false;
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
        didWrite = true;
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch {
      return false;
    } finally {
      if (didWrite) {
        const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
        this.lastRenewMs = elapsedMs;
        if (elapsedMs > this.maxRenewMs) {
          this.maxRenewMs = elapsedMs;
        }
        if (elapsedMs > 200) {
          this.slowRenewCount += 1;
        }
      }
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
export function wrapCreateWebSocketWithAuthCheck(
  baseCreateWs,
  {
    onAuthAccepted,
    onAuthRejected,
    onTransportClose,
    onTransportError,
    onSendPacket,
    onRawFrame,
    nowFn = () => Date.now(),
  } = {}
) {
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

    proxy.send = (data) => {
      if (onSendPacket) {
        try {
          const hdr = inspectBilibiliPacketHeader(data);
          onSendPacket({ ...hdr, tsMs: nowFn() });
        } catch {
          // telemetry errors must never interfere with WS send
        }
      }
      rawWs.send(data);
    };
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
      if (onRawFrame) {
        try {
          const hdr = inspectBilibiliPacketHeader(e.data);
          onRawFrame({ ...hdr, tsMs: nowFn() });
        } catch {
          // telemetry errors must never interfere with WS decode
        }
      }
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
  if (cmd === "USER_TOAST_MSG_V2" && d.pb) {
    return `${cmd}|pb:${d.pb}`;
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
    liveReconnectMaxMs = 20_000,
    idleReconnectMaxMs = 60_000,
    lockLeaseTtlMs = 45_000,
    authRequiredRetryDelayMs = 60_000,
    noAlternateHostBaseDelayMs = 30_000,
    noAlternateHostMaxDelayMs = 300_000,
    crashHook = null,
  }) {
    this.config = config;
    this.fetchImpl = fetchImpl;
    this.createWebSocket = createWebSocket;
    this.nowFn = nowFn;
    this.handoffOverlapMs = handoffOverlapMs;
    this.liveAckTimeoutMs = liveAckTimeoutMs;
    this.liveReconnectMaxMs = liveReconnectMaxMs;
    this.idleReconnectMaxMs = idleReconnectMaxMs;
    this.authRequiredRetryDelayMs = authRequiredRetryDelayMs;
    this.noAlternateHostBaseDelayMs = noAlternateHostBaseDelayMs;
    this.noAlternateHostMaxDelayMs = noAlternateHostMaxDelayMs;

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
            ...formatErrorDetails(err, this.credManager.getSecretsForRedaction()),
          });
        }
      },
    });

    this.dedupRing = new HandoffMultisetDedup(
      config.wsDualActive ? config.wsDualDedupWindowMs : 5000,
      nowFn
    );
    this.eventLoopObserver = new EventLoopObserver();
    this.undiciDiag = new UndiciWsDiagnostics({ nowFn });
    this.hostSelector = new HostSelector({
      preferredHosts: config.wsPreferredHosts,
      avoidHosts: config.wsAvoidHosts,
      nowFn,
    });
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
    this.primaryConnected = false;
    this.primaryAddress = null;
    this.primaryTelemetry = null;
    this._primaryDanmuBatch = null;
    this._primaryReconnectMeta = null;
    this._primaryConnecting = false;

    this.secondaryWs = null;
    this.secondaryGenerationId = 0;
    this.secondaryConnected = false;
    this.secondaryAddress = null;
    this.secondaryTelemetry = null;
    this._secondaryDanmuBatch = null;
    this.secondaryReconnectTimer = null;
    this.secondaryBackoffAttempt = 0;
    this._secondaryReconnectMeta = null;
    this._secondaryConnecting = false;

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
    this.diagTimer = null;
    this.hostIndex = 0;
    this.lastRoomInfo = null;
    this._consecutiveRoomPollErrors = 0;

    this._opChain = Promise.resolve();
    this._sighupRegistered = false;
    this._startupRecoveryPending = false;
    this._startupRecoveryPromise = null;
  }

  _resolveWsCreds(candidateCreds = undefined) {
    const creds = candidateCreds !== undefined ? candidateCreds : this.credManager.getEffectiveCreds();
    if (!creds && !this.config.allowAnonymousFallback) {
      throw new AuthRequiredError(
        `Anonymous WebSocket fallback is disabled (ALLOW_ANONYMOUS_FALLBACK=false) and valid credentials are unavailable (auth_status=${this.credManager.authStatus}).`
      );
    }
    return creds;
  }

  async _retryUnsubmittedSealedPrs({ skipDirs = new Set() } = {}) {
    for (const item of this.recorder.findSealedUnsubmittedSessions()) {
      if (skipDirs.has(path.resolve(item.sessionDir))) {
        continue;
      }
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
          ...formatErrorDetails(err, this.credManager.getSecretsForRedaction()),
        });
      }
    }
  }

  async _completeStartupRecovery(roomInfo) {
    if (!this._startupRecoveryPending) return;
    if (!this._startupRecoveryPromise) {
      this._startupRecoveryPromise = (async () => {
        const sealed = await this.recorder.recoverStaleUnsealedSessions(roomInfo, this.nowFn());
        this._startupRecoveryPending = false;
        const skipDirs = new Set((sealed || []).map((s) => path.resolve(s.sessionDir)));
        await this._retryUnsubmittedSealedPrs({ skipDirs });
      })().finally(() => {
        this._startupRecoveryPromise = null;
      });
    }
    return this._startupRecoveryPromise;
  }

  _ensureDiagnosticsStarted() {
    this.eventLoopObserver.start();
    this.undiciDiag.start();
  }

  _isAnyWsConnected() {
    return this.primaryConnected || this.secondaryConnected;
  }

  _syncConnectedFlag() {
    this.wsConnected = this._isAnyWsConnected();
    return this.wsConnected;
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

  async verifyAndPollRoom({ wakePrimaryOnRecovery = false, wakeSecondaryOnRecovery = false } = {}) {
    let info;
    try {
      info = await fetchRoomInfo(this.config.roomId, {
        fetchImpl: this.fetchImpl,
        userAgent: this.config.userAgent,
        creds: this.credManager.getEffectiveCreds(),
      });
    } catch (err) {
      this._consecutiveRoomPollErrors += 1;
      throw err;
    }
    const prevPollErrors = this._consecutiveRoomPollErrors;
    this._consecutiveRoomPollErrors = 0;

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
    if (this._startupRecoveryPending) {
      await this._completeStartupRecovery(info);
    }
    await this.recorder.handleRoomInfo(info, this.nowFn());
    this.writeHealthFile();
    if (prevPollErrors > 0 && (wakePrimaryOnRecovery || wakeSecondaryOnRecovery)) {
      this._wakeSleepingReconnects({
        wakePrimary: wakePrimaryOnRecovery,
        wakeSecondary: wakeSecondaryOnRecovery,
        recoveredAfterErrors: prevPollErrors,
      });
    }
    return info;
  }

  _buildSlotHealthSnapshot(telemetry, connected, role) {
    const fallbackAddr = role === "primary" ? this.primaryAddress : this.secondaryAddress;
    const address = telemetry?.address ?? fallbackAddr ?? null;
    return {
      connected,
      address,
      cluster: telemetry?.cluster ?? (address ? getHostCluster(address) : null),
      local_port: telemetry?.localPort ?? null,
      welcome_rtt_ms: telemetry?.welcomeRttMs ?? null,
      last_heartbeat_rtt_ms: telemetry?.lastHeartbeatRttMs ?? null,
      max_heartbeat_rtt_ms: telemetry?.maxHeartbeatRttMs ?? null,
      last_raw_frame_at:
        telemetry?.lastRawFrameMs !== null && telemetry?.lastRawFrameMs !== undefined
          ? new Date(telemetry.lastRawFrameMs).toISOString()
          : null,
      raw_frames_received: telemetry?.rawFramesReceived ?? 0,
      decoded_msgs_received: telemetry?.decodedMsgsReceived ?? 0,
    };
  }

  getHealthSnapshot() {
    const snap = this.recorder.getStateSnapshot();
    const now = this.nowFn();
    const nowIso = new Date(now).toISOString();
    return {
      status: this.stopped ? "stopping" : "ok",
      pid: process.pid,
      uptime_sec: Math.round((now - this.startedAtMs) / 1000),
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
      ws: {
        dual_active: this.config.wsDualActive,
        connected: this.wsConnected,
        ...this._buildSlotHealthSnapshot(this.primaryTelemetry, this.primaryConnected, "primary"),
        secondary: this.config.wsDualActive
          ? this._buildSlotHealthSnapshot(this.secondaryTelemetry, this.secondaryConnected, "secondary")
          : null,
      },
      diagnostics: {
        event_loop: this.eventLoopObserver.peek(),
        io_flush: this.recorder.getIoStats(),
        dir_lock: this.dirLock.getStats(),
        host_health: this.hostSelector.getSnapshot(now),
      },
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
    this._primaryReconnectMeta = null;
  }

  _clearSecondaryReconnectTimer() {
    if (this.secondaryReconnectTimer) {
      clearTimeout(this.secondaryReconnectTimer);
      this.secondaryReconnectTimer = null;
    }
    this._secondaryReconnectMeta = null;
  }

  _computeReconnectDelayMs({ role, attempt, delayMsOverride = null, nowMs = this.nowFn() }) {
    if (delayMsOverride !== null) {
      const capMs = Math.max(0, Math.round(delayMsOverride));
      const jitterBound = Math.min(1000, capMs);
      return {
        delayMs: capMs + (jitterBound > 0 ? Math.floor(Math.random() * jitterBound) : 0),
        capMs,
        staggered: false,
      };
    }

    const isLiveCritical =
      this.recorder.state === "LIVE" || this.recorder.state === "ENDING_GRACE";
    const capMs = isLiveCritical ? this.liveReconnectMaxMs : this.idleReconnectMaxMs;
    const baseDelay = Math.min(capMs, 2000 * Math.pow(2, Math.min(attempt, 5)));
    let delayMs = baseDelay + Math.floor(Math.random() * 1000);
    let staggered = false;

    const siblingMeta =
      role === "primary" ? this._secondaryReconnectMeta : this._primaryReconnectMeta;
    if (
      this.config.wsDualActive &&
      siblingMeta &&
      !siblingMeta.isRiskControl &&
      !siblingMeta.isFastFailover &&
      siblingMeta.dueAtMs > nowMs
    ) {
      const halfCycleMs = Math.min(Math.floor(capMs / 2), Math.max(1500, Math.floor(baseDelay / 2)));
      const proposedDue = nowMs + delayMs;
      if (Math.abs(proposedDue - siblingMeta.dueAtMs) < halfCycleMs) {
        const earlierDelay = siblingMeta.dueAtMs - halfCycleMs - nowMs;
        if (earlierDelay >= 2000) {
          const jitterRoom = Math.min(500, Math.floor(earlierDelay - 2000));
          delayMs =
            Math.floor(earlierDelay) -
            (jitterRoom > 0 ? Math.floor(Math.random() * jitterRoom) : 0);
        } else {
          delayMs =
            Math.ceil(siblingMeta.dueAtMs + halfCycleMs - nowMs) +
            Math.floor(Math.random() * 500);
        }
        delayMs = Math.max(2000, delayMs);
        staggered = true;
      }
    }

    return { delayMs, capMs, staggered };
  }

  _wakeSleepingReconnects({
    wakePrimary = true,
    wakeSecondary = true,
    recoveredAfterErrors = 0,
  } = {}) {
    if (this.stopped || !this.config.autoConnect) {
      return { wokePrimary: false, wokeSecondary: false };
    }
    const now = this.nowFn();
    const canWake = (connected, connecting, timer, meta) =>
      !connected &&
      !connecting &&
      timer !== null &&
      meta !== null &&
      !meta.isRiskControl &&
      !meta.isAuthBlocked &&
      !meta.isFastFailover &&
      meta.dueAtMs - now > 500;

    const wakingPrimary = Boolean(
      wakePrimary &&
        canWake(
          this.primaryConnected,
          this._primaryConnecting,
          this.reconnectTimer,
          this._primaryReconnectMeta
        )
    );
    const wakingSecondary = Boolean(
      wakeSecondary &&
        this.config.wsDualActive &&
        canWake(
          this.secondaryConnected,
          this._secondaryConnecting,
          this.secondaryReconnectTimer,
          this._secondaryReconnectMeta
        )
    );

    if (!wakingPrimary && !wakingSecondary) {
      return { wokePrimary: false, wokeSecondary: false };
    }

    const primaryRemainingMs = wakingPrimary
      ? Math.max(0, Math.round(this._primaryReconnectMeta.dueAtMs - now))
      : null;
    const secondaryRemainingMs = wakingSecondary
      ? Math.max(0, Math.round(this._secondaryReconnectMeta.dueAtMs - now))
      : null;

    this.logger.info(
      "Room/get_info recovered after poll failure; waking sleeping WS reconnect timers.",
      {
        recovered_after_errors: recoveredAfterErrors,
        waking_primary: wakingPrimary,
        waking_secondary: wakingSecondary,
        primary_remaining_ms: primaryRemainingMs,
        secondary_remaining_ms: secondaryRemainingMs,
      }
    );

    if (wakingPrimary) {
      this._clearReconnectTimer();
      this.backoffAttempt = 0;
      const expectedGen = this.generationId;
      this._primaryReconnectMeta = {
        reason: "poll_recovery_wake",
        scheduledAtMs: now,
        dueAtMs: now,
        isRiskControl: false,
        isFastFailover: true,
      };
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this._primaryReconnectMeta = null;
        if (this.stopped || expectedGen !== this.generationId) return;
        void this.connectOnce().catch((err) => {
          this.logger.error(
            "Poll-recovery primary reconnect failed.",
            formatErrorDetails(err, this.credManager.getSecretsForRedaction())
          );
        });
      }, 0);
    }

    if (wakingSecondary) {
      this._clearSecondaryReconnectTimer();
      this.secondaryBackoffAttempt = 0;
      const expectedGen = this.secondaryGenerationId;
      const secDelayMs = wakingPrimary ? 1500 : 0;
      this._secondaryReconnectMeta = {
        reason: "poll_recovery_wake",
        scheduledAtMs: now,
        dueAtMs: now + secDelayMs,
        isRiskControl: false,
        isFastFailover: true,
      };
      this.secondaryReconnectTimer = setTimeout(() => {
        this.secondaryReconnectTimer = null;
        this._secondaryReconnectMeta = null;
        if (this.stopped || expectedGen !== this.secondaryGenerationId) return;
        void this._connectSecondary().catch((err) => {
          this.logger.error(
            "Poll-recovery secondary reconnect failed.",
            formatErrorDetails(err, this.credManager.getSecretsForRedaction())
          );
        });
      }, secDelayMs);
    }

    return { wokePrimary: wakingPrimary, wokeSecondary: wakingSecondary };
  }

  _scheduleFastFailover({ role = "primary", batch, nextAddress, reason, details = {} }) {
    if (this.stopped) return;
    const isPrimary = role === "primary";
    if (isPrimary) {
      this._clearReconnectTimer();
    } else {
      this._clearSecondaryReconnectTimer();
    }
    const expectedGen = isPrimary ? this.generationId : this.secondaryGenerationId;
    const delayMs = 200;
    const now = this.nowFn();
    const meta = {
      reason,
      scheduledAtMs: now,
      dueAtMs: now + delayMs,
      isRiskControl: false,
      isFastFailover: true,
    };

    this.logger.warn("WS handshake failed before welcome; fast-failing over with current token.", {
      role,
      reason,
      delay_ms: delayMs,
      generation_id: expectedGen,
      next_address: nextAddress,
      ...details,
    });

    const timer = setTimeout(() => {
      if (isPrimary) {
        this.reconnectTimer = null;
        this._primaryReconnectMeta = null;
        if (this.stopped || expectedGen !== this.generationId) return;
        void this.connectOnce({ reuseBatch: batch, addressOverride: nextAddress }).catch((err) => {
          this.logger.error(
            "Fast-failover connectOnce failed.",
            formatErrorDetails(err, this.credManager.getSecretsForRedaction())
          );
        });
      } else {
        this.secondaryReconnectTimer = null;
        this._secondaryReconnectMeta = null;
        if (this.stopped || expectedGen !== this.secondaryGenerationId) return;
        void this._connectSecondary({ reuseBatch: batch, addressOverride: nextAddress }).catch((err) => {
          this.logger.error(
            "Secondary fast-failover reconnect failed.",
            formatErrorDetails(err, this.credManager.getSecretsForRedaction())
          );
        });
      }
    }, delayMs);

    if (isPrimary) {
      this.reconnectTimer = timer;
      this._primaryReconnectMeta = meta;
    } else {
      this.secondaryReconnectTimer = timer;
      this._secondaryReconnectMeta = meta;
    }
  }

  _scheduleReconnect(reason, delayMsOverride = null, details = {}) {
    if (this.stopped) return;
    this._clearReconnectTimer();
    const now = this.nowFn();
    const { delayMs, capMs, staggered } = this._computeReconnectDelayMs({
      role: "primary",
      attempt: this.backoffAttempt,
      delayMsOverride,
      nowMs: now,
    });
    this.backoffAttempt += 1;
    const expectedGen = this.generationId;
    const isRiskControl = String(reason || "").startsWith("risk_control_");
    this._primaryReconnectMeta = {
      reason,
      scheduledAtMs: now,
      dueAtMs: now + delayMs,
      isRiskControl,
      isAuthBlocked: reason === "auth_required",
      isFastFailover: false,
    };

    this.logger.warn("Scheduling WS reconnect with fresh getDanmuInfo token.", {
      role: "primary",
      reason,
      delay_ms: delayMs,
      backoff_cap_ms: capMs,
      staggered,
      attempt: this.backoffAttempt,
      generation_id: expectedGen,
      ...details,
    });

    // Intentionally NOT .unref() so Node stays alive through reconnect backoff!
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._primaryReconnectMeta = null;
      if (this.stopped || expectedGen !== this.generationId) return;
      void this.connectOnce().catch((err) => {
        this.logger.error(
          "Reconnect attempt failed.",
          formatErrorDetails(err, this.credManager.getSecretsForRedaction())
        );
      });
    }, delayMs);
  }

  _scheduleSecondaryReconnect(reason, delayMsOverride = null, details = {}) {
    if (this.stopped || !this.config.wsDualActive) return;
    this._clearSecondaryReconnectTimer();
    const now = this.nowFn();
    const { delayMs, capMs, staggered } = this._computeReconnectDelayMs({
      role: "secondary",
      attempt: this.secondaryBackoffAttempt,
      delayMsOverride,
      nowMs: now,
    });
    this.secondaryBackoffAttempt += 1;
    const expectedGen = this.secondaryGenerationId;
    const isRiskControl = String(reason || "").startsWith("risk_control_");
    this._secondaryReconnectMeta = {
      reason,
      scheduledAtMs: now,
      dueAtMs: now + delayMs,
      isRiskControl,
      isAuthBlocked: reason === "auth_required",
      isFastFailover: false,
    };

    this.logger.warn("Scheduling secondary WS reconnect with fresh getDanmuInfo token.", {
      role: "secondary",
      reason,
      delay_ms: delayMs,
      backoff_cap_ms: capMs,
      staggered,
      attempt: this.secondaryBackoffAttempt,
      generation_id: expectedGen,
      ...details,
    });

    this.secondaryReconnectTimer = setTimeout(() => {
      this.secondaryReconnectTimer = null;
      this._secondaryReconnectMeta = null;
      if (this.stopped || expectedGen !== this.secondaryGenerationId) return;
      void this._connectSecondary().catch((err) => {
        this.logger.error(
          "Secondary reconnect attempt failed.",
          formatErrorDetails(err, this.credManager.getSecretsForRedaction())
        );
      });
    }, delayMs);
  }

  _closeWsInstance(ws) {
    if (!ws) return;
    ws._handoffActive = false;
    ws._retiringForHandoff = true;
    try {
      ws._cancelWelcomeTimeout?.();
    } catch {
      // ignore timer cleanup errors
    }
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
    const prevConnected = this.wsConnected;
    this.primaryConnected = false;
    this._syncConnectedFlag();
    if (prevConnected && !this.wsConnected) {
      this.wsDisconnectedSinceMs ??= this.nowFn();
    }
  }

  _closeSecondaryWs({ recordCleanReason = null } = {}) {
    if (recordCleanReason && this.secondaryTelemetry && this.secondaryAddress) {
      const now = this.nowFn();
      const connectedMs =
        this.secondaryTelemetry.welcomeAtMs !== null
          ? Math.max(0, now - this.secondaryTelemetry.welcomeAtMs)
          : 0;
      this.hostSelector.recordDisconnect(this.secondaryAddress, {
        connectedMs,
        welcomeReceived: this.secondaryConnected,
        decodedMsgsReceived: this.secondaryTelemetry.decodedMsgsReceived,
        reason: recordCleanReason,
        nowMs: now,
      });
    }
    if (this.secondaryWs) {
      this._closeWsInstance(this.secondaryWs);
      this.secondaryWs = null;
    }
    const prevConnected = this.wsConnected;
    this.secondaryConnected = false;
    this._syncConnectedFlag();
    if (prevConnected && !this.wsConnected) {
      this.wsDisconnectedSinceMs ??= this.nowFn();
    }
  }

  async _fetchFreshDanmuInfo(effectiveCreds) {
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
    return { wbi, danmuInfo };
  }

  async _createAndWireWsInstance({
    gen,
    effectiveCreds,
    awaitLiveAck = false,
    role = "primary",
    danmuInfoOverride = null,
    addressOverride = null,
    ackTimeoutMsOverride = null,
  }) {
    if (!effectiveCreds && !this.config.allowAnonymousFallback) {
      throw new AuthRequiredError(
        `Anonymous WebSocket fallback is disabled (ALLOW_ANONYMOUS_FALLBACK=false) and valid credentials are unavailable (auth_status=${this.credManager.authStatus}).`
      );
    }
    this._ensureDiagnosticsStarted();

    const danmuInfo = danmuInfoOverride || (await this._fetchFreshDanmuInfo(effectiveCreds)).danmuInfo;
    const isPrimary = role === "primary";
    const siblingAddress = isPrimary
      ? this.secondaryWs
        ? this.secondaryAddress
        : null
      : this.activeWs
        ? this.primaryAddress
        : null;
    const address =
      addressOverride ||
      this.hostSelector.rankCandidates(danmuInfo.addresses, {
        excludeAddresses: siblingAddress ? [siblingAddress] : [],
        lastAddress: isPrimary ? this.primaryAddress : this.secondaryAddress,
        preferDifferentClusterFrom: siblingAddress,
        strictExclude: !isPrimary,
        nowMs: this.nowFn(),
      })[0];
    if (!address) {
      throw new Error(`No candidate WebSocket host available for ${role}`);
    }

    this.hostSelector.recordAttempt(address, this.nowFn());
    const uidNum = effectiveCreds?.DedeUserID ? Number(effectiveCreds.DedeUserID) : 0;
    const buvid = effectiveCreds?.buvid3 || undefined;

    const telemetry = {
      role,
      gen,
      address,
      cluster: getHostCluster(address),
      localPort: null,
      localAddress: null,
      openedAtMs: null,
      joinSentAtMs: null,
      welcomeAtMs: null,
      welcomeRttMs: null,
      lastHeartbeatSentMs: null,
      lastHeartbeatReplyMs: null,
      lastHeartbeatRttMs: null,
      maxHeartbeatRttMs: null,
      heartbeatsSent: 0,
      heartbeatsReceived: 0,
      lastRawFrameMs: null,
      lastRawFrameBytes: null,
      rawFramesReceived: 0,
      lastDecodedMsgMs: null,
      decodedMsgsReceived: 0,
      businessEventsReceived: 0,
      _lastDiagRawFrames: 0,
      _lastDiagDecodedMsgs: 0,
    };

    const BUSINESS_CMDS = new Set([
      "DANMU_MSG",
      "DANMU_MSG_MIRROR",
      "SEND_GIFT",
      "SEND_GIFT_V2",
      "SUPER_CHAT_MESSAGE",
      "SUPER_CHAT_MESSAGE_JPN",
      "USER_TOAST_MSG",
      "USER_TOAST_MSG_V2",
    ]);
    const DISCONNECT_PRIORITY = {
      ws_closed: 1,
      ws_error: 2,
      ws_welcome_timeout: 3,
      ws_heartbeat_timeout: 3,
    };

    let authAcceptedSeen = false;
    let authRejectedSeen = false;
    let transportOpened = false;
    let ended = false;
    let rawClose = null;
    let rawError = null;
    let liveResolve;
    let liveReject;
    let ackTimeout = null;
    let welcomeTimeout = null;
    let livePromise = null;
    let pendingDisconnectReason = null;
    let pendingDisconnectPriority = 0;
    let pendingDisconnectScheduled = false;

    const effectiveAckTimeoutMs = ackTimeoutMsOverride ?? this.liveAckTimeoutMs;
    if (awaitLiveAck) {
      livePromise = new Promise((resolve, reject) => {
        liveResolve = resolve;
        liveReject = reject;
      });
      ackTimeout = setTimeout(() => {
        liveReject(new Error("Candidate WS timed out waiting for room enter welcome (op=8, code=0)"));
      }, effectiveAckTimeoutMs);
    }

    const wrappedCreateWs = wrapCreateWebSocketWithAuthCheck(this.createWebSocket, {
      nowFn: this.nowFn,
      onTransportClose: (ev) => {
        if (!rawClose || ev?.code !== undefined) {
          rawClose = ev;
        }
      },
      onTransportError: (ev) => {
        rawError ??= ev;
      },
      onSendPacket: ({ op, tsMs }) => {
        if (op === 7 && telemetry.joinSentAtMs === null) {
          telemetry.joinSentAtMs = tsMs;
        } else if (op === 2) {
          telemetry.lastHeartbeatSentMs = tsMs;
          telemetry.heartbeatsSent += 1;
        }
      },
      onRawFrame: ({ bytes, tsMs }) => {
        telemetry.lastRawFrameMs = tsMs;
        telemetry.lastRawFrameBytes = bytes;
        telemetry.rawFramesReceived += 1;
      },
      onAuthAccepted: () => {
        authAcceptedSeen = true;
      },
      onAuthRejected: (res) => {
        authRejectedSeen = true;
        if (welcomeTimeout) {
          clearTimeout(welcomeTimeout);
          welcomeTimeout = null;
        }
        this.logger.error("WebSocket join welcome (op=8) rejected by server.", {
          role,
          generation_id: gen,
          address,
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

    const refreshLocalEndpoint = () => {
      if (telemetry.localPort !== null) return;
      const rawWs = keep.connection?.ws?._rawWs;
      const ep = this.undiciDiag.getLocalEndpoint(rawWs);
      if (ep) {
        telemetry.localAddress = ep.local_address;
        telemetry.localPort = ep.local_port;
      }
    };

    const finishDisconnect = (reason) => {
      if (ended) return;
      ended = true;
      if (welcomeTimeout) {
        clearTimeout(welcomeTimeout);
        welcomeTimeout = null;
      }
      if (awaitLiveAck) {
        clearTimeout(ackTimeout);
        liveReject(new Error(`Candidate WS disconnected before live ack (${reason})`));
      }
      const activeGen = isPrimary ? this.generationId : this.secondaryGenerationId;
      if (gen !== activeGen || this.stopped || keep._retiringForHandoff) return;

      const now = this.nowFn();
      const connectedMs =
        telemetry.welcomeAtMs !== null ? Math.max(0, now - telemetry.welcomeAtMs) : 0;
      this.hostSelector.recordDisconnect(address, {
        connectedMs,
        welcomeReceived: authAcceptedSeen,
        decodedMsgsReceived: telemetry.decodedMsgsReceived,
        reason,
        nowMs: now,
      });

      this._closeWsInstance(keep);
      if (isPrimary) {
        this.primaryConnected = false;
      } else {
        this.secondaryConnected = false;
      }
      const anyConnected = this._syncConnectedFlag();
      if (!anyConnected) {
        this.wsDisconnectedSinceMs ??= now;
        this.recorder.recordConnectionGap(reason, now);
      }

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

      let undiciSocketError = null;
      if (reason === "ws_error" || (reason === "ws_closed" && rawClose?.code === 1006)) {
        const uErr = this.undiciDiag.consumeRecentError(now, 2500);
        if (uErr) {
          const uRawText =
            uErr.code && uErr.message
              ? uErr.message.includes(uErr.code)
                ? uErr.message
                : `${uErr.code}: ${uErr.message}`
              : String(uErr.code || uErr.message || "");
          const safeUText = uRawText ? redactSecrets(uRawText, secrets) : null;
          undiciSocketError = {
            code: uErr.code,
            syscall: uErr.syscall,
            message: safeUText,
          };
          if (!transportError && safeUText) {
            transportError = safeUText;
          }
        }
      }

      const elStats = this.eventLoopObserver.peek();
      const ioStats = this.recorder.getIoStats();
      const lockStats = this.dirLock.getStats();

      const details = {
        role,
        address,
        cluster: telemetry.cluster,
        local_port: telemetry.localPort,
        transport_opened: transportOpened,
        welcome_received: authAcceptedSeen,
        connected_ms: telemetry.welcomeAtMs !== null ? connectedMs : null,
        welcome_rtt_ms: telemetry.welcomeRttMs,
        last_heartbeat_sent_age_ms:
          telemetry.lastHeartbeatSentMs === null ? null : Math.max(0, now - telemetry.lastHeartbeatSentMs),
        last_heartbeat_age_ms:
          telemetry.lastHeartbeatReplyMs === null ? null : Math.max(0, now - telemetry.lastHeartbeatReplyMs),
        last_heartbeat_rtt_ms: telemetry.lastHeartbeatRttMs,
        max_heartbeat_rtt_ms: telemetry.maxHeartbeatRttMs,
        heartbeats_sent: telemetry.heartbeatsSent,
        heartbeats_received: telemetry.heartbeatsReceived,
        last_raw_frame_age_ms:
          telemetry.lastRawFrameMs === null ? null : Math.max(0, now - telemetry.lastRawFrameMs),
        last_raw_frame_bytes: telemetry.lastRawFrameBytes,
        raw_frames_received: telemetry.rawFramesReceived,
        last_decoded_msg_age_ms:
          telemetry.lastDecodedMsgMs === null ? null : Math.max(0, now - telemetry.lastDecodedMsgMs),
        decoded_msgs_received: telemetry.decodedMsgsReceived,
        business_events_received: telemetry.businessEventsReceived,
        close_code: rawClose?.code ?? null,
        close_reason: closeReason,
        was_clean: rawClose?.wasClean ?? null,
        transport_error: transportError,
        undici_socket_error: undiciSocketError,
        event_loop_p99_ms: elStats.p99_ms,
        event_loop_max_ms: elStats.max_ms,
        last_flush_ms: ioStats.last_flush_ms,
        max_flush_ms: ioStats.max_flush_ms,
        slow_flush_count: ioStats.slow_flush_count,
        last_lock_renew_ms: lockStats.last_renew_ms,
        max_lock_renew_ms: lockStats.max_renew_ms,
      };

      const batch = isPrimary ? this._primaryDanmuBatch : this._secondaryDanmuBatch;
      const otherActiveAddr = isPrimary
        ? this.secondaryWs
          ? this.secondaryAddress
          : null
        : this.activeWs
          ? this.primaryAddress
          : null;

      if (
        !authAcceptedSeen &&
        !authRejectedSeen &&
        batch &&
        now - batch.fetchedAtMs < 60_000
      ) {
        batch.tried.add(address);
        const excludes = [...batch.tried];
        if (otherActiveAddr) excludes.push(otherActiveAddr);
        const remaining = this.hostSelector.rankCandidates(batch.danmuInfo.addresses, {
          excludeAddresses: excludes,
          lastAddress: address,
          preferDifferentClusterFrom: otherActiveAddr,
          strictExclude: true,
          nowMs: now,
        });
        if (remaining.length > 0) {
          this.writeHealthFile();
          this._scheduleFastFailover({
            role,
            batch,
            nextAddress: remaining[0],
            reason,
            details,
          });
          return;
        }
      }

      if (isPrimary) {
        this._primaryDanmuBatch = null;
        this.writeHealthFile();
        this._scheduleReconnect(reason, null, details);
      } else {
        this._secondaryDanmuBatch = null;
        this.writeHealthFile();
        this._scheduleSecondaryReconnect(reason, null, details);
      }
    };

    const scheduleDisconnect = (reason) => {
      if (ended) return;
      const prio = DISCONNECT_PRIORITY[reason] ?? 1;
      if (!pendingDisconnectScheduled || prio >= pendingDisconnectPriority) {
        pendingDisconnectReason = reason;
        pendingDisconnectPriority = prio;
      }
      if (!pendingDisconnectScheduled) {
        pendingDisconnectScheduled = true;
        queueMicrotask(() => {
          finishDisconnect(pendingDisconnectReason || reason);
        });
      }
    };

    if (!awaitLiveAck && this.liveAckTimeoutMs > 0) {
      welcomeTimeout = setTimeout(() => {
        welcomeTimeout = null;
        if (!authAcceptedSeen && !ended) {
          scheduleDisconnect("ws_welcome_timeout");
        }
      }, this.liveAckTimeoutMs);
    }
    keep._cancelWelcomeTimeout = () => {
      if (welcomeTimeout) {
        clearTimeout(welcomeTimeout);
        welcomeTimeout = null;
      }
    };

    keep.addEventListener("open", () => {
      if (ended || this.stopped || keep._retiringForHandoff) return;
      const now = this.nowFn();
      transportOpened = true;
      telemetry.openedAtMs = now;
      refreshLocalEndpoint();
      this.logger.info("WebSocket transport opened; awaiting room welcome (op=8 code=0).", {
        role,
        generation_id: gen,
        room_id: this.realRoomId,
        address,
        local_port: telemetry.localPort,
      });
    });

    keep.addEventListener("live", () => {
      if (ended || this.stopped || keep._retiringForHandoff) return;
      if (!authAcceptedSeen) return;
      if (welcomeTimeout) {
        clearTimeout(welcomeTimeout);
        welcomeTimeout = null;
      }
      const now = this.nowFn();
      refreshLocalEndpoint();
      telemetry.welcomeAtMs = now;
      telemetry.welcomeRttMs =
        telemetry.joinSentAtMs !== null
          ? Math.max(0, now - telemetry.joinSentAtMs)
          : telemetry.openedAtMs !== null
            ? Math.max(0, now - telemetry.openedAtMs)
            : null;
      this.hostSelector.recordWelcome(address, {
        welcomeRttMs: telemetry.welcomeRttMs,
        nowMs: now,
      });

      if (awaitLiveAck) {
        clearTimeout(ackTimeout);
        liveResolve({ keep, address, token: danmuInfo.token, gen, telemetry, danmuInfo });
        return;
      }

      const expectedGen = isPrimary ? this.generationId : this.secondaryGenerationId;
      if (gen !== expectedGen) return;

      const wasDisconnected = !this.wsConnected;
      if (isPrimary) {
        this.primaryConnected = true;
        this.primaryAddress = address;
        this.primaryTelemetry = telemetry;
        this.backoffAttempt = 0;
        this._primaryDanmuBatch = null;
      } else {
        this.secondaryConnected = true;
        this.secondaryAddress = address;
        this.secondaryTelemetry = telemetry;
        this.secondaryBackoffAttempt = 0;
        this._secondaryDanmuBatch = null;
      }
      this._syncConnectedFlag();
      const disconnectedMs =
        this.wsDisconnectedSinceMs === null ? null : Math.max(0, now - this.wsDisconnectedSinceMs);
      this.wsDisconnectedSinceMs = null;
      this.lastWsHeartbeatAtMs = Math.max(this.lastWsHeartbeatAtMs || 0, now);

      if (isPrimary || wasDisconnected) {
        this.recorder.recordConnectionOpen(now);
      }

      this.logger.info(
        isPrimary ? "WebSocket room welcome accepted." : "Secondary WebSocket room welcome accepted.",
        {
          role,
          generation_id: gen,
          address,
          cluster: telemetry.cluster,
          local_port: telemetry.localPort,
          welcome_rtt_ms: telemetry.welcomeRttMs,
          disconnected_ms: disconnectedMs,
        }
      );
      this.writeHealthFile();
    });

    keep.addEventListener("heartbeat", (ev) => {
      const expectedGen = isPrimary ? this.generationId : this.secondaryGenerationId;
      if (ended || gen !== expectedGen || this.stopped || keep._retiringForHandoff) return;
      const now = this.nowFn();
      const hbRttMs =
        telemetry.lastHeartbeatSentMs !== null
          ? Math.max(0, now - telemetry.lastHeartbeatSentMs)
          : null;
      telemetry.lastHeartbeatReplyMs = now;
      telemetry.lastHeartbeatRttMs = hbRttMs;
      telemetry.heartbeatsReceived += 1;
      if (
        hbRttMs !== null &&
        (telemetry.maxHeartbeatRttMs === null || hbRttMs > telemetry.maxHeartbeatRttMs)
      ) {
        telemetry.maxHeartbeatRttMs = hbRttMs;
      }
      if (hbRttMs !== null && hbRttMs > 3000) {
        this.logger.warn("High WS heartbeat RTT detected.", {
          role,
          generation_id: gen,
          address,
          local_port: telemetry.localPort,
          heartbeat_rtt_ms: hbRttMs,
        });
      }
      this.lastWsHeartbeatAtMs = Math.max(this.lastWsHeartbeatAtMs || 0, now);
      if (isPrimary || !this.primaryConnected) {
        this.recorder.recordHeartbeat(ev.data, now);
      }
    });

    keep.addEventListener("msg", (ev) => {
      if (this.stopped) return;
      const expectedGen = isPrimary ? this.generationId : this.secondaryGenerationId;
      if (gen !== expectedGen && !keep._handoffActive) return;
      const now = this.nowFn();
      telemetry.lastDecodedMsgMs = now;
      telemetry.decodedMsgsReceived += 1;
      const payload = ev.data;
      const cmd = String(payload?.cmd || payload?.msg?.cmd || "UNKNOWN");
      if (!this.dedupRing.shouldEmit(gen, cmd, payload)) {
        return;
      }
      if (BUSINESS_CMDS.has(cmd)) {
        telemetry.businessEventsReceived += 1;
      }
      this.recorder.handleRawCommand(cmd, payload, now, {
        onRequestRoomCheck: () => this.verifyAndPollRoom(),
      });
    });

    // The SDK synchronously emits close before its more specific timeout or error event.
    // Merge all terminal events in one microtask with priority so OS error + close(1006) are preserved together.
    keep.addEventListener("close", () => scheduleDisconnect("ws_closed"));
    keep.addEventListener("timeout", () => scheduleDisconnect("ws_heartbeat_timeout"));
    keep.addEventListener("e", () => scheduleDisconnect("ws_error"));

    if (awaitLiveAck) {
      try {
        await livePromise;
      } catch (err) {
        clearTimeout(ackTimeout);
        this._closeWsInstance(keep);
        throw err;
      }
    }

    return { generationId: gen, address, token: danmuInfo.token, keep, danmuInfo, telemetry };
  }

  async connectOnce({ reuseBatch = null, addressOverride = null } = {}) {
    if (this.stopped) return null;
    this._ensureDiagnosticsStarted();
    const gen = ++this._nextGenSeq;
    this.generationId = gen;
    this._primaryConnecting = true;
    this._clearReconnectTimer();
    this._closeActiveWs();

    try {
      let danmuInfo = null;
      const effectiveCreds = this._resolveWsCreds();
      if (reuseBatch) {
        danmuInfo = reuseBatch.danmuInfo;
      } else {
        await this.verifyAndPollRoom({
          wakePrimaryOnRecovery: false,
          wakeSecondaryOnRecovery: true,
        });
        danmuInfo = (await this._fetchFreshDanmuInfo(effectiveCreds)).danmuInfo;
      }

      const excluded = new Set(reuseBatch ? Array.from(reuseBatch.tried) : []);
      if (this.secondaryWs && this.secondaryAddress) {
        excluded.add(this.secondaryAddress);
      }
      const ranked = this.hostSelector.rankCandidates(danmuInfo.addresses, {
        excludeAddresses: Array.from(excluded),
        lastAddress: this.primaryAddress,
        preferDifferentClusterFrom:
          this.secondaryWs && this.secondaryAddress ? this.secondaryAddress : null,
        strictExclude: Boolean(reuseBatch),
        nowMs: this.nowFn(),
      });
      const chosenAddress = addressOverride || ranked[0] || danmuInfo.addresses[0];

      const res = await this._createAndWireWsInstance({
        gen,
        effectiveCreds,
        awaitLiveAck: false,
        role: "primary",
        danmuInfoOverride: danmuInfo,
        addressOverride: chosenAddress,
      });

      if (this.stopped || gen !== this.generationId) {
        this._closeWsInstance(res.keep);
        return null;
      }
      this.activeWs = res.keep;
      this.primaryAddress = res.address;
      this.primaryTelemetry = res.telemetry;

      if (reuseBatch) {
        reuseBatch.tried.add(res.address);
        this._primaryDanmuBatch = reuseBatch;
      } else {
        this._primaryDanmuBatch = {
          danmuInfo,
          fetchedAtMs: this.nowFn(),
          tried: new Set([res.address]),
        };
      }

      if (
        this.config.wsDualActive &&
        !this.secondaryWs &&
        !this.secondaryReconnectTimer &&
        !reuseBatch
      ) {
        void this._connectSecondary({
          effectiveCreds,
          reuseDanmuInfo: danmuInfo,
        }).catch((err) => {
          this.logger.warn(
            "Dual-WS initial secondary connect warning.",
            formatErrorDetails(err, this.credManager.getSecretsForRedaction())
          );
        });
      }
      return res;
    } catch (err) {
      if (this.stopped || gen !== this.generationId) return null;
      this._primaryDanmuBatch = null;
      if (err instanceof AuthRequiredError) {
        this.primaryConnected = false;
        this._syncConnectedFlag();
        const now = this.nowFn();
        if (!this.wsConnected) {
          this.wsDisconnectedSinceMs ??= now;
          this.recorder.recordConnectionGap("auth_required", now);
        }
        this.logger.error(
          "Refusing anonymous WS reconnect because ALLOW_ANONYMOUS_FALLBACK=false; waiting for valid credentials.",
          {
            role: "primary",
            generation_id: gen,
            auth_status: this.credManager.authStatus,
            retry_delay_ms: this.authRequiredRetryDelayMs,
          }
        );
        this.writeHealthFile();
        this._scheduleReconnect("auth_required", this.authRequiredRetryDelayMs);
        return null;
      }
      if (err instanceof BilibiliRiskControlError) {
        this.wbiKeys = null;
        const cooldownMs = (err.retryAfterSec || 240) * 1000;
        if (!this.wsConnected) {
          this.recorder.recordConnectionGap(`risk_control_${err.code}`, this.nowFn());
        }
        this.logger.error("Risk control hit during getDanmuInfo; entering cooldown.", {
          role: "primary",
          code: err.code,
          cooldown_ms: cooldownMs,
        });
        this._scheduleReconnect(`risk_control_${err.code}`, cooldownMs);
        return null;
      }
      this.primaryConnected = false;
      this._syncConnectedFlag();
      if (!this.wsConnected) {
        if (this.wsDisconnectedSinceMs === null) {
          this.wsDisconnectedSinceMs = this.nowFn();
        }
        this.recorder.recordConnectionGap("connect_error", this.nowFn());
      }
      this.logger.error("Failed connecting to Bilibili live room.", {
        role: "primary",
        generation_id: gen,
        ...formatErrorDetails(err, this.credManager.getSecretsForRedaction()),
      });
      this._scheduleReconnect("connect_error");
      return null;
    } finally {
      if (gen === this.generationId) {
        this._primaryConnecting = false;
      }
    }
  }

  async _connectSecondary({
    effectiveCreds = undefined,
    reuseDanmuInfo = null,
    reuseBatch = null,
    addressOverride = null,
  } = {}) {
    if (this.stopped || !this.config.wsDualActive) return null;
    this._ensureDiagnosticsStarted();
    const gen = ++this._nextGenSeq;
    this.secondaryGenerationId = gen;
    this._secondaryConnecting = true;
    this._clearSecondaryReconnectTimer();
    this._closeSecondaryWs();

    try {
      const creds = this._resolveWsCreds(effectiveCreds);
      const danmuInfo = reuseBatch
        ? reuseBatch.danmuInfo
        : reuseDanmuInfo || (await this._fetchFreshDanmuInfo(creds)).danmuInfo;

      const excluded = new Set(reuseBatch ? Array.from(reuseBatch.tried) : []);
      if (this.primaryAddress) {
        excluded.add(this.primaryAddress);
      }
      const ranked = this.hostSelector.rankCandidates(danmuInfo.addresses, {
        excludeAddresses: Array.from(excluded),
        lastAddress: this.secondaryAddress,
        preferDifferentClusterFrom: this.primaryAddress,
        strictExclude: true,
        nowMs: this.nowFn(),
      });
      const chosenAddress = addressOverride || ranked[0] || null;
      if (!chosenAddress) {
        this._secondaryDanmuBatch = null;
        this.secondaryConnected = false;
        this._syncConnectedFlag();
        const delayOverride = Math.min(
          this.noAlternateHostMaxDelayMs,
          this.noAlternateHostBaseDelayMs * Math.pow(2, Math.min(this.secondaryBackoffAttempt, 4))
        );
        this.logger.info(
          "Dual-WS secondary deferred: no alternate host available in getDanmuInfo host_list; scheduling backoff recheck.",
          {
            generation_id: gen,
            primary_address: this.primaryAddress,
            delay_ms: delayOverride,
            attempt: this.secondaryBackoffAttempt + 1,
          }
        );
        this._scheduleSecondaryReconnect("no_alternate_host", delayOverride, {
          primary_address: this.primaryAddress,
        });
        return null;
      }

      const res = await this._createAndWireWsInstance({
        gen,
        effectiveCreds: creds,
        awaitLiveAck: false,
        role: "secondary",
        danmuInfoOverride: danmuInfo,
        addressOverride: chosenAddress,
      });

      if (this.stopped || gen !== this.secondaryGenerationId) {
        this._closeWsInstance(res.keep);
        return null;
      }
      this.secondaryWs = res.keep;
      this.secondaryAddress = res.address;
      this.secondaryTelemetry = res.telemetry;

      if (reuseBatch) {
        reuseBatch.tried.add(res.address);
        this._secondaryDanmuBatch = reuseBatch;
      } else {
        this._secondaryDanmuBatch = {
          danmuInfo,
          fetchedAtMs: this.nowFn(),
          tried: new Set([res.address]),
        };
      }
      return res;
    } catch (err) {
      if (this.stopped || gen !== this.secondaryGenerationId) return null;
      this._secondaryDanmuBatch = null;
      if (err instanceof AuthRequiredError) {
        this.secondaryConnected = false;
        this._syncConnectedFlag();
        const now = this.nowFn();
        if (!this.wsConnected) {
          this.wsDisconnectedSinceMs ??= now;
          this.recorder.recordConnectionGap("auth_required", now);
        }
        this.logger.error(
          "Refusing anonymous secondary WS reconnect because ALLOW_ANONYMOUS_FALLBACK=false; waiting for valid credentials.",
          {
            role: "secondary",
            generation_id: gen,
            auth_status: this.credManager.authStatus,
            retry_delay_ms: this.authRequiredRetryDelayMs,
          }
        );
        this.writeHealthFile();
        this._scheduleSecondaryReconnect("auth_required", this.authRequiredRetryDelayMs);
        return null;
      }
      if (err instanceof BilibiliRiskControlError) {
        this.wbiKeys = null;
        const cooldownMs = (err.retryAfterSec || 240) * 1000;
        if (!this.wsConnected) {
          this.recorder.recordConnectionGap(`risk_control_${err.code}`, this.nowFn());
        }
        this.logger.error("Risk control hit during secondary getDanmuInfo; entering cooldown.", {
          role: "secondary",
          code: err.code,
          cooldown_ms: cooldownMs,
        });
        this._scheduleSecondaryReconnect(`risk_control_${err.code}`, cooldownMs);
        return null;
      }
      this.secondaryConnected = false;
      this._syncConnectedFlag();
      if (!this.wsConnected) {
        this.wsDisconnectedSinceMs ??= this.nowFn();
        this.recorder.recordConnectionGap("connect_error", this.nowFn());
      }
      this.logger.warn("Secondary WebSocket connection failed.", {
        role: "secondary",
        generation_id: gen,
        ...formatErrorDetails(err, this.credManager.getSecretsForRedaction()),
      });
      this._scheduleSecondaryReconnect("connect_error");
      return null;
    } finally {
      if (gen === this.secondaryGenerationId) {
        this._secondaryConnecting = false;
      }
    }
  }

  /**
   * Zero-downtime / stage-then-commit connection swap:
   * Keeps existing healthy WS running while candidate authenticates with fresh WBI/getDanmuInfo + verifies
   * `op=8 code=0`. If candidate fails, tries remaining hosts with the same token before leaving old WS untouched.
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
    this._ensureDiagnosticsStarted();
    const oldWs = this.activeWs;
    const oldAddr = this.primaryAddress;
    const oldTel = this.primaryTelemetry;
    const oldConnected = this.primaryConnected;
    let credsToUse;
    try {
      credsToUse = this._resolveWsCreds(candidateCreds);
    } catch (err) {
      this.logger.error(
        "Refusing WS hot swap without valid credentials because ALLOW_ANONYMOUS_FALLBACK=false.",
        {
          reason,
          auth_status: this.credManager.authStatus,
        }
      );
      return { ok: false, error: err.message };
    }

    let danmuInfo;
    try {
      danmuInfo = (await this._fetchFreshDanmuInfo(credsToUse)).danmuInfo;
    } catch (err) {
      const errDetails = formatErrorDetails(err, this.credManager.getSecretsForRedaction());
      this.logger.warn("Failed fetching getDanmuInfo during hotSwapConnection; retaining existing healthy connection.", {
        reason,
        ...errDetails,
      });
      return { ok: false, error: errDetails.error };
    }

    const rankedCandidates = this.hostSelector.rankCandidates(danmuInfo.addresses, {
      lastAddress: oldAddr,
      nowMs: this.nowFn(),
    });
    const ackCapMs = Math.min(this.liveAckTimeoutMs, 8000);
    let candRes = null;
    let candGen = null;
    let lastErr = null;

    for (const candidateAddr of rankedCandidates) {
      candGen = ++this._nextGenSeq;
      try {
        candRes = await this._createAndWireWsInstance({
          gen: candGen,
          effectiveCreds: credsToUse,
          awaitLiveAck: true,
          role: "primary",
          danmuInfoOverride: danmuInfo,
          addressOverride: candidateAddr,
          ackTimeoutMsOverride: ackCapMs,
        });
        break;
      } catch (err) {
        lastErr = err;
        this.hostSelector.recordDisconnect(candidateAddr, {
          connectedMs: 0,
          welcomeReceived: false,
          decodedMsgsReceived: 0,
          reason: "hot_swap_candidate_failed",
          nowMs: this.nowFn(),
        });
        if (/op=8 rejected with code=/.test(err.message)) {
          break;
        }
      }
    }

    if (!candRes) {
      const errMsg = lastErr ? lastErr.message : "No healthy candidate WebSocket host";
      this.logger.warn("Candidate WS failed during hotSwapConnection; retaining existing healthy connection.", {
        reason,
        error: redactSecrets(errMsg, this.credManager.getSecretsForRedaction()),
      });
      return { ok: false, error: errMsg };
    }

    // Candidate proved op=8 code=0! Now commit candidate credentials atomically if staged.
    if (commitOnSuccess && candidateCreds) {
      await this.credManager.commitCredentials(candidateCreds, { navResult: commitNavResult });
      this.recorder.setAuthMode(this.credManager.getSafeSummary().auth_mode);
    }

    if (oldTel && oldAddr) {
      const nowSwap = this.nowFn();
      const connectedMs =
        oldTel.welcomeAtMs !== null ? Math.max(0, nowSwap - oldTel.welcomeAtMs) : 0;
      this.hostSelector.recordDisconnect(oldAddr, {
        connectedMs,
        welcomeReceived: oldConnected,
        decodedMsgsReceived: oldTel.decodedMsgsReceived,
        reason: "hot_swap",
        nowMs: nowSwap,
      });
    }

    if (oldWs) {
      oldWs._retiringForHandoff = true;
      oldWs._handoffActive = true;
    }
    candRes.keep._handoffActive = true;
    const wasDisconnected = !this.wsConnected;
    this._clearReconnectTimer();
    this.activeWs = candRes.keep;
    this.generationId = candGen;
    this.primaryConnected = true;
    this.primaryAddress = candRes.address;
    this.primaryTelemetry = candRes.telemetry;
    this._primaryDanmuBatch = null;
    this._syncConnectedFlag();
    const nowReady = this.nowFn();
    this.wsDisconnectedSinceMs = null;
    this.lastWsHeartbeatAtMs = Math.max(this.lastWsHeartbeatAtMs || 0, nowReady);
    this.backoffAttempt = 0;
    if (wasDisconnected || !this.recorder.transportConnected) {
      this.recorder.recordConnectionOpen(nowReady);
    }

    // Brief overlap window while multiset dedup prevents loss or double-counting
    if (oldWs && this.handoffOverlapMs > 0) {
      await new Promise((r) => setTimeout(r, this.handoffOverlapMs));
    }
    if (oldWs) {
      this._closeWsInstance(oldWs);
    }
    candRes.keep._handoffActive = false;

    if (this.config.wsDualActive) {
      this._closeSecondaryWs({ recordCleanReason: "hot_swap" });
      void this._connectSecondary({
        effectiveCreds: credsToUse,
        reuseDanmuInfo: danmuInfo,
      }).catch((err) => {
        this.logger.warn(
          "Dual-WS secondary refresh after hotSwap failed.",
          formatErrorDetails(err, this.credManager.getSecretsForRedaction())
        );
      });
    }

    this.writeHealthFile();
    this.logger.info("Completed zero-gap WebSocket hot swap.", {
      reason,
      generation_id: candGen,
      address: candRes.address,
      local_port: candRes.telemetry?.localPort ?? null,
      welcome_rtt_ms: candRes.telemetry?.welcomeRttMs ?? null,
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
        if (this.config.autoConnect) {
          await this.connectOnce();
        }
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

  _emitPeriodicDiagnostics() {
    if (this.stopped) return;
    const el = this.eventLoopObserver.sampleAndReset();
    const io = this.recorder.getIoStats();
    const lockStats = this.dirLock.getStats();

    if (el.max_ms !== null && el.max_ms > 250) {
      this.logger.warn("High Node event loop delay detected.", {
        event_loop_p99_ms: el.p99_ms,
        event_loop_max_ms: el.max_ms,
        event_loop_peak_max_ms: el.peak_max_ms,
        max_flush_ms: io.max_flush_ms,
        last_lock_renew_ms: lockStats.last_renew_ms,
      });
    }
    if (lockStats.last_renew_ms !== null && lockStats.last_renew_ms > 200) {
      this.logger.warn("Slow DataDirLock lease fsync detected.", {
        last_lock_renew_ms: lockStats.last_renew_ms,
        max_lock_renew_ms: lockStats.max_renew_ms,
        slow_renew_count: lockStats.slow_renew_count,
      });
    }

    if (this.recorder.state === "LIVE" && this.wsConnected) {
      const pTel = this.primaryTelemetry;
      const rawDelta = pTel ? pTel.rawFramesReceived - pTel._lastDiagRawFrames : 0;
      const msgDelta = pTel ? pTel.decodedMsgsReceived - pTel._lastDiagDecodedMsgs : 0;
      if (pTel) {
        pTel._lastDiagRawFrames = pTel.rawFramesReceived;
        pTel._lastDiagDecodedMsgs = pTel.decodedMsgsReceived;
      }
      const sTel = this.secondaryTelemetry;
      const secDelta = sTel ? sTel.rawFramesReceived - sTel._lastDiagRawFrames : 0;
      if (sTel) {
        sTel._lastDiagRawFrames = sTel.rawFramesReceived;
        sTel._lastDiagDecodedMsgs = sTel.decodedMsgsReceived;
      }
      this.logger.info("WS telemetry summary.", {
        generation_id: this.generationId,
        address: this.primaryAddress,
        local_port: pTel?.localPort ?? null,
        heartbeat_rtt_ms: pTel?.lastHeartbeatRttMs ?? null,
        raw_frames_delta: rawDelta,
        decoded_msgs_delta: msgDelta,
        secondary_address: this.config.wsDualActive ? this.secondaryAddress : undefined,
        secondary_local_port: this.config.wsDualActive ? sTel?.localPort ?? null : undefined,
        secondary_raw_frames_delta: this.config.wsDualActive ? secDelta : undefined,
        event_loop_p99_ms: el.p99_ms,
        event_loop_max_ms: el.max_ms,
        max_flush_ms: io.max_flush_ms,
        last_lock_renew_ms: lockStats.last_renew_ms,
      });
    }
  }

  async start() {
    this.dirLock.acquire();
    this._ensureDiagnosticsStarted();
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
      // and retry any sealed sessions missing PR receipt. If initial poll fails, defer recovery to the
      // first successful verifyAndPollRoom() call.
      this._startupRecoveryPending = true;
      let initialRoomInfo = null;
      try {
        initialRoomInfo = await fetchRoomInfo(this.config.roomId, {
          fetchImpl: this.fetchImpl,
          userAgent: this.config.userAgent,
          creds: this.credManager.getEffectiveCreds(),
        });
        this.lastRoomInfo = initialRoomInfo;
        this.realRoomId = initialRoomInfo.room_id || this.config.roomId;
        if (this.config.streamerUidMode === "auto") {
          if (!this.resolvedStreamerUid && initialRoomInfo.uid) {
            this.resolvedStreamerUid = initialRoomInfo.uid;
            this.recorder.setStreamerUid(initialRoomInfo.uid);
          } else if (
            this.resolvedStreamerUid &&
            String(this.resolvedStreamerUid) !== String(initialRoomInfo.uid)
          ) {
            throw new Error(
              `Room ${this.realRoomId} owner changed from ${this.resolvedStreamerUid} to ${initialRoomInfo.uid}`
            );
          }
        } else if (String(initialRoomInfo.uid) !== String(this.config.streamerUid)) {
          throw new Error(
            `Streamer UID mismatch for room ${this.realRoomId}: expected ${this.config.streamerUid}, got ${initialRoomInfo.uid}`
          );
        }
        this.recorder.setRoomId(this.realRoomId);
        await this._completeStartupRecovery(initialRoomInfo);
      } catch (err) {
        this.logger.warn(
          "Initial room probe / unsealed recovery warning; continuing startup.",
          formatErrorDetails(err, this.credManager.getSecretsForRedaction())
        );
      }

      if (this._startupRecoveryPending) {
        await this._retryUnsubmittedSealedPrs();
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
        void this.verifyAndPollRoom({
          wakePrimaryOnRecovery: true,
          wakeSecondaryOnRecovery: true,
        }).catch((err) => {
          this.logger.warn(
            "Room/get_info poll error.",
            formatErrorDetails(err, this.credManager.getSecretsForRedaction())
          );
        });
      }, pollMs);

      const cookieMs = this.config.cookieCheckIntervalHours * 3600 * 1000;
      this.cookieTimer = setInterval(() => {
        if (this.stopped) return;
        void this.checkAndRefreshCookiesNow().catch((err) => {
          this.logger.error(
            "Daily cookie refresh check error.",
            formatErrorDetails(err, this.credManager.getSecretsForRedaction())
          );
        });
      }, cookieMs);

      if (this.config.credWatchIntervalSec > 0) {
        this.credWatchTimer = setInterval(() => {
          if (this.stopped) return;
          if (this.credManager.hasDiskCredentialsChanged()) {
            void this.reloadCredentialsFromDisk("file_watch").catch((err) => {
              this.logger.warn(
                "Credentials file watcher reload error.",
                formatErrorDetails(err, this.credManager.getSecretsForRedaction())
              );
            });
          }
        }, this.config.credWatchIntervalSec * 1000);
      }

      this.healthTimer = setInterval(() => {
        if (this.stopped) return;
        this.writeHealthFile();
      }, 30_000);

      if (this.config.wsDiagnosticLogSec > 0) {
        this.diagTimer = setInterval(() => {
          this._emitPeriodicDiagnostics();
        }, this.config.wsDiagnosticLogSec * 1000);
      }

      this.writeHealthFile();
    } catch (err) {
      this.eventLoopObserver.stop();
      this.undiciDiag.stop();
      this.dirLock.release();
      throw err;
    }
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    this._clearReconnectTimer();
    this._clearSecondaryReconnectTimer();
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.cookieTimer) clearInterval(this.cookieTimer);
    if (this.healthTimer) clearInterval(this.healthTimer);
    if (this.credWatchTimer) clearInterval(this.credWatchTimer);
    if (this.diagTimer) clearInterval(this.diagTimer);
    this.pollTimer = null;
    this.cookieTimer = null;
    this.healthTimer = null;
    this.credWatchTimer = null;
    this.diagTimer = null;
    this._closeSecondaryWs({ recordCleanReason: "shutdown" });
    this._closeActiveWs();
    if (this.adminServer) {
      await this.adminServer.stop();
    }
    await this.recorder.shutdown({ sealOnExit: this.config.sealOnExit });
    this.writeHealthFile();
    this.eventLoopObserver.stop();
    this.undiciDiag.stop();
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

function normalizeEntryPath(filePath) {
  const resolved = path.resolve(String(filePath));
  let canonical = resolved;
  try {
    canonical = fs.realpathSync(resolved);
  } catch {
    // Fallback to resolved path if realpath is unavailable
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

export function isMainEntryModule({
  moduleUrl = import.meta.url,
  argv1 = process.argv[1],
  pmExecPath = process.env.pm_exec_path,
} = {}) {
  const selfPath = normalizeEntryPath(fileURLToPath(moduleUrl));
  if (Boolean(argv1) && normalizeEntryPath(argv1) === selfPath) {
    return true;
  }
  if (Boolean(pmExecPath) && normalizeEntryPath(pmExecPath) === selfPath) {
    return true;
  }
  return false;
}

if (isMainEntryModule()) {
  runCli().catch((err) => {
    process.stderr.write(`Fatal collector error: ${err.message}\n`);
    process.exit(1);
  });
}
