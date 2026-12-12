import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import zlib from "node:zlib";
import { SDK_VERSION, WS_VERSION, parseRawCommand } from "./events.mjs";

const CHAT_KINDS = new Set(["dm", "sticker"]);
const PAID_KINDS = new Set(["sc", "guard", "gift"]);
const EVENT_PRODUCING_CMDS = new Set([
  "DANMU_MSG",
  "DANMU_MSG_MIRROR",
  "SUPER_CHAT_MESSAGE",
  "SUPER_CHAT_MESSAGE_JPN",
  "SEND_GIFT",
  "SEND_GIFT_V2",
  "USER_TOAST_MSG",
  "USER_TOAST_MSG_V2",
]);

function normalizeOfficialLiveTimeSec(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
}

export function isSameOfficialLiveStream(existingLiveTimeSec, incomingLiveTimeSec) {
  const a = normalizeOfficialLiveTimeSec(existingLiveTimeSec);
  const b = normalizeOfficialLiveTimeSec(incomingLiveTimeSec);
  if (a === null || b === null) return null;
  return a === b;
}

export function formatTzDateParts(tsMs, timeZone = "Asia/Shanghai") {
  const dt = new Date(tsMs);
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = {};
  for (const p of fmt.formatToParts(dt)) {
    if (p.type !== "literal") parts[p.type] = p.value;
  }
  const offsetStr = timeZone === "Asia/Shanghai" ? "+08:00" : "Z";
  return {
    yearMonth: `${parts.year}-${parts.month}`,
    sessionBase: `${parts.year}${parts.month}${parts.day}-${parts.hour}${parts.minute}`,
    iso: `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offsetStr}`,
  };
}

