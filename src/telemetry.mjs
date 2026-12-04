import diagnosticsChannel from "node:diagnostics_channel";
import { monitorEventLoopDelay } from "node:perf_hooks";

/**
 * Zero-copy parser for the 16-byte Bilibili live WebSocket binary frame header.
 */
export function inspectBilibiliPacketHeader(data) {
  if (!data) {
    return { valid: false, bytes: 0, size: null, headerLen: null, protocol: null, op: null };
  }
  let buf;
  if (Buffer.isBuffer(data)) {
    buf = data;
  } else if (data instanceof ArrayBuffer) {
    buf = Buffer.from(data);
  } else if (ArrayBuffer.isView(data)) {
    buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  } else {
    const bytes = typeof data === "string" ? Buffer.byteLength(data) : 0;
    return { valid: false, bytes, size: null, headerLen: null, protocol: null, op: null };
  }

  const bytes = buf.byteLength;
  if (bytes < 16) {
    return { valid: false, bytes, size: null, headerLen: null, protocol: null, op: null };
  }

  const size = buf.readInt32BE(0);
  const headerLen = buf.readInt16BE(4);
  const protocol = buf.readInt16BE(6);
  const op = buf.readInt32BE(8);
  return { valid: true, bytes, size, headerLen, protocol, op };
}

function roundMs2(ns) {
  if (!Number.isFinite(ns) || ns < 0) return null;
  return Math.round((ns / 1e6) * 100) / 100;
}

/**
 * Monitors Node.js event loop delay without keeping the event loop alive on exit.
 */
export class EventLoopObserver {
  constructor({ resolutionMs = 20 } = {}) {
    this.resolutionMs = resolutionMs;
    this.histogram = null;
    this.started = false;
    this.peakMaxMs = 0;
  }

  start() {
    if (this.started) return;
    try {
      this.histogram = monitorEventLoopDelay({ resolution: this.resolutionMs });
      this.histogram.enable();
      this.started = true;
    } catch {
      this.histogram = null;
      this.started = false;
    }
  }

  stop() {
    if (this.histogram) {
      try {
        this.histogram.disable();
      } catch {
        // ignore disable errors on teardown
      }
    }
    this.started = false;
  }

  peek() {
    if (!this.histogram || !this.started) {
      return {
        p50_ms: null,
        p99_ms: null,
        max_ms: null,
        mean_ms: null,
        peak_max_ms: this.peakMaxMs > 0 ? this.peakMaxMs : null,
      };
    }
    const count = Number(this.histogram.count || 0);
    if (!Number.isFinite(count) || count <= 0) {
      return {
        p50_ms: null,
        p99_ms: null,
        max_ms: null,
        mean_ms: null,
        peak_max_ms: this.peakMaxMs > 0 ? this.peakMaxMs : null,
      };
    }
    const p50 = roundMs2(this.histogram.percentile(50));
    const p99 = roundMs2(this.histogram.percentile(99));
    const maxMs = roundMs2(this.histogram.max);
    const meanMs = roundMs2(this.histogram.mean);
    if (maxMs !== null && maxMs > this.peakMaxMs) {
      this.peakMaxMs = maxMs;
    }
    return {
      p50_ms: p50,
      p99_ms: p99,
      max_ms: maxMs,
      mean_ms: meanMs,
      peak_max_ms: this.peakMaxMs > 0 ? this.peakMaxMs : maxMs,
    };
  }

  sampleAndReset() {
    const stats = this.peek();
    if (this.histogram && this.started) {
      try {
        this.histogram.reset();
      } catch {
        // ignore reset errors
      }
    }
    return stats;
  }
}

/**
 * Subscribes to Node 24 Undici WebSocket diagnostics_channel events to capture
 * per-socket local endpoint (local_port) and OS-level socket_error details.
 */
export class UndiciWsDiagnostics {
  constructor({ nowFn = () => Date.now(), maxRecentErrors = 16 } = {}) {
    this.nowFn = nowFn;
    this.maxRecentErrors = Math.max(1, maxRecentErrors);
    this.endpointsByWs = new WeakMap();
    this.recentErrors = [];
    this.started = false;
    this._onOpen = (msg) => {
      if (!msg || !msg.websocket || typeof msg.websocket !== "object") return;
      const addr = msg.address;
      if (!addr || typeof addr !== "object") return;
      this.endpointsByWs.set(msg.websocket, {
        local_address: addr.address !== undefined && addr.address !== null ? String(addr.address) : null,
        local_port: Number.isInteger(addr.port) ? addr.port : addr.port != null ? Number(addr.port) : null,
        family: addr.family !== undefined && addr.family !== null ? String(addr.family) : null,
      });
    };
    this._onSocketError = (err) => {
      this._pushError(err, this.nowFn());
    };
  }

  _pushError(err, tsMs) {
    const code = err?.code || err?.cause?.code || null;
    const syscall = err?.syscall || err?.cause?.syscall || null;
    const message = err?.message ? String(err.message) : err ? String(err) : "";
    this.recentErrors.push({
      ts_ms: tsMs,
      code: code ? String(code) : null,
      syscall: syscall ? String(syscall) : null,
      message,
    });
    if (this.recentErrors.length > this.maxRecentErrors) {
      this.recentErrors.splice(0, this.recentErrors.length - this.maxRecentErrors);
    }
  }

  start() {
    if (this.started) return;
    try {
      diagnosticsChannel.channel("undici:websocket:open").subscribe(this._onOpen);
      diagnosticsChannel.channel("undici:websocket:socket_error").subscribe(this._onSocketError);
      this.started = true;
    } catch {
      this.stop();
    }
  }

  stop() {
    try {
      diagnosticsChannel.channel("undici:websocket:open").unsubscribe(this._onOpen);
    } catch {
      // ignore unsubscribe errors
    }
    try {
      diagnosticsChannel.channel("undici:websocket:socket_error").unsubscribe(this._onSocketError);
    } catch {
      // ignore unsubscribe errors
    }
    this.started = false;
  }

  getLocalEndpoint(rawWs) {
    if (!rawWs || typeof rawWs !== "object") return null;
    return this.endpointsByWs.get(rawWs) || null;
  }

  recordSyntheticSocketError(err, nowMs = this.nowFn()) {
    this._pushError(err, nowMs);
  }

  consumeRecentError(nowMs = this.nowFn(), maxAgeMs = 2500) {
    for (let i = this.recentErrors.length - 1; i >= 0; i--) {
      const entry = this.recentErrors[i];
      const age = nowMs - entry.ts_ms;
      if (age <= maxAgeMs && age >= -500) {
        this.recentErrors.splice(i, 1);
        return entry;
      }
    }
    return null;
  }
}