export function writeJsonAtomic(filePath, doc) {
  const absPath = path.resolve(filePath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  const fd = fs.openSync(tmpPath, "w", 0o644);
  try {
    fs.writeSync(fd, `${JSON.stringify(doc, null, 2)}\n`, 0, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, absPath);
}

export function writeTextAtomic(filePath, text) {
  const absPath = path.resolve(filePath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  const fd = fs.openSync(tmpPath, "w", 0o644);
  try {
    fs.writeSync(fd, text, 0, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, absPath);
}

export function writeGzipAtomic(srcPath, gzPath) {
  const rawBuf = fs.readFileSync(srcPath);
  const gzBuf = zlib.gzipSync(rawBuf, { level: 6 });
  const absGz = path.resolve(gzPath);
  const tmpGz = `${absGz}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  const fd = fs.openSync(tmpGz, "w", 0o644);
  try {
    fs.writeSync(fd, gzBuf);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpGz, absGz);
  const sha256 = crypto.createHash("sha256").update(gzBuf).digest("hex");
  const text = rawBuf.toString("utf8");
  const lines = text ? text.split(/\r?\n/).filter((l) => l.trim().length > 0).length : 0;
  return {
    bytes: gzBuf.length,
    sha256,
    lines,
  };
}

export function recoverJsonlTail(filePath) {
  if (!fs.existsSync(filePath)) {
    return { validLines: 0, lastSeq: 0, committedBytes: 0, recoveredCorruptBytes: 0 };
  }
  let buf = fs.readFileSync(filePath);
  if (buf.length === 0) {
    return { validLines: 0, lastSeq: 0, committedBytes: 0, recoveredCorruptBytes: 0 };
  }

  let corruptTail = Buffer.alloc(0);
  if (buf[buf.length - 1] !== 0x0a) {
    const lastNl = buf.lastIndexOf(0x0a);
    const cutPos = lastNl >= 0 ? lastNl + 1 : 0;
    corruptTail = Buffer.concat([buf.subarray(cutPos), corruptTail]);
    buf = buf.subarray(0, cutPos);
  }

  while (buf.length > 0) {
    const withoutFinalNl = buf[buf.length - 1] === 0x0a ? buf.subarray(0, buf.length - 1) : buf;
    const prevNl = withoutFinalNl.lastIndexOf(0x0a);
    const lineStart = prevNl >= 0 ? prevNl + 1 : 0;
    const lineText = withoutFinalNl.subarray(lineStart).toString("utf8").trim();
    if (!lineText) {
      buf = buf.subarray(0, lineStart);
      continue;
    }
    try {
      JSON.parse(lineText);
      break;
    } catch {
      corruptTail = Buffer.concat([buf.subarray(lineStart), corruptTail]);
      buf = buf.subarray(0, lineStart);
    }
  }

  let recoveredCorruptBytes = 0;
  if (corruptTail.length > 0) {
    recoveredCorruptBytes = corruptTail.length;
    const corruptPath = `${filePath}.corrupt-tail.bin`;
    fs.appendFileSync(corruptPath, corruptTail);
    fs.truncateSync(filePath, buf.length);
  }

  let validLines = 0;
  let lastSeq = 0;
  const text = buf.toString("utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const s = rawLine.trim();
    if (!s) continue;
    validLines += 1;
    try {
      const obj = JSON.parse(s);
      if (typeof obj.seq === "number" && obj.seq > lastSeq) {
        lastSeq = obj.seq;
      }
    } catch {
      // Mid-file malformed line is counted if ever encountered; leave file intact
    }
  }

  return {
    validLines,
    lastSeq,
    committedBytes: buf.length,
    recoveredCorruptBytes,
  };
}

/**
 * Exact disjoint offline chat window partition shared identically with Python `danmu_adapters.py`:
 * - Previous stream owns `(P, prevPostEndMs]`
 * - Next stream owns `[nextPreStartMs, N)`
 * Guaranteed: ZERO overlap (`prevPostEndMs < nextPreStartMs <= N`) and ZERO dead zone inside `[P+1, N-1]`
 * whenever `gap <= preMs + postMs` (even when `preMs === 0` or `postMs === 0`).
 */
export function computeAdjacentChatBounds(prevStopMs, nextStartMs, preMs = 600_000, postMs = 300_000) {
  const P = Math.trunc(Number(prevStopMs));
  const N = Math.trunc(Number(nextStartMs));
  const pre = Math.max(0, Math.trunc(Number(preMs || 0)));
  const post = Math.max(0, Math.trunc(Number(postMs || 0)));

  if (!Number.isFinite(P) || !Number.isFinite(N) || N <= P) {
    return { prevPostEndMs: P, nextPreStartMs: N };
  }
  if (pre <= 0 && post <= 0) {
    return { prevPostEndMs: P, nextPreStartMs: N };
  }
  if (pre <= 0) {
    return { prevPostEndMs: Math.min(P + post, N - 1), nextPreStartMs: N };
  }
  if (post <= 0) {
    return { prevPostEndMs: P, nextPreStartMs: Math.max(N - pre, P + 1) };
  }

  if (N - P > pre + post) {
    return {
      prevPostEndMs: Math.min(P + post, N - 1),
      nextPreStartMs: Math.max(N - pre, P + 1),
    };
  }

  const mid = Math.floor((P + N) / 2);
  const split = Math.min(N - 1, Math.max(P, Math.max(N - pre, Math.min(P + post, mid))));
  return {
    prevPostEndMs: split,
    nextPreStartMs: split + 1,
  };
}

export function computeChatMarginSplitMs(prevStopMs, nextStartMs, preMs = 600_000, postMs = 300_000) {
  return computeAdjacentChatBounds(prevStopMs, nextStartMs, preMs, postMs).prevPostEndMs;
}

class AppendFileWriter {
  constructor(filePath) {
    this.filePath = filePath;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.fd = fs.openSync(filePath, "a", 0o644);
    this.bytesWritten = fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
    this.dirty = false;
  }

  appendLine(obj, { fsyncNow = false } = {}) {
    const line = `${JSON.stringify(obj)}\n`;
    const buf = Buffer.from(line, "utf8");
    fs.writeSync(this.fd, buf);
    this.bytesWritten += buf.length;
    this.dirty = true;
    if (fsyncNow) {
      this.sync();
    }
    return buf.length;
  }

  sync() {
    if (this.fd !== null && this.dirty) {
      fs.fsyncSync(this.fd);
      this.dirty = false;
    }
  }

  close() {
    if (this.fd !== null) {
      try {
        this.sync();
      } finally {
        fs.closeSync(this.fd);
        this.fd = null;
      }
    }
  }
}

export class OnlineMinuteAggregator {
  constructor(sessionStartMs, onFlushBucket) {
    this.sessionStartMs = sessionStartMs;
    this.onFlushBucket = onFlushBucket;
    this.currentMinuteMs = null;
    this.bucket = null;
    this.lastWatched = null;
  }

  _ensureBucket(minuteMs) {
    if (this.currentMinuteMs === minuteMs && this.bucket) return;
    if (this.bucket) {
      this.flushCurrent();
    }
    this.currentMinuteMs = minuteMs;
    this.bucket = {
      minute_ts_ms: minuteMs,
      t_sec: Math.max(0, Math.round((minuteMs - this.sessionStartMs) / 1000)),
      watched_max: this.lastWatched,
      online_count_sum: 0,
      online_count_n: 0,
      online_count_max: null,
      rank_count_sum: 0,
      rank_count_n: 0,
      rank_count_max: null,
      heartbeat_max: null,
      samples: 0,
    };
  }

  recordSample({ ts_ms, kind, watched, online_count, count, heartbeat }) {
    const minuteMs = Math.floor(ts_ms / 60000) * 60000;
    this._ensureBucket(minuteMs);
    this.bucket.samples += 1;

    if (kind === "watched_change" && Number.isFinite(watched)) {
      this.lastWatched = this.lastWatched === null ? watched : Math.max(this.lastWatched, watched);
      this.bucket.watched_max =
        this.bucket.watched_max === null ? watched : Math.max(this.bucket.watched_max, watched);
    } else if (kind === "online_rank_count") {
      if (Number.isFinite(online_count)) {
        this.bucket.online_count_sum += online_count;
        this.bucket.online_count_n += 1;
        this.bucket.online_count_max =
          this.bucket.online_count_max === null
            ? online_count
            : Math.max(this.bucket.online_count_max, online_count);
      }
      if (Number.isFinite(count)) {
        this.bucket.rank_count_sum += count;
        this.bucket.rank_count_n += 1;
        this.bucket.rank_count_max =
          this.bucket.rank_count_max === null
            ? count
            : Math.max(this.bucket.rank_count_max, count);
      }
    } else if (kind === "heartbeat" && Number.isFinite(heartbeat)) {
      this.bucket.heartbeat_max =
        this.bucket.heartbeat_max === null
          ? heartbeat
          : Math.max(this.bucket.heartbeat_max, heartbeat);
    }
  }

  flushCurrent() {
    if (!this.bucket) return null;
    const b = this.bucket;
    const finalized = {
      minute_ts_ms: b.minute_ts_ms,
      t_sec: b.t_sec,
      watched_max: b.watched_max,
      online_count_avg:
        b.online_count_n > 0 ? Math.round((b.online_count_sum / b.online_count_n) * 100) / 100 : null,
      online_count_max: b.online_count_max,
      rank_count_avg:
        b.rank_count_n > 0 ? Math.round((b.rank_count_sum / b.rank_count_n) * 100) / 100 : null,
      rank_count_max: b.rank_count_max,
      heartbeat_max: b.heartbeat_max,
      samples: b.samples,
    };
    this.bucket = null;
    this.currentMinuteMs = null;
    this.onFlushBucket(finalized);
    return finalized;
  }
}

function readJsonlRows(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const rows = [];
  const text = fs.readFileSync(filePath, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    try {
      rows.push(JSON.parse(s));
    } catch {
      // Skip malformed line after recoverJsonlTail
    }
  }
  return rows;
}

function reconcileDerivedFromRaw(sessionDir, meta, { reconcileOnline = false } = {}) {
  const rawPath = path.join(sessionDir, "raw_events.jsonl");
  const lapPath = path.join(sessionDir, "laplace_events.jsonl");
  const onlinePath = path.join(sessionDir, "online_series.jsonl");

  const rawRows = readJsonlRows(rawPath);
  const lapRows = readJsonlRows(lapPath);

  const existingLapKeys = new Set();
  for (const ev of lapRows) {
    if (typeof ev.raw_seq === "number" && Number.isFinite(ev.raw_seq)) {
      existingLapKeys.add(`${ev.raw_seq}#${Number(ev.sub_idx ?? 0)}`);
    }
  }

  const missingLap = [];
  const onlineSeries = [];
  const onlineAgg = reconcileOnline
    ? new OnlineMinuteAggregator(meta.start_ms || 0, (bucket) => {
        onlineSeries.push(bucket);
      })
    : null;

  for (const rec of rawRows) {
    const cmd = String(rec.cmd || rec.payload?.cmd || "UNKNOWN");
    if (cmd === "_HEARTBEAT") {
      if (onlineAgg && (rec.offline_margin === undefined || rec.offline_margin === null)) {
        onlineAgg.recordSample({
          ts_ms: rec.recv_ts_ms,
          kind: "heartbeat",
          heartbeat: Number(rec.payload?.online || 0),
        });
      }
      continue;
    }

    if (EVENT_PRODUCING_CMDS.has(cmd) && typeof rec.seq === "number" && Number.isFinite(rec.seq)) {
      if (cmd !== "SEND_GIFT_V2" && existingLapKeys.has(`${rec.seq}#0`)) {
        continue;
      }
      const parsed = parseRawCommand(rec.payload, {
        roomId: meta.room_id,
        streamerUid: meta.streamer_uid,
        rawSeq: rec.seq,
        recvTsMs: rec.recv_ts_ms,
        offlineMargin: rec.offline_margin ?? null,
        offlineEventId: rec.offline_event_id ?? null,
      });
      for (const ev of parsed.events) {
        const key = `${Number(ev.raw_seq)}#${Number(ev.sub_idx ?? 0)}`;
        if (!existingLapKeys.has(key)) {
          existingLapKeys.add(key);
          missingLap.push(ev);
        }
      }
      continue;
    }

    if (
      onlineAgg &&
      (cmd === "ONLINE_RANK_COUNT" || cmd === "WATCHED_CHANGE") &&
      (rec.offline_margin === undefined || rec.offline_margin === null)
    ) {
      const parsed = parseRawCommand(rec.payload, {
        roomId: meta.room_id,
        streamerUid: meta.streamer_uid,
        rawSeq: rec.seq ?? 0,
        recvTsMs: rec.recv_ts_ms,
        offlineMargin: null,
        offlineEventId: rec.offline_event_id ?? null,
      });
      for (const sample of parsed.onlineSamples) {
        onlineAgg.recordSample(sample);
      }
    }
  }

  if (missingLap.length > 0) {
    const cmpOrder = (a, b) =>
      (Number(a.raw_seq || 0) - Number(b.raw_seq || 0)) ||
      (Number(a.sub_idx ?? 0) - Number(b.sub_idx ?? 0));
    missingLap.sort(cmpOrder);

    let existingOrdered = true;
    for (let i = 1; i < lapRows.length; i += 1) {
      if (cmpOrder(lapRows[i - 1], lapRows[i]) > 0) {
        existingOrdered = false;
        break;
      }
    }
    const lastExisting = lapRows.length > 0 ? lapRows[lapRows.length - 1] : null;
    const isStrictlyTrailing =
      existingOrdered && (!lastExisting || cmpOrder(missingLap[0], lastExisting) > 0);

    if (isStrictlyTrailing) {
      const appendText = `${missingLap.map((e) => JSON.stringify(e)).join("\n")}\n`;
      const fd = fs.openSync(lapPath, "a", 0o644);
      try {
        fs.writeSync(fd, appendText, null, "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } else {
      const merged = [...lapRows, ...missingLap].sort(cmpOrder);
      writeTextAtomic(lapPath, `${merged.map((e) => JSON.stringify(e)).join("\n")}\n`);
    }
  }

  let onlineRebuilt = false;
  if (onlineAgg && rawRows.length > 0) {
    onlineAgg.flushCurrent();
    const canonicalOnline = onlineSeries.map((e) => JSON.stringify(e)).join("\n") + (onlineSeries.length ? "\n" : "");
    const existingOnline = fs.existsSync(onlinePath) ? fs.readFileSync(onlinePath, "utf8") : "";
    if (canonicalOnline !== existingOnline) {
      writeTextAtomic(onlinePath, canonicalOnline);
      onlineRebuilt = true;
    }
  }

  return { backfilledEvents: missingLap.length, onlineRebuilt };
}

function recomputeCountsFromSessionFiles(sessionDir, meta) {
  const rawRows = readJsonlRows(path.join(sessionDir, "raw_events.jsonl"));
  const lapRows = readJsonlRows(path.join(sessionDir, "laplace_events.jsonl"));

  const counts = {
    raw_events: rawRows.length,
    laplace_events: lapRows.length,
    dm: 0,
    sticker: 0,
    sc: 0,
    guard: 0,
    gift: 0,
    parse_errors: Number(meta.counts?.parse_errors || 0),
    pre_stream: 0,
    post_stream: 0,
    offline_paid: 0,
  };
  const istat = {
    identified: 0,
    anon: 0,
    anon_ratio: 0,
    by_kind: {},
  };

  for (const ev of lapRows) {
    if (counts[ev.kind] !== undefined) {
      counts[ev.kind] += 1;
    }
    if (ev.offline_margin === "pre_stream") counts.pre_stream += 1;
    else if (ev.offline_margin === "post_stream") counts.post_stream += 1;
    else if (ev.offline_margin === "offline_paid") counts.offline_paid += 1;

    const byKind = (istat.by_kind[ev.kind] ||= { identified: 0, anon: 0 });
    if (ev.is_anon) {
      istat.anon += 1;
      byKind.anon += 1;
    } else {
      istat.identified += 1;
      byKind.identified += 1;
    }
  }
  const totalIdent = istat.identified + istat.anon;
  istat.anon_ratio = totalIdent > 0 ? Math.round((istat.anon / totalIdent) * 10000) / 10000 : 0;

  let lastSeq = 0;
  for (const r of rawRows) {
    if (typeof r.seq === "number" && r.seq > lastSeq) lastSeq = r.seq;
  }

  meta.counts = counts;
  meta.identity_stats = istat;
  meta.committed_raw_seq = lastSeq;
  meta.committed_raw_bytes = fs.existsSync(path.join(sessionDir, "raw_events.jsonl"))
    ? fs.statSync(path.join(sessionDir, "raw_events.jsonl")).size
    : 0;
}

export class SessionRecorder {
  constructor({
    dataDir,
    roomId,
    streamerUid = null,
    recorderId,
    timezone = "Asia/Shanghai",
    rawRetentionDays = 14,
    preparingGraceMs = 30_000,
    preStreamChatSec = 600,
    postStreamChatSec = 300,
    endGraceSec = 600,
    offlinePaidToNext = true,
    minMarginDurationSec = 120,
    authMode = "cookie",
    logger = null,
    onSessionSealed = null,
    nowFn = () => Date.now(),
    crashHook = null,
  }) {
    this.dataDir = path.resolve(dataDir);
    this.sessionsRoot = path.join(this.dataDir, "sessions");
    this.roomId = Number(roomId);
    this.streamerUid = streamerUid ? String(streamerUid) : null;
    this.recorderId = recorderId;
    this.timezone = timezone;
    this.rawRetentionDays = rawRetentionDays;
    this.preparingGraceMs = preparingGraceMs;
    this.preStreamMs = Math.max(0, Number(preStreamChatSec ?? 600)) * 1000;
    this.postStreamMs = Math.max(0, Number(postStreamChatSec ?? 300)) * 1000;
    const minGraceMs = 2 * this.postStreamMs;
    this.endGraceMs = Math.max(minGraceMs, Math.max(0, Number(endGraceSec ?? 600)) * 1000);
    this.offlinePaidToNext = Boolean(offlinePaidToNext);
    this.minMarginDurationSec = Math.max(0, Number(minMarginDurationSec ?? 120));
    this.authMode = authMode;
    this.logger = logger;
    this.onSessionSealed = onSessionSealed;
    this.nowFn = nowFn;
    this.crashHook = crashHook;

    this.state = "IDLE"; // IDLE | LIVE | ENDING_GRACE
    this.active = null;
    this.pendingPrepareTimer = null;
    this.pendingEndMs = null;
    this._pendingPrepareQueue = [];
    this.graceTimer = null;
    this.transportConnected = false;
    this.activeGapStartMs = null;
    this.activeGapReason = null;
    this._lastSyncMs = 0;
    this._anonWarned = false;
    this._lifecycleChain = Promise.resolve();
    this._stopped = false;
    this._ioStats = {
      flush_count: 0,
      last_flush_ms: null,
      max_flush_ms: 0,
      slow_flush_count: 0,
      last_slow_flush_at: null,
    };
  }

  getIoStats() {
    return { ...this._ioStats };
  }

  _enqueueLifecycle(fn) {
    const p = this._lifecycleChain.then(() => fn());
    this._lifecycleChain = p.catch(() => {});
    return p;
  }

  _stateDir() {
    return path.join(this.dataDir, "state", `room_${this.roomId}_${this.recorderId}`);
  }

  _ledgerPath() {
    return path.join(this._stateDir(), "offline_ledger.jsonl");
  }

  _ledgerStatePath() {
    return path.join(this._stateDir(), "ledger_state.json");
  }

  _readLedgerState() {
    const p = this._ledgerStatePath();
    if (!fs.existsSync(p)) {
      return {
        next_ledger_seq: 0,
        claimed_event_ids: {},
        last_sealed_session: null,
      };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
      return {
        next_ledger_seq: Number(parsed.next_ledger_seq || 0),
        claimed_event_ids:
          parsed.claimed_event_ids && typeof parsed.claimed_event_ids === "object"
            ? { ...parsed.claimed_event_ids }
            : {},
        last_sealed_session: parsed.last_sealed_session || null,
      };
    } catch {
      return {
        next_ledger_seq: 0,
        claimed_event_ids: {},
        last_sealed_session: null,
      };
    }
  }

  _writeLedgerState(stateDoc) {
    writeJsonAtomic(this._ledgerStatePath(), stateDoc);
  }

  _readLedgerEntries() {
    const lp = this._ledgerPath();
    if (!fs.existsSync(lp)) return [];
    recoverJsonlTail(lp);
    return readJsonlRows(lp);
  }

  _matchesLedgerIdentity(entry) {
    if (Number(entry.room_id) !== this.roomId) return false;
    if (String(entry.recorder_id || "") !== String(this.recorderId)) return false;
    if (
      this.streamerUid &&
      entry.streamer_uid &&
      String(entry.streamer_uid) !== String(this.streamerUid)
    ) {
      return false;
    }
    return true;
  }

  _appendOfflineLedgerEntry({ cmd, payload, recvTsMs, tsMs, category, graceCaptureId = null }) {
    const stateDoc = this._readLedgerState();
    const existingEntries = this._readLedgerEntries();
    let maxExistingSeq = 0;
    for (const r of existingEntries) {
      const s = Number(r.ledger_seq || 0);
      if (s > maxExistingSeq) maxExistingSeq = s;
    }
    const seq = Math.max(Number(stateDoc.next_ledger_seq || 0), maxExistingSeq) + 1;
    stateDoc.next_ledger_seq = seq;

    const hash8 = crypto
      .createHash("sha1")
      .update(`${this.roomId}:${this.recorderId}:${seq}:${tsMs}:${cmd}:${JSON.stringify(payload)}`)
      .digest("hex")
      .slice(0, 8);
    const offlineEventId = `${Math.trunc(tsMs)}:${seq}:${hash8}`;
    const entry = {
      offline_event_id: offlineEventId,
      ledger_seq: seq,
      room_id: this.roomId,
      streamer_uid: this.streamerUid,
      recorder_id: this.recorderId,
      category,
      cmd,
      payload,
      recv_ts_ms: recvTsMs,
      ts_ms: tsMs,
      grace_capture_id: graceCaptureId,
    };

    const lp = this._ledgerPath();
    fs.mkdirSync(path.dirname(lp), { recursive: true });
    const fd = fs.openSync(lp, "a", 0o644);
    try {
      fs.writeSync(fd, `${JSON.stringify(entry)}\n`, null, "utf8");
      if (category === "paid") {
        fs.fsyncSync(fd);
      }
    } finally {
      fs.closeSync(fd);
    }
    this._writeLedgerState(stateDoc);
    return entry;
  }

  getPendingOfflinePaidCount() {
    const stateDoc = this._readLedgerState();
    const claimed = stateDoc.claimed_event_ids || {};
    let cnt = 0;
    for (const e of this._readLedgerEntries()) {
      if (!this._matchesLedgerIdentity(e)) continue;
      if (e.category === "paid" && !claimed[e.offline_event_id]) {
        cnt += 1;
      }
    }
    return cnt;
  }

  _compactLedger(nowMs = this.nowFn()) {
    const lp = this._ledgerPath();
    if (!fs.existsSync(lp)) return 0;
    const stateDoc = this._readLedgerState();
    const claimed = stateDoc.claimed_event_ids || {};
    const entries = this._readLedgerEntries();

    const sealedCaptureIds = new Set();
    for (const info of this._listAllSessions()) {
      if (info.meta?.sealed && info.meta?.capture_id) {
        sealedCaptureIds.add(String(info.meta.capture_id));
      }
    }

    const lastSealedCid = stateDoc.last_sealed_session?.capture_id
      ? String(stateDoc.last_sealed_session.capture_id)
      : null;
    const chatRetentionMs = this.preStreamMs + this.postStreamMs + 3600_000;
    const kept = [];
    for (const e of entries) {
      const claimCid = claimed[e.offline_event_id];
      if (claimCid) {
        if (sealedCaptureIds.has(String(claimCid))) {
          const isRecentLastSealed =
            lastSealedCid &&
            String(claimCid) === lastSealedCid &&
            nowMs - Number(e.ts_ms || e.recv_ts_ms || 0) <= chatRetentionMs;
          if (!isRecentLastSealed) {
            continue; // Safely claimed and sealed on disk -> prune from active ledger
          }
        }
        kept.push(e);
        continue;
      }
      if (e.category === "paid") {
        kept.push(e); // NEVER drop unclaimed paid events
        continue;
      }
      if (nowMs - Number(e.ts_ms || e.recv_ts_ms || 0) <= chatRetentionMs) {
        kept.push(e);
      }
    }

    const dropped = entries.length - kept.length;
    if (dropped > 0) {
      const nextText = kept.map((r) => JSON.stringify(r)).join("\n") + (kept.length ? "\n" : "");
      writeTextAtomic(lp, nextText);
    }
    return dropped;
  }

  setAuthMode(mode) {
    this.authMode = mode;
    if (this.active) {
      this.active.meta.auth_mode = mode;
      this._saveMeta();
    }
  }

  setStreamerUid(uid) {
    if (!uid) return;
    this.streamerUid = String(uid);
    if (this.active && !this.active.meta.streamer_uid) {
      this.active.meta.streamer_uid = this.streamerUid;
    }
  }

  setRoomId(roomId) {
    const rid = Number(roomId);
    if (!Number.isInteger(rid) || rid <= 0) return;
    this.roomId = rid;
    if (this.active) {
      this.active.meta.room_id = rid;
    }
  }

  getStateSnapshot() {
    return {
      state: this.state,
      active_session: this.active ? this.active.meta.session_dir : null,
      capture_id: this.active ? this.active.meta.capture_id : null,
      sealed: this.active ? this.active.meta.sealed : null,
      grace: this.active?.meta?.grace || null,
      counts: this.active ? { ...this.active.meta.counts } : null,
      identity_stats: this.active ? { ...this.active.meta.identity_stats } : null,
      pending_offline_paid_count: this.getPendingOfflinePaidCount(),
    };
  }

  _listAllSessions() {
    const items = [];
    if (!fs.existsSync(this.sessionsRoot)) return items;
    const months = fs.readdirSync(this.sessionsRoot).sort().reverse();
    for (const ym of months) {
      const monthDir = path.join(this.sessionsRoot, ym);
      if (!fs.statSync(monthDir).isDirectory()) continue;
      for (const sdir of fs.readdirSync(monthDir).sort().reverse()) {
        const sessPath = path.join(monthDir, sdir);
        const metaPath = path.join(sessPath, "session_meta.json");
        if (!fs.existsSync(metaPath)) continue;
        try {
          const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
          if (Number(meta.room_id) !== this.roomId) continue;
          if (meta.recorder_id !== this.recorderId) continue;
          items.push({ sessionDir: sessPath, yearMonth: ym, meta });
        } catch {
          continue;
        }
      }
    }
    return items;
  }

  _findResumableSession(liveTimeSec, startMs) {
    const incomingLiveSec = normalizeOfficialLiveTimeSec(liveTimeSec);
    for (const item of this._listAllSessions()) {
      const { meta } = item;
      if (meta.sealed) continue;
      const existingLiveSec = normalizeOfficialLiveTimeSec(meta.live_time_sec);
      const sameOfficial = isSameOfficialLiveStream(existingLiveSec, incomingLiveSec);
      if (sameOfficial === true) {
        return item;
      }
      if (sameOfficial === false) {
        continue; // Strictly keyed on official live_time_sec per policy A1!
      }
      if (incomingLiveSec === null && existingLiveSec === null && meta.start_ms && Math.abs(meta.start_ms - startMs) <= 180_000) {
        return item;
      }
    }
    return null;
  }

  _allocateSessionDir(startMs) {
    const { yearMonth, sessionBase } = formatTzDateParts(startMs, this.timezone);
    const monthDir = path.join(this.sessionsRoot, yearMonth);
    fs.mkdirSync(monthDir, { recursive: true });
    let candName = sessionBase;
    let suffix = 2;
    while (fs.existsSync(path.join(monthDir, candName))) {
      candName = `${sessionBase}-${suffix}`;
      suffix += 1;
    }
    const sessPath = path.join(monthDir, candName);
    fs.mkdirSync(sessPath, { recursive: true });
    return { yearMonth, sessionDirName: candName, sessionDir: sessPath };
  }

  _fireCrashHook(point, extra = undefined) {
    if (typeof this.crashHook === "function") {
      this.crashHook(point, extra);
    }
  }

  /**
   * Idempotently claims ledger entries into `this.active` at `(roomId, recorderId)` scope.
   * Supports multi-sub-item crash recovery: if raw was already written or only K of N sub-items of
   * `SEND_GIFT_V2` were written before a crash, resumes remaining sub-items without duplicate raw or loss!
   */
  _claimLedgerEntriesIntoActive(candidatesWithMargins) {
    if (!this.active || !candidatesWithMargins.length) return [];
    const act = this.active;
    const captureId = act.meta.capture_id;

    // Ensure any unflushed writer bytes are closed/recovered cleanly before scanning
    act.rawWriter.sync();
    act.lapWriter.sync();

    const rawPath = path.join(act.sessionDir, "raw_events.jsonl");
    const lapPath = path.join(act.sessionDir, "laplace_events.jsonl");
    const existingRawRows = readJsonlRows(rawPath);
    const existingLapRows = readJsonlRows(lapPath);

    const existingRawByOfflineId = new Map();
    for (const r of existingRawRows) {
      if (r.offline_event_id && !existingRawByOfflineId.has(r.offline_event_id)) {
        existingRawByOfflineId.set(r.offline_event_id, Number(r.seq));
      }
    }

    const existingLapSubKeys = new Set();
    for (const ev of existingLapRows) {
      if (ev.offline_event_id) {
        existingLapSubKeys.add(`${ev.offline_event_id}#${ev.sub_idx ?? 0}`);
      }
    }

    const ledgerState = this._readLedgerState();
    const claimedMap = ledgerState.claimed_event_ids || {};
    const newlyClaimed = [];
    const claimedMargins = { ...(act.meta.claimed_offline_margins || {}) };

    for (const { entry, margin } of candidatesWithMargins) {
      const eid = entry.offline_event_id;
      const priorOwner = claimedMap[eid];
      if (priorOwner && priorOwner !== captureId) {
        continue; // Already claimed by another session
      }
      if (priorOwner === captureId && (act.meta.claimed_offline_event_ids || []).includes(eid)) {
        continue; // Already fully committed to this session
      }

      let seq = existingRawByOfflineId.get(eid);
      if (seq === undefined) {
        act.seq += 1;
        seq = act.seq;
        act.rawWriter.appendLine(
          {
            seq,
            recv_ts_ms: entry.recv_ts_ms,
            cmd: entry.cmd,
            payload: entry.payload,
            offline_margin: margin ?? null,
            offline_event_id: eid,
          },
          { fsyncNow: true }
        );
        existingRawByOfflineId.set(eid, seq);
        this._fireCrashHook("after_raw", { offline_event_id: eid, seq });
      }

      const parsed = parseRawCommand(entry.payload, {
        roomId: this.roomId,
        streamerUid: this.streamerUid,
        rawSeq: seq,
        recvTsMs: entry.recv_ts_ms,
        offlineMargin: margin ?? null,
        offlineEventId: eid,
      });

      for (const ev of parsed.events) {
        const subKey = `${eid}#${ev.sub_idx ?? 0}`;
        if (existingLapSubKeys.has(subKey)) {
          continue;
        }
        act.lapWriter.appendLine(ev, { fsyncNow: true });
        existingLapSubKeys.add(subKey);
        this._fireCrashHook("after_laplace_item", { offline_event_id: eid, sub_idx: ev.sub_idx ?? 0 });
      }

      // If entry had onlineSamples and ended up live (margin === null), replay them too
      if (margin === null && parsed.onlineSamples.length > 0) {
        for (const s of parsed.onlineSamples) {
          act.onlineAgg.recordSample(s);
        }
      }

      newlyClaimed.push(eid);
      claimedMargins[eid] = margin ?? null;
    }

    if (newlyClaimed.length > 0) {
      recomputeCountsFromSessionFiles(act.sessionDir, act.meta);
      const mergedIds = new Set(act.meta.claimed_offline_event_ids || []);
      for (const eid of newlyClaimed) mergedIds.add(eid);
      act.meta.claimed_offline_event_ids = [...mergedIds];
      act.meta.claimed_offline_margins = claimedMargins;
      this._saveMeta();
      this._fireCrashHook("after_meta_claim", { count: newlyClaimed.length });

      const freshLedgerState = this._readLedgerState();
      for (const eid of newlyClaimed) {
        freshLedgerState.claimed_event_ids[eid] = captureId;
      }
      this._writeLedgerState(freshLedgerState);
      this._fireCrashHook("after_ledger_commit", { count: newlyClaimed.length });
    }

    return newlyClaimed;
  }

  _repartitionPreviousUnsubmittedSession(prevInfo, nextStartMs) {
    const prevDir = path.join(this.sessionsRoot, prevInfo.year_month, prevInfo.session_dir);
    const metaPath = path.join(prevDir, "session_meta.json");
    const rawPath = path.join(prevDir, "raw_events.jsonl");
    const prStatusPath = path.join(prevDir, "pr_status.json");

    if (!fs.existsSync(metaPath)) return null;
    const prevMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    const prevStopMs = Number(prevMeta.end_ms);
    const prevPostEndMs = Number(prevMeta.post_end_ms ?? prevStopMs + this.postStreamMs);
    const ideal = computeAdjacentChatBounds(prevStopMs, nextStartMs, this.preStreamMs, this.postStreamMs);

    if (ideal.prevPostEndMs >= prevPostEndMs) {
      return { conflict: false, trimmedCount: 0, newPrevPostEndMs: prevPostEndMs };
    }

    // If already submitted as PR or raw_events purged, cannot rewrite published bundle -> annotate conflict for archive side
    if (fs.existsSync(prStatusPath) || !fs.existsSync(rawPath)) {
      return {
        conflict: true,
        prev_capture_id: prevMeta.capture_id,
        prev_session_dir: prevMeta.session_dir,
        prev_end_ms: prevStopMs,
        prev_post_end_ms: prevPostEndMs,
        ideal_split_ms: ideal.prevPostEndMs,
        ideal_next_pre_start_ms: ideal.nextPreStartMs,
      };
    }

    // Repartition local unsubmitted bundle cleanly BEFORE opening next session
    const rawRows = readJsonlRows(rawPath);
    const lapRows = readJsonlRows(path.join(prevDir, "laplace_events.jsonl"));

    const removedOfflineIds = new Set();
    for (const ev of lapRows) {
      if (ev.offline_margin === "post_stream" && Number(ev.ts_ms || ev.recv_ts_ms) > ideal.prevPostEndMs) {
        if (ev.offline_event_id) removedOfflineIds.add(ev.offline_event_id);
      }
    }

    if (removedOfflineIds.size === 0) {
      prevMeta.post_end_ms = ideal.prevPostEndMs;
      writeJsonAtomic(metaPath, prevMeta);
      const ls = this._readLedgerState();
      if (ls.last_sealed_session && ls.last_sealed_session.capture_id === prevMeta.capture_id) {
        ls.last_sealed_session.post_end_ms = ideal.prevPostEndMs;
        this._writeLedgerState(ls);
      }
      return { conflict: false, trimmedCount: 0, newPrevPostEndMs: ideal.prevPostEndMs };
    }

    const keptRaw = rawRows.filter((r) => !r.offline_event_id || !removedOfflineIds.has(r.offline_event_id));
    const keptLap = lapRows.filter((e) => !e.offline_event_id || !removedOfflineIds.has(e.offline_event_id));

    writeTextAtomic(rawPath, keptRaw.map((r) => JSON.stringify(r)).join("\n") + (keptRaw.length ? "\n" : ""));
    writeTextAtomic(
      path.join(prevDir, "laplace_events.jsonl"),
      keptLap.map((e) => JSON.stringify(e)).join("\n") + (keptLap.length ? "\n" : "")
    );

    prevMeta.claimed_offline_event_ids = (prevMeta.claimed_offline_event_ids || []).filter(
      (id) => !removedOfflineIds.has(id)
    );
    if (prevMeta.claimed_offline_margins) {
      for (const id of removedOfflineIds) delete prevMeta.claimed_offline_margins[id];
    }
    prevMeta.post_end_ms = ideal.prevPostEndMs;
    recomputeCountsFromSessionFiles(prevDir, prevMeta);

    const lapStats = writeGzipAtomic(
      path.join(prevDir, "laplace_events.jsonl"),
      path.join(prevDir, "laplace_events.jsonl.gz")
    );
    const onlStats = writeGzipAtomic(
      path.join(prevDir, "online_series.jsonl"),
      path.join(prevDir, "online_series.jsonl.gz")
    );
    prevMeta.seal_manifest = {
      files: {
        "laplace_events.jsonl.gz": lapStats,
        "online_series.jsonl.gz": onlStats,
      },
    };
    writeJsonAtomic(metaPath, prevMeta);

    const ls = this._readLedgerState();
    for (const id of removedOfflineIds) {
      if (ls.claimed_event_ids[id] === prevMeta.capture_id) {
        delete ls.claimed_event_ids[id];
      }
    }
    if (ls.last_sealed_session && ls.last_sealed_session.capture_id === prevMeta.capture_id) {
      ls.last_sealed_session.post_end_ms = ideal.prevPostEndMs;
    }
    this._writeLedgerState(ls);

    this.logger?.info("Repartitioned unsubmitted previous session post_stream boundary on late start notice.", {
      prev_session_dir: prevMeta.session_dir,
      trimmed_events: removedOfflineIds.size,
      new_prev_post_end_ms: ideal.prevPostEndMs,
    });
    return { conflict: false, trimmedCount: removedOfflineIds.size, newPrevPostEndMs: ideal.prevPostEndMs };
  }

  _collectOpenClaimsForActive(effectiveStartMs, { prevSessionInfo = null } = {}) {
    if (!this.active) return;
    const ledgerState = this._readLedgerState();
    const prev = prevSessionInfo || ledgerState.last_sealed_session;
    const entries = this._readLedgerEntries();

    let preStartMs = this.preStreamMs > 0 ? effectiveStartMs - this.preStreamMs : effectiveStartMs;
    let prevEndMs = null;
    let prevUncertain = false;
    let prevLastEventMs = null;
    let conflictDoc = null;

    if (prev && Number(prev.duration_seconds ?? 0) >= this.minMarginDurationSec && Number(prev.end_ms) < effectiveStartMs) {
      prevEndMs = Number(prev.end_ms);
      prevUncertain = prev.end_time_quality === "recovered_offline_uncertain";
      prevLastEventMs = prev.last_event_ms ? Number(prev.last_event_ms) : prevEndMs;
      const rep = this._repartitionPreviousUnsubmittedSession(prev, effectiveStartMs);
      if (rep?.conflict) {
        conflictDoc = rep;
        preStartMs = Math.max(preStartMs, Number(prev.post_end_ms ?? prevEndMs + this.postStreamMs) + 1);
      } else {
        const bounds = computeAdjacentChatBounds(prevEndMs, effectiveStartMs, this.preStreamMs, this.postStreamMs);
        preStartMs = Math.max(preStartMs, bounds.nextPreStartMs);
      }
    }

    if (conflictDoc) {
      this.active.meta.late_start_boundary_conflict = conflictDoc;
      this._saveMeta();
    }

    // Re-read ledgerState AFTER _repartitionPreviousUnsubmittedSession may have released trimmed post_stream IDs!
    const freshLedgerState = this._readLedgerState();
    const candidates = [];
    const uncertainIds = new Set(this.active.meta.uncertain_offline_paid_ids || []);
    const captureId = this.active.meta.capture_id;

    for (const e of entries) {
      if (!this._matchesLedgerIdentity(e)) continue;
      const owner = freshLedgerState.claimed_event_ids[e.offline_event_id];
      if (owner && owner !== captureId) continue;

      const ts = Number(e.ts_ms || e.recv_ts_ms || 0);
      if (ts >= effectiveStartMs) {
        // Stream was already live before poll/notification arrived -> in-stream live event!
        candidates.push({ entry: e, margin: null });
        continue;
      }

      if (e.category === "chat") {
        if (this.preStreamMs > 0 && ts >= preStartMs && ts < effectiveStartMs) {
          candidates.push({ entry: e, margin: "pre_stream" });
        }
        continue;
      }

      if (e.category === "paid") {
        // Check unambiguous lower bound against previous stream
        if (prevEndMs !== null && ts <= prevEndMs) {
          uncertainIds.add(e.offline_event_id);
          continue;
        }
        if (prevUncertain && prevLastEventMs !== null && ts <= prevEndMs) {
          uncertainIds.add(e.offline_event_id);
          continue;
        }
        // Only claim offline paid if it occurred strictly after previous stream ended (or no prev session) AND not older than 7 days
        if (this.offlinePaidToNext && effectiveStartMs - ts <= 7 * 86400_000) {
          candidates.push({ entry: e, margin: "offline_paid" });
        }
      }
    }

    if (uncertainIds.size > 0) {
      this.active.meta.uncertain_offline_paid_ids = [...uncertainIds];
      this._saveMeta();
    }

    this._claimLedgerEntriesIntoActive(candidates);
  }

  _openOrResumeSession({ startMs, liveTimeSec = null, title = "", area = "" }) {
    if (this.active) return this.active;
    const nowMs = this.nowFn();
    const effectiveStartMs = liveTimeSec && liveTimeSec > 0 ? liveTimeSec * 1000 : startMs || nowMs;
    const startParts = formatTzDateParts(effectiveStartMs, this.timezone);

    const resumable = this._findResumableSession(liveTimeSec, effectiveStartMs);
    let sessionDir;
    let sessionDirName;
    let yearMonth;
    let meta;

    if (resumable) {
      sessionDir = resumable.sessionDir;
      sessionDirName = path.basename(sessionDir);
      yearMonth = resumable.yearMonth;
      meta = resumable.meta;
      const rawStats = recoverJsonlTail(path.join(sessionDir, "raw_events.jsonl"));
      recoverJsonlTail(path.join(sessionDir, "laplace_events.jsonl"));
      recoverJsonlTail(path.join(sessionDir, "online_series.jsonl"));
      if (rawStats.recoveredCorruptBytes > 0) {
        this.logger?.warn("Recovered partial trailing line(s) from raw_events.jsonl on restart.", {
          session_dir: sessionDirName,
          recovered_corrupt_bytes: rawStats.recoveredCorruptBytes,
        });
      }
      const reconciled = reconcileDerivedFromRaw(sessionDir, meta);
      if (reconciled.backfilledEvents > 0) {
        this.logger?.warn("Backfilled missing derived events from raw_events.jsonl on session resume.", {
          session_dir: sessionDirName,
          backfilled_events: reconciled.backfilledEvents,
        });
      }
      recomputeCountsFromSessionFiles(sessionDir, meta);
      meta.auth_mode = this.authMode;
      if (meta.last_event_ms && nowMs - meta.last_event_ms > 15_000) {
        meta.gaps.push({
          start_ms: meta.last_event_ms,
          end_ms: nowMs,
          duration_sec: Math.round(((nowMs - meta.last_event_ms) / 1000) * 10) / 10,
          reason: "process_restart",
        });
      }
      this.logger?.info("Resumed active unsealed session.", {
        session_dir: sessionDirName,
        raw_seq: meta.committed_raw_seq,
      });
    } else {
      const alloc = this._allocateSessionDir(effectiveStartMs);
      sessionDir = alloc.sessionDir;
      sessionDirName = alloc.sessionDirName;
      yearMonth = alloc.yearMonth;
      const captureId = `${sessionDirName}_${this.recorderId}_${liveTimeSec || Math.floor(effectiveStartMs / 1000)}`;
      const cleanTitle = (title || `Live_${this.roomId}`).trim();
      meta = {
        schema_version: "1.0",
        capture_id: captureId,
        session_dir: sessionDirName,
        year_month: yearMonth,
        recorder_id: this.recorderId,
        room_id: this.roomId,
        streamer_uid: this.streamerUid,
        auth_mode: this.authMode,
        sdk_version: SDK_VERSION,
        ws_version: WS_VERSION,
        live_time_sec: liveTimeSec || null,
        start_ms: effectiveStartMs,
        start_cst: startParts.iso,
        end_ms: null,
        end_cst: null,
        duration_seconds: null,
        last_event_ms: nowMs,
        end_time_quality: null,
        post_end_ms: null,
        sealed: false,
        sealed_at: null,
        seal_reason: null,
        grace: null,
        grace_resumes: 0,
        claimed_offline_event_ids: [],
        claimed_offline_margins: {},
        title: cleanTitle,
        title_history: [cleanTitle],
        title_timeline: [
          {
            ts_ms: effectiveStartMs,
            cst: startParts.iso,
            title: cleanTitle,
            area: area || "",
            source: "session_start",
          },
        ],
        counts: {
          raw_events: 0,
          laplace_events: 0,
          dm: 0,
          sticker: 0,
          sc: 0,
          guard: 0,
          gift: 0,
          parse_errors: 0,
          pre_stream: 0,
          post_stream: 0,
          offline_paid: 0,
        },
        identity_stats: {
          identified: 0,
          anon: 0,
          anon_ratio: 0,
          by_kind: {},
        },
        connection_intervals: [],
        gaps: [],
        committed_raw_seq: 0,
        committed_raw_bytes: 0,
        seal_manifest: null,
      };
      this.logger?.info("Started new live capture session.", {
        session_dir: sessionDirName,
        capture_id: captureId,
        title: cleanTitle,
      });
    }

    const rawWriter = new AppendFileWriter(path.join(sessionDir, "raw_events.jsonl"));
    const lapWriter = new AppendFileWriter(path.join(sessionDir, "laplace_events.jsonl"));
    const onlineWriter = new AppendFileWriter(path.join(sessionDir, "online_series.jsonl"));
    const onlineAgg = new OnlineMinuteAggregator(effectiveStartMs, (bucket) => {
      onlineWriter.appendLine(bucket);
    });

    this.active = {
      sessionDir,
      meta,
      rawWriter,
      lapWriter,
      onlineWriter,
      onlineAgg,
      seq: meta.committed_raw_seq || 0,
    };
    this.state = "LIVE";
    this._anonWarned = false;

    try {
      if (title) {
        this._recordTitle(title, area, effectiveStartMs, "room_info");
      }
      if (this.transportConnected) {
        this.recordConnectionOpen(nowMs);
      }
      this._saveMeta();

      // Complete/claim any pending or interrupted ledger entries for this session
      this._collectOpenClaimsForActive(effectiveStartMs);
      return this.active;
    } catch (err) {
      try {
        rawWriter.close();
      } catch {
        // ignore cleanup error
      }
      try {
        lapWriter.close();
      } catch {
        // ignore cleanup error
      }
      try {
        onlineWriter.close();
      } catch {
        // ignore cleanup error
      }
      this.active = null;
      this.state = "IDLE";
      throw err;
    }
  }

  _hydrateExistingActive(item, state = "LIVE") {
    const { sessionDir, meta } = item;
    recoverJsonlTail(path.join(sessionDir, "raw_events.jsonl"));
    recoverJsonlTail(path.join(sessionDir, "laplace_events.jsonl"));
    recoverJsonlTail(path.join(sessionDir, "online_series.jsonl"));
    const reconciled = reconcileDerivedFromRaw(sessionDir, meta);
    if (reconciled.backfilledEvents > 0) {
      this.logger?.warn("Backfilled missing derived events from raw_events.jsonl during startup hydration.", {
        session_dir: meta.session_dir,
        backfilled_events: reconciled.backfilledEvents,
      });
    }
    recomputeCountsFromSessionFiles(sessionDir, meta);

    const rawWriter = new AppendFileWriter(path.join(sessionDir, "raw_events.jsonl"));
    const lapWriter = new AppendFileWriter(path.join(sessionDir, "laplace_events.jsonl"));
    const onlineWriter = new AppendFileWriter(path.join(sessionDir, "online_series.jsonl"));
    const onlineAgg = new OnlineMinuteAggregator(meta.start_ms || 0, (bucket) => {
      onlineWriter.appendLine(bucket);
    });

    this.active = {
      sessionDir,
      meta,
      rawWriter,
      lapWriter,
      onlineWriter,
      onlineAgg,
      seq: meta.committed_raw_seq || 0,
    };
    this.state = state;
    return this.active;
  }

  _recordTitle(newTitle, area = "", tsMs = this.nowFn(), source = "room_change") {
    if (!this.active) return;
    const clean = String(newTitle || "").trim();
    if (!clean) return;
    const m = this.active.meta;
    const placeholder = `Live_${this.roomId}`;

    // Replace synthetic initial placeholder (e.g. when WS `LIVE` precedes first `Room/get_info` title)
    if (
      clean !== placeholder &&
      m.title_history.length === 1 &&
      m.title_history[0] === placeholder
    ) {
      m.title = clean;
      m.title_history = [clean];
      if (
        m.title_timeline.length === 1 &&
        m.title_timeline[0]?.title === placeholder &&
        m.title_timeline[0]?.source === "session_start"
      ) {
        m.title_timeline[0] = {
          ...m.title_timeline[0],
          title: clean,
          area: area || m.title_timeline[0].area || "",
          source,
        };
      } else {
        const parts = formatTzDateParts(tsMs, this.timezone);
        m.title_timeline.push({
          ts_ms: tsMs,
          cst: parts.iso,
          title: clean,
          area: area || "",
          source,
        });
      }
      this._saveMeta();
      return;
    }

    const prevLatest = m.title_history[m.title_history.length - 1];
    if (!m.title_history.includes(clean)) {
      m.title_history.push(clean);
    }
    if (prevLatest !== clean) {
      const parts = formatTzDateParts(tsMs, this.timezone);
      m.title = clean;
      m.title_timeline.push({
        ts_ms: tsMs,
        cst: parts.iso,
        title: clean,
        area: area || "",
        source,
      });
      this._saveMeta();
    } else if (m.title !== clean) {
      m.title = clean;
      this._saveMeta();
    }
  }

  _cancelPendingPrepare() {
    if (this.pendingPrepareTimer) {
      clearTimeout(this.pendingPrepareTimer);
      this.pendingPrepareTimer = null;
    }
    this.pendingEndMs = null;
    this._pendingPrepareQueue = [];
  }

  _flushPendingPrepareAsLive() {
    const queue = this._pendingPrepareQueue;
    this._cancelPendingPrepare();
    if (!this.active || queue.length === 0) return;

    let ledgerBatch = [];
    const flushLedgerBatch = () => {
      if (ledgerBatch.length === 0) return;
      this._claimLedgerEntriesIntoActive(ledgerBatch.map((entry) => ({ entry, margin: null })));
      ledgerBatch = [];
    };

    for (const item of queue) {
      if (item.kind === "ledger") {
        ledgerBatch.push(item.entry);
      } else {
        flushLedgerBatch();
        if (item.kind === "heartbeat") {
          this.recordHeartbeat(item.onlineCount, item.tsMs);
        } else if (item.kind === "raw") {
          this._writeLiveRawCommand(item.cmd, item.payload, item.recvTsMs, { ignoreLiveEnd: true });
        }
      }
    }
    flushLedgerBatch();
  }

  _settlePendingPrepareAsOffline(stopMs) {
    const queue = this._pendingPrepareQueue;
    const act = this.active;
    this._cancelPendingPrepare();
    if (!act || queue.length === 0) return;

    const inStreamClaims = [];
    for (const item of queue) {
      if (item.kind !== "ledger") continue;
      const ts = Number(item.entry.ts_ms || item.entry.recv_ts_ms || 0);
      if (ts <= stopMs) {
        inStreamClaims.push({ entry: item.entry, margin: null });
      }
    }
    if (inStreamClaims.length > 0) {
      this._claimLedgerEntriesIntoActive(inStreamClaims);
    }
  }

  _cancelGraceTimer() {
    if (this.graceTimer) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
  }

  recordConnectionOpen(tsMs = this.nowFn()) {
    this.transportConnected = true;
    if (!this.active) return;
    if (this.activeGapStartMs !== null) {
      const gapEnd = Math.max(tsMs, this.activeGapStartMs);
      this.active.meta.gaps.push({
        start_ms: this.activeGapStartMs,
        end_ms: gapEnd,
        duration_sec: Math.round(((gapEnd - this.activeGapStartMs) / 1000) * 10) / 10,
        reason: this.activeGapReason || "reconnect",
      });
      this.activeGapStartMs = null;
      this.activeGapReason = null;
    }
    const ivs = this.active.meta.connection_intervals;
    const last = ivs[ivs.length - 1];
    if (!last || last.disconnected_at_ms !== null) {
      ivs.push({ connected_at_ms: tsMs, disconnected_at_ms: null, reason: null });
    }
    this._saveMeta();
  }

  recordConnectionGap(reason, tsMs = this.nowFn()) {
    this.transportConnected = false;
    if (!this.active) return;
    const ivs = this.active.meta.connection_intervals;
    const last = ivs[ivs.length - 1];
    if (last && last.disconnected_at_ms === null) {
      last.disconnected_at_ms = tsMs;
      last.reason = reason;
    }
    if (this.activeGapStartMs === null) {
      this.activeGapStartMs = tsMs;
      this.activeGapReason = reason;
    }
    this._saveMeta();
  }

  recordHeartbeat(onlineCount, tsMs = this.nowFn()) {
    if (!this.active || this.state !== "LIVE") return;
    if (this.pendingEndMs !== null) {
      this._pendingPrepareQueue.push({ kind: "heartbeat", onlineCount, tsMs });
      return;
    }
    const countVal = Number(onlineCount || 0);
    this.active.seq += 1;
    this.active.rawWriter.appendLine({
      seq: this.active.seq,
      recv_ts_ms: tsMs,
      cmd: "_HEARTBEAT",
      payload: { online: countVal },
    });
    this.active.meta.counts.raw_events += 1;
    this.active.meta.committed_raw_seq = this.active.seq;
    this.active.meta.committed_raw_bytes = this.active.rawWriter.bytesWritten;
    this.active.meta.last_event_ms = tsMs;
    this.active.onlineAgg.recordSample({
      ts_ms: tsMs,
      kind: "heartbeat",
      heartbeat: countVal,
    });
  }

  _enterEndingGrace({ endMs, reason }) {
    if (!this.active) return;
    const act = this.active;
    const stopMs = Math.trunc(Number(endMs || this.pendingEndMs || this.nowFn()));
    const hadPendingPrepare = this.pendingEndMs !== null;
    this._settlePendingPrepareAsOffline(stopMs);
    this._cancelGraceTimer();

    const expiresAtMs = stopMs + this.endGraceMs;

    this.state = "ENDING_GRACE";
    act.onlineAgg.flushCurrent();
    act.rawWriter.sync();
    act.lapWriter.sync();
    act.onlineWriter.sync();

    if (!act.meta.end_time_quality) {
      act.meta.end_time_quality =
        reason.startsWith("preparing") || hadPendingPrepare ? "exact_preparing" : "room_poll";
    }
    act.meta.grace = {
      state: "ENDING_GRACE",
      stop_ms: stopMs,
      expires_at_ms: expiresAtMs,
      reason,
    };
    this._saveMeta();

    this.logger?.info("Stream offline detected; entering ENDING_GRACE window before sealing.", {
      session_dir: act.meta.session_dir,
      stop_ms: stopMs,
      expires_at_ms: expiresAtMs,
      grace_sec: Math.round(this.endGraceMs / 1000),
      reason,
    });

    const delayMs = Math.max(0, expiresAtMs - this.nowFn());
    // Intentionally NOT .unref() so Node stays alive until grace expires cleanly
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null;
      if (this._stopped) return;
      void this._enqueueLifecycle(async () => {
        if (this.state === "ENDING_GRACE" && this.active && this.active.meta.capture_id === act.meta.capture_id) {
          await this._sealActiveUnlocked({
            endMs: stopMs,
            reason: `grace_expired_${reason}`,
          });
        }
      });
    }, delayMs);
  }

  _resumeFromEndingGrace({ tsMs, title = "", area = "" }) {
    if (!this.active || this.state !== "ENDING_GRACE") return;
    this._cancelGraceTimer();
    const act = this.active;
    const stopMs = Number(act.meta.grace?.stop_ms || act.meta.last_event_ms || tsMs);

    this.state = "LIVE";
    act.meta.grace = null;
    act.meta.end_time_quality = null;
    act.meta.grace_resumes = Number(act.meta.grace_resumes || 0) + 1;

    // Claim any events buffered in ledger during brief disconnect back as in-stream live events
    const entries = this._readLedgerEntries();
    const ledgerState = this._readLedgerState();
    const captureId = act.meta.capture_id;
    const toReclaim = [];
    for (const e of entries) {
      if (!this._matchesLedgerIdentity(e)) continue;
      if (ledgerState.claimed_event_ids[e.offline_event_id] && ledgerState.claimed_event_ids[e.offline_event_id] !== captureId) {
        continue;
      }
      const ts = Number(e.ts_ms || e.recv_ts_ms || 0);
      if (e.grace_capture_id === captureId || ts >= stopMs) {
        toReclaim.push({ entry: e, margin: null });
      }
    }
    this._claimLedgerEntriesIntoActive(toReclaim);

    if (title) {
      this._recordTitle(title, area, tsMs, "grace_resume");
    }
    this._saveMeta();
    this.logger?.info("Same live_time_sec resumed within ENDING_GRACE; restored live recording seamlessly.", {
      session_dir: act.meta.session_dir,
      grace_resumes: act.meta.grace_resumes,
      reclaimed_events: toReclaim.length,
    });
  }

  async handleRoomInfo(roomInfo, tsMs = this.nowFn()) {
    return this._enqueueLifecycle(() => this._handleRoomInfoUnlocked(roomInfo, tsMs));
  }

  async _handleRoomInfoUnlocked(roomInfo, tsMs = this.nowFn()) {
    if (!roomInfo) return;
    if (roomInfo.uid && !this.streamerUid) {
      this.setStreamerUid(roomInfo.uid);
    }
    const status = Number(roomInfo.live_status ?? 0);

    if (status === 2) {
      if (this.state === "LIVE") {
        const stopMs = this.pendingEndMs || tsMs;
        if (this.endGraceMs > 0) {
          this._enterEndingGrace({ endMs: stopMs, reason: "rebroadcast_started" });
        } else {
          await this._sealActiveUnlocked({ endMs: stopMs, reason: "rebroadcast_started" });
        }
      }
      return;
    }

    if (status === 1) {
      const savedPendingEndMs = this.pendingEndMs;
      const liveTimeSec = roomInfo.live_time_sec ? Number(roomInfo.live_time_sec) : null;
      const newStartMs = liveTimeSec ? liveTimeSec * 1000 : tsMs;

      if (this.state === "IDLE") {
        this._cancelPendingPrepare();
        this._openOrResumeSession({
          startMs: newStartMs,
          liveTimeSec,
          title: roomInfo.title,
          area: roomInfo.area_name,
        });
        return;
      }

      const sameOfficial = isSameOfficialLiveStream(this.active?.meta?.live_time_sec, liveTimeSec);
      const isDifferentStream = sameOfficial === false;

      if (this.state === "ENDING_GRACE") {
        this._cancelPendingPrepare();
        if (!isDifferentStream) {
          this._resumeFromEndingGrace({
            tsMs,
            title: roomInfo.title,
            area: roomInfo.area_name,
          });
          return;
        }
        // Per A1: NEW live_time_sec immediately settles/seals previous session with disjoint split and starts fresh session!
        const prevStopMs = Number(this.active.meta.grace?.stop_ms || tsMs);
        await this._sealActiveUnlocked({
          endMs: prevStopMs,
          nextStartMs: newStartMs,
          reason: "new_stream_started_in_grace",
        });
        this._openOrResumeSession({
          startMs: newStartMs,
          liveTimeSec,
          title: roomInfo.title,
          area: roomInfo.area_name,
        });
        return;
      }

      // this.state === "LIVE"
      if (isDifferentStream) {
        const prevStopMs =
          savedPendingEndMs !== null
            ? Math.min(savedPendingEndMs, newStartMs)
            : Math.min(tsMs, Math.max(this.active.meta.last_event_ms || tsMs, this.active.meta.start_ms));
        await this._sealActiveUnlocked({
          endMs: prevStopMs,
          nextStartMs: newStartMs,
          reason: "new_stream_detected",
        });
        this._openOrResumeSession({
          startMs: newStartMs,
          liveTimeSec,
          title: roomInfo.title,
          area: roomInfo.area_name,
        });
        return;
      }

      if (this.pendingEndMs !== null || this._pendingPrepareQueue.length > 0) {
        this._flushPendingPrepareAsLive();
      } else {
        this._cancelPendingPrepare();
      }

      if (liveTimeSec && !this.active.meta.live_time_sec) {
        this.active.meta.live_time_sec = liveTimeSec;
      }
      if (roomInfo.title) {
        this._recordTitle(roomInfo.title, roomInfo.area_name, tsMs, "room_info");
      }
      return;
    }

    // live_status === 0 (offline)
    if (this.state === "LIVE") {
      const stopMs = this.pendingEndMs || tsMs;
      if (this.endGraceMs > 0) {
        this._enterEndingGrace({ endMs: stopMs, reason: "room_offline" });
      } else {
        await this._sealActiveUnlocked({ endMs: stopMs, reason: "room_offline" });
      }
    }
  }

  handleRawCommand(cmd, payload, recvTsMs = this.nowFn(), { skipPreLive = false, onRequestRoomCheck = null } = {}) {
    void skipPreLive;
    const parsedProbe = parseRawCommand(payload, {
      roomId: this.roomId,
      streamerUid: this.streamerUid,
      rawSeq: 0,
      recvTsMs,
    });

    if (this.state === "IDLE" || this.state === "ENDING_GRACE") {
      if (parsedProbe.control?.type === "live_start") {
        const ctrlStartMs = parsedProbe.control.ts_ms || recvTsMs;
        const ctrlLiveSec = parsedProbe.control.live_time_sec;
        if (this.state === "IDLE") {
          this._cancelPendingPrepare();
          this._openOrResumeSession({
            startMs: ctrlStartMs,
            liveTimeSec: ctrlLiveSec,
          });
          // Fall through so LIVE packet is also logged in active session
        } else {
          // ENDING_GRACE received LIVE WS command
          if (isSameOfficialLiveStream(this.active?.meta?.live_time_sec, ctrlLiveSec) === false) {
            if (onRequestRoomCheck) {
              Promise.resolve(onRequestRoomCheck()).catch(() => {});
            } else {
              void this._enqueueLifecycle(async () => {
                if (this.state === "ENDING_GRACE" && this.active) {
                  const prevStop = Number(this.active.meta.grace?.stop_ms || recvTsMs);
                  await this._sealActiveUnlocked({
                    endMs: prevStop,
                    nextStartMs: ctrlStartMs,
                    reason: "new_live_ws_in_grace",
                  });
                  this._openOrResumeSession({ startMs: ctrlStartMs, liveTimeSec: ctrlLiveSec });
                }
              });
            }
            return null;
          }
          this._resumeFromEndingGrace({ tsMs: recvTsMs });
        }
      } else {
        // Persist all chat and paid events straight into crash-safe offline ledger (no volatile preLiveBuffer loss!)
        if (parsedProbe.events.length > 0) {
          const hasPaid = parsedProbe.events.some((ev) => PAID_KINDS.has(ev.kind));
          const category = hasPaid ? "paid" : "chat";
          const evTs = Number(parsedProbe.events[0].ts_ms || recvTsMs);
          this._appendOfflineLedgerEntry({
            cmd,
            payload,
            recvTsMs,
            tsMs: evTs,
            category,
            graceCaptureId: this.state === "ENDING_GRACE" ? this.active?.meta?.capture_id || null : null,
          });
        }
        return null;
      }
    }

    if (this.state === "LIVE" && this.active) {
      if (parsedProbe.control?.type === "live_start") {
        const ctrlStartMs = parsedProbe.control.ts_ms || recvTsMs;
        const ctrlLiveSec = parsedProbe.control.live_time_sec;
        if (isSameOfficialLiveStream(this.active.meta.live_time_sec, ctrlLiveSec) === false) {
          if (onRequestRoomCheck) {
            if (this.pendingEndMs === null) {
              this.pendingEndMs = Math.min(recvTsMs, ctrlStartMs);
            }
            Promise.resolve(onRequestRoomCheck()).catch(() => {});
          } else {
            void this._enqueueLifecycle(async () => {
              if (
                this.state === "LIVE" &&
                this.active &&
                isSameOfficialLiveStream(this.active.meta.live_time_sec, ctrlLiveSec) === false
              ) {
                const prevStop = Math.min(this.pendingEndMs || recvTsMs, ctrlStartMs);
                await this._sealActiveUnlocked({
                  endMs: prevStop,
                  nextStartMs: ctrlStartMs,
                  reason: "new_live_ws_in_live",
                });
                this._openOrResumeSession({ startMs: ctrlStartMs, liveTimeSec: ctrlLiveSec });
              }
            });
          }
          return null;
        }
        if (this.pendingEndMs !== null || this._pendingPrepareQueue.length > 0) {
          this._flushPendingPrepareAsLive();
        }
      } else if (this.pendingEndMs !== null) {
        if (parsedProbe.events.length > 0) {
          const hasPaid = parsedProbe.events.some((ev) => PAID_KINDS.has(ev.kind));
          const category = hasPaid ? "paid" : "chat";
          const evTs = Number(parsedProbe.events[0].ts_ms || recvTsMs);
          const entry = this._appendOfflineLedgerEntry({
            cmd,
            payload,
            recvTsMs,
            tsMs: evTs,
            category,
            graceCaptureId: this.active.meta.capture_id,
          });
          this._pendingPrepareQueue.push({ kind: "ledger", entry });
        } else {
          this._pendingPrepareQueue.push({ kind: "raw", cmd, payload, recvTsMs });
        }
        return null;
      }
    }

    return this._writeLiveRawCommand(cmd, payload, recvTsMs, { onRequestRoomCheck });
  }

  _writeLiveRawCommand(cmd, payload, recvTsMs, { onRequestRoomCheck = null, ignoreLiveEnd = false } = {}) {
    const act = this.active;
    if (!act) return null;

    act.seq += 1;
    const seq = act.seq;
    const rawBytes = act.rawWriter.appendLine({
      seq,
      recv_ts_ms: recvTsMs,
      cmd,
      payload,
    });
    act.meta.counts.raw_events += 1;
    act.meta.committed_raw_seq = seq;
    act.meta.committed_raw_bytes = act.rawWriter.bytesWritten;
    act.meta.last_event_ms = recvTsMs;

    const parsed = parseRawCommand(payload, {
      roomId: this.roomId,
      streamerUid: this.streamerUid,
      rawSeq: seq,
      recvTsMs,
      offlineMargin: null,
    });

    if (parsed.parseError) {
      act.meta.counts.parse_errors += 1;
      this.logger?.warn(`SDK parse error on ${cmd}: ${parsed.parseError}`, { seq });
    }

    for (const ev of parsed.events) {
      act.lapWriter.appendLine(ev);
      act.meta.counts.laplace_events += 1;
      if (act.meta.counts[ev.kind] !== undefined) {
        act.meta.counts[ev.kind] += 1;
      }
      const istat = act.meta.identity_stats;
      const byKind = (istat.by_kind[ev.kind] ||= { identified: 0, anon: 0 });
      if (ev.is_anon) {
        istat.anon += 1;
        byKind.anon += 1;
      } else {
        istat.identified += 1;
        byKind.identified += 1;
      }
      const totalIdent = istat.identified + istat.anon;
      istat.anon_ratio = totalIdent > 0 ? Math.round((istat.anon / totalIdent) * 10000) / 10000 : 0;

      if (
        !this._anonWarned &&
        this.authMode === "cookie" &&
        totalIdent >= 20 &&
        istat.anon_ratio > 0.25
      ) {
        this._anonWarned = true;
        this.logger?.warn(
          "High anonymous/masked UID ratio detected despite auth_mode=cookie! Check getDanmuInfo key/buvid3.",
          { anon_ratio: istat.anon_ratio, total_checked: totalIdent }
        );
      }
    }

    for (const sample of parsed.onlineSamples) {
      act.onlineAgg.recordSample(sample);
    }

    if (parsed.control) {
      const ctrl = parsed.control;
      if (ctrl.type === "live_start") {
        this._cancelPendingPrepare();
        if (ctrl.live_time_sec && !act.meta.live_time_sec) {
          act.meta.live_time_sec = ctrl.live_time_sec;
        }
      } else if (ctrl.type === "room_change") {
        this._recordTitle(ctrl.title, ctrl.area, recvTsMs, "room_change");
      } else if (!ignoreLiveEnd && ctrl.type === "live_end") {
        if (!this.pendingEndMs) {
          this.pendingEndMs = recvTsMs;
          if (this.preparingGraceMs <= 0) {
            if (onRequestRoomCheck) {
              Promise.resolve(onRequestRoomCheck()).catch(() => {});
            } else {
              void this._enqueueLifecycle(() => {
                if (this.state === "LIVE" && this.active && this.active.meta.capture_id === act.meta.capture_id) {
                  if (this.endGraceMs > 0) {
                    this._enterEndingGrace({ endMs: recvTsMs, reason: "preparing_event" });
                  } else {
                    return this._sealActiveUnlocked({ endMs: recvTsMs, reason: "preparing_event" });
                  }
                }
                return null;
              });
            }
          } else if (!this.pendingPrepareTimer) {
            this.pendingPrepareTimer = setTimeout(() => {
              this.pendingPrepareTimer = null;
              if (this._stopped) return;
              if (onRequestRoomCheck) {
                Promise.resolve(onRequestRoomCheck()).catch(() => {});
              } else {
                void this._enqueueLifecycle(() => {
                  if (this.state === "LIVE" && this.active && this.active.meta.capture_id === act.meta.capture_id) {
                    const stopAt = this.pendingEndMs || this.nowFn();
                    if (this.endGraceMs > 0) {
                      this._enterEndingGrace({ endMs: stopAt, reason: "preparing_grace_elapsed" });
                    } else {
                      return this._sealActiveUnlocked({ endMs: stopAt, reason: "preparing_grace_elapsed" });
                    }
                  }
                  return null;
                });
              }
            }, this.preparingGraceMs);
          }
        }
      }
    }

    if (recvTsMs - this._lastSyncMs >= 5000 || act.meta.counts.raw_events % 50 === 0) {
      this.flush();
      this._lastSyncMs = recvTsMs;
    }
    return { seq, rawBytes, events: parsed.events.length };
  }

  flush() {
    if (!this.active) return;
    const t0 = performance.now();
    this.active.rawWriter.sync();
    this.active.lapWriter.sync();
    this.active.onlineWriter.sync();
    this._saveMeta();
    const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
    this._ioStats.flush_count += 1;
    this._ioStats.last_flush_ms = elapsedMs;
    if (elapsedMs > this._ioStats.max_flush_ms) {
      this._ioStats.max_flush_ms = elapsedMs;
    }
    if (elapsedMs > 200) {
      this._ioStats.slow_flush_count += 1;
      this._ioStats.last_slow_flush_at = new Date(this.nowFn()).toISOString();
      this.logger?.warn("Slow synchronous session flush detected.", {
        flush_ms: elapsedMs,
        raw_seq: this.active.seq,
        raw_bytes: this.active.rawWriter.bytesWritten,
      });
    }
  }

  _saveMeta() {
    if (!this.active) return;
    writeJsonAtomic(path.join(this.active.sessionDir, "session_meta.json"), this.active.meta);
  }

  _claimPostStreamFromLedger(act, stopMs, postEndMs) {
    if (this.postStreamMs <= 0 || postEndMs <= stopMs) return;
    const entries = this._readLedgerEntries();
    const ledgerState = this._readLedgerState();
    const captureId = act.meta.capture_id;
    const toClaim = [];

    for (const e of entries) {
      if (!this._matchesLedgerIdentity(e)) continue;
      const owner = ledgerState.claimed_event_ids[e.offline_event_id];
      if (owner && owner !== captureId) continue;

      const ts = Number(e.ts_ms || e.recv_ts_ms || 0);
      if (e.category === "chat" && ts > stopMs && ts <= postEndMs) {
        toClaim.push({ entry: e, margin: "post_stream" });
      }
      // Note: ts <= stopMs events in grace/idle or paid events > stopMs stay untouched (paid stays in ledger for next stream!)
    }

    this._claimLedgerEntriesIntoActive(toClaim);
  }

  async sealSession({ endMs = this.nowFn(), nextStartMs = null, reason = "stream_end" } = {}) {
    return this._enqueueLifecycle(() => this._sealActiveUnlocked({ endMs, nextStartMs, reason }));
  }

  async _sealActiveUnlocked({ endMs = this.nowFn(), nextStartMs = null, reason = "stream_end" } = {}) {
    if (!this.active) {
      this._cancelPendingPrepare();
      this._cancelGraceTimer();
      return null;
    }
    const act = this.active;
    const hadPendingPrepare = this.pendingEndMs !== null;
    const stopMs = Math.trunc(Number(endMs || this.pendingEndMs || act.meta.grace?.stop_ms || this.nowFn()));
    this._settlePendingPrepareAsOffline(stopMs);
    this._cancelGraceTimer();

    const durationSec = Math.max(0, Math.round(((stopMs - act.meta.start_ms) / 1000) * 10) / 10);

    // Determine exact post_end_ms using unified disjoint formula if nextStartMs known
    let postEndMs = this.postStreamMs > 0 ? stopMs + this.postStreamMs : stopMs;
    if (nextStartMs !== null && Number.isFinite(Number(nextStartMs))) {
      postEndMs = computeAdjacentChatBounds(stopMs, Number(nextStartMs), this.preStreamMs, this.postStreamMs).prevPostEndMs;
    }

    // Step 1: Claim all eligible post_stream chat events BEFORE closing writers or creating seal_manifest!
    this._claimPostStreamFromLedger(act, stopMs, postEndMs);

    // Step 2: Close gaps/intervals and flush online series
    if (this.activeGapStartMs !== null) {
      const gapEnd = Math.max(stopMs, this.activeGapStartMs);
      act.meta.gaps.push({
        start_ms: this.activeGapStartMs,
        end_ms: gapEnd,
        duration_sec: Math.round(((gapEnd - this.activeGapStartMs) / 1000) * 10) / 10,
        reason: this.activeGapReason || reason,
      });
      this.activeGapStartMs = null;
      this.activeGapReason = null;
    }

    const ivs = act.meta.connection_intervals;
    const lastIv = ivs[ivs.length - 1];
    if (lastIv && lastIv.disconnected_at_ms === null) {
      const ivCloseMs =
        act.meta.end_time_quality === "recovered_offline_uncertain"
          ? Math.max(lastIv.connected_at_ms, Math.min(stopMs, act.meta.last_event_ms || stopMs))
          : Math.max(lastIv.connected_at_ms, stopMs);
      lastIv.disconnected_at_ms = ivCloseMs;
      lastIv.reason = reason;
    }

    act.onlineAgg.flushCurrent();
    act.rawWriter.close();
    act.lapWriter.close();
    act.onlineWriter.close();

    // Detach active pointer cleanly now writers are closed
    this.active = null;
    this.state = "IDLE";

    const reconciled = reconcileDerivedFromRaw(act.sessionDir, act.meta, { reconcileOnline: true });
    if (reconciled.backfilledEvents > 0 || reconciled.onlineRebuilt) {
      this.logger?.warn("Reconciled derived events from raw_events.jsonl before sealing.", {
        session_dir: act.meta.session_dir,
        backfilled_events: reconciled.backfilledEvents,
        online_rebuilt: reconciled.onlineRebuilt,
      });
    }

    recomputeCountsFromSessionFiles(act.sessionDir, act.meta);
    const endParts = formatTzDateParts(stopMs, this.timezone);
    act.meta.end_ms = stopMs;
    act.meta.end_cst = endParts.iso;
    act.meta.duration_seconds = durationSec;
    act.meta.post_end_ms = postEndMs;
    act.meta.grace = null;
    act.meta.seal_reason = reason;
    if (!act.meta.end_time_quality) {
      act.meta.end_time_quality =
        reason.startsWith("preparing") || hadPendingPrepare ? "exact_preparing" : "room_poll";
    }

    // Step 3: Write .gz + seal_manifest FIRST, then mark sealed: true atomically!
    const lapStats = writeGzipAtomic(
      path.join(act.sessionDir, "laplace_events.jsonl"),
      path.join(act.sessionDir, "laplace_events.jsonl.gz")
    );
    const onlineStats = writeGzipAtomic(
      path.join(act.sessionDir, "online_series.jsonl"),
      path.join(act.sessionDir, "online_series.jsonl.gz")
    );

    act.meta.seal_manifest = {
      files: {
        "laplace_events.jsonl.gz": lapStats,
        "online_series.jsonl.gz": onlineStats,
      },
    };
    act.meta.sealed = true;
    act.meta.sealed_at = new Date(this.nowFn()).toISOString();
    writeJsonAtomic(path.join(act.sessionDir, "session_meta.json"), act.meta);

    // Record last_sealed_session ONLY if duration meets minMarginDurationSec (matches Python!)
    const ledgerState = this._readLedgerState();
    if (durationSec >= this.minMarginDurationSec) {
      ledgerState.last_sealed_session = {
        capture_id: act.meta.capture_id,
        session_dir: act.meta.session_dir,
        year_month: act.meta.year_month,
        end_ms: stopMs,
        post_end_ms: postEndMs,
        last_event_ms: act.meta.last_event_ms || stopMs,
        end_time_quality: act.meta.end_time_quality,
        live_time_sec: act.meta.live_time_sec || null,
        duration_seconds: durationSec,
      };
      this._writeLedgerState(ledgerState);
    }

    this._compactLedger(stopMs);
    this._fireCrashHook("after_seal_before_pr", { capture_id: act.meta.capture_id });

    this.logger?.info("Sealed capture session.", {
      session_dir: act.meta.session_dir,
      reason,
      duration_seconds: act.meta.duration_seconds,
      counts: act.meta.counts,
    });

    this.pruneExpiredRawFiles(stopMs);

    if (this.onSessionSealed) {
      await this.onSessionSealed(act.sessionDir, act.meta);
    }
    return { sessionDir: act.sessionDir, meta: act.meta };
  }

  /**
   * Startup recovery for ALL unsealed sessions belonging to (roomId, recorderId):
   * - If room is offline/rebroadcast & unexpired grace -> rehydrate ENDING_GRACE countdown
   * - Otherwise if offline/rebroadcast OR live with NEW live_time_sec -> seal cleanly and trigger PR submission!
   */
  async recoverStaleUnsealedSessions(roomInfo, nowMs = this.nowFn()) {
    return this._enqueueLifecycle(async () => {
      const sealedResults = [];
      const status = Number(roomInfo?.live_status ?? 0);
      const curLiveTimeSec = roomInfo?.live_time_sec ? Number(roomInfo.live_time_sec) : null;
      const curStartMs = curLiveTimeSec ? curLiveTimeSec * 1000 : nowMs;

      for (const item of this._listAllSessions()) {
        const { meta, sessionDir } = item;
        if (meta.sealed) continue;

        const sameOfficial = isSameOfficialLiveStream(meta.live_time_sec, curLiveTimeSec);
        const isSameOngoingLive = status === 1 && sameOfficial === true;
        if (isSameOngoingLive) {
          continue; // Will be resumed cleanly by _handleRoomInfoUnlocked
        }

        // Unexpired grace while room is still offline/rebroadcast -> resume grace countdown
        if (status !== 1 && meta.grace?.state === "ENDING_GRACE" && nowMs < Number(meta.grace.expires_at_ms || 0)) {
          this._hydrateExistingActive(item, "ENDING_GRACE");
          const remainingMs = Math.max(0, Number(meta.grace.expires_at_ms) - nowMs);
          this.graceTimer = setTimeout(() => {
            this.graceTimer = null;
            if (this._stopped) return;
            void this._enqueueLifecycle(async () => {
              if (this.state === "ENDING_GRACE" && this.active?.meta?.capture_id === meta.capture_id) {
                await this._sealActiveUnlocked({
                  endMs: Number(meta.grace.stop_ms),
                  reason: "recovered_grace_expired",
                });
              }
            });
          }, remainingMs);
          this.logger?.info("Resumed unexpired ENDING_GRACE state on startup.", {
            session_dir: meta.session_dir,
            remaining_ms: remainingMs,
          });
          return sealedResults;
        }

        // Stale unsealed session (offline past grace, crashed without grace, or new stream started while down)
        this._hydrateExistingActive(item, "LIVE");
        const act = this.active;
        let stopMs;
        let nextStartForSplit = null;
        if (meta.grace?.stop_ms) {
          stopMs = Number(meta.grace.stop_ms);
        } else {
          const lastEvMs = Number(meta.last_event_ms || meta.start_ms || nowMs);
          stopMs = status === 1 ? Math.min(curStartMs, Math.max(lastEvMs, meta.start_ms)) : Math.max(lastEvMs, meta.start_ms);
          act.meta.end_time_quality = "recovered_offline_uncertain";
          act.meta.end_time_upper_bound_ms = status === 1 ? curStartMs : nowMs;
        }
        if (status === 1 && curLiveTimeSec && sameOfficial !== true) {
          nextStartForSplit = curStartMs;
        }

        // Close open restart gap cleanly at last known event rather than pretending continuous connection
        const ivs = act.meta.connection_intervals || [];
        const lastIv = ivs[ivs.length - 1];
        if (lastIv && lastIv.disconnected_at_ms === null) {
          lastIv.disconnected_at_ms = Math.max(lastIv.connected_at_ms, Math.min(stopMs, meta.last_event_ms || stopMs));
          lastIv.reason = "recovered_offline_on_startup";
        }

        const res = await this._sealActiveUnlocked({
          endMs: stopMs,
          nextStartMs: nextStartForSplit,
          reason: "recovered_offline_on_startup",
        });
        if (res) sealedResults.push(res);
        void sessionDir;
      }
      return sealedResults;
    });
  }

  /**
   * Returns ALL sealed sessions belonging to (roomId, recorderId) that still lack `pr_status.json`,
   * recovering sessions stranded by a crash after `sealed: true` and before PR submission completed.
   */
  findSealedUnsubmittedSessions() {
    const out = [];
    for (const item of this._listAllSessions()) {
      if (!item.meta?.sealed) continue;
      const prPath = path.join(item.sessionDir, "pr_status.json");
      if (!fs.existsSync(prPath)) {
        out.push(item);
      }
    }
    return out.sort((a, b) => Number(a.meta.start_ms || 0) - Number(b.meta.start_ms || 0));
  }

  pruneExpiredRawFiles(nowMs = this.nowFn()) {
    if (!this.rawRetentionDays || this.rawRetentionDays <= 0) return 0;
    if (!fs.existsSync(this.sessionsRoot)) return 0;
    const cutoffMs = nowMs - this.rawRetentionDays * 86400 * 1000;
    let pruned = 0;
    for (const ym of fs.readdirSync(this.sessionsRoot)) {
      const monthDir = path.join(this.sessionsRoot, ym);
      if (!fs.statSync(monthDir).isDirectory()) continue;
      for (const sdir of fs.readdirSync(monthDir)) {
        const sessDir = path.join(monthDir, sdir);
        const metaPath = path.join(sessDir, "session_meta.json");
        const rawPath = path.join(sessDir, "raw_events.jsonl");
        if (!fs.existsSync(metaPath) || !fs.existsSync(rawPath)) continue;
        try {
          const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
          if (meta.sealed && meta.end_ms && meta.end_ms < cutoffMs && fs.existsSync(path.join(sessDir, "laplace_events.jsonl.gz"))) {
            fs.unlinkSync(rawPath);
            pruned += 1;
          }
        } catch {
          continue;
        }
      }
    }
    return pruned;
  }

  async shutdown({ sealOnExit = false } = {}) {
    this._stopped = true;
    if (this.pendingPrepareTimer) {
      clearTimeout(this.pendingPrepareTimer);
      this.pendingPrepareTimer = null;
    }
    this._cancelGraceTimer();
    return this._enqueueLifecycle(async () => {
      if (!this.active) {
        this._cancelPendingPrepare();
        return null;
      }
      if (sealOnExit) {
        const endAt =
          this.state === "ENDING_GRACE" && this.active.meta.grace?.stop_ms
            ? Number(this.active.meta.grace.stop_ms)
            : this.pendingEndMs !== null
              ? Number(this.pendingEndMs)
              : this.nowFn();
        return this._sealActiveUnlocked({ endMs: endAt, reason: "seal_on_exit" });
      }
      this._cancelPendingPrepare();
      this.recordConnectionGap("process_shutdown", this.nowFn());
      this.active.onlineAgg.flushCurrent();
      this.active.rawWriter.close();
      this.active.lapWriter.close();
      this.active.onlineWriter.close();
      writeJsonAtomic(path.join(this.active.sessionDir, "session_meta.json"), this.active.meta);
      const res = { sessionDir: this.active.sessionDir, meta: this.active.meta };
      this.active = null;
      this.state = "IDLE";
      return res;
    });
  }
}

export function replaySessionRawFile(sessionDir, { writeFiles = true } = {}) {
  const absDir = path.resolve(sessionDir);
  const metaPath = path.join(absDir, "session_meta.json");
  const rawPath = path.join(absDir, "raw_events.jsonl");
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  const lines = fs
    .readFileSync(rawPath, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);

  const laplaceEvents = [];
  const onlineSeries = [];
  const onlineAgg = new OnlineMinuteAggregator(meta.start_ms || 0, (bucket) => {
    onlineSeries.push(bucket);
  });

  for (const line of lines) {
    const rec = JSON.parse(line);
    if (rec.cmd === "_HEARTBEAT") {
      if (rec.offline_margin === undefined || rec.offline_margin === null) {
        onlineAgg.recordSample({
          ts_ms: rec.recv_ts_ms,
          kind: "heartbeat",
          heartbeat: Number(rec.payload?.online || 0),
        });
      }
      continue;
    }

    const parsed = parseRawCommand(rec.payload, {
      roomId: meta.room_id,
      streamerUid: meta.streamer_uid,
      rawSeq: rec.seq,
      recvTsMs: rec.recv_ts_ms,
      offlineMargin: rec.offline_margin ?? null,
      offlineEventId: rec.offline_event_id ?? null,
    });
    for (const ev of parsed.events) {
      laplaceEvents.push(ev);
    }
    if (rec.offline_margin === undefined || rec.offline_margin === null) {
      for (const sample of parsed.onlineSamples) {
        onlineAgg.recordSample(sample);
      }
    }
  }
  onlineAgg.flushCurrent();

  if (writeFiles) {
    writeTextAtomic(
      path.join(absDir, "laplace_events.jsonl"),
      laplaceEvents.map((e) => JSON.stringify(e)).join("\n") + (laplaceEvents.length ? "\n" : "")
    );
    writeTextAtomic(
      path.join(absDir, "online_series.jsonl"),
      onlineSeries.map((e) => JSON.stringify(e)).join("\n") + (onlineSeries.length ? "\n" : "")
    );
  }
  return { laplaceEvents, onlineSeries, rawCount: lines.length };
}
