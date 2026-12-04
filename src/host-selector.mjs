/**
 * Extracts a normalized cluster identifier from a WebSocket address so dual-path
 * selection can pick disjoint infrastructure clusters (e.g. `broadcastlv` vs `hw-sg-live-comet`).
 */
export function getHostCluster(address) {
  let hostname = "";
  const raw = String(address || "").trim();
  if (!raw) return "";
  try {
    hostname = new URL(raw).hostname || "";
  } catch {
    hostname = raw.replace(/^wss?:\/\//i, "").split("/")[0].split(":")[0];
  }
  const firstLabel = hostname.split(".")[0].toLowerCase();
  if (!firstLabel) return "";
  return firstLabel.replace(/-\d+$/, "");
}

const CLEAN_DISCONNECT_REASONS = new Set([
  "hot_swap",
  "shutdown",
  "secondary_recycle",
  "manual",
]);

/**
 * Pure in-memory per-host health tracker, short-lived/zero-push cooldown manager,
 * and candidate ranker for Bilibili `getDanmuInfo` WebSocket addresses.
 */
export class HostSelector {
  constructor({
    preferredHosts = [],
    avoidHosts = [],
    shortLivedThresholdMs = 90_000,
    zeroPushThresholdMs = 15_000,
    healthyResetMs = 300_000,
    cooldownScheduleMs = [300_000, 900_000, 1_800_000],
    nowFn = () => Date.now(),
  } = {}) {
    this.preferredHosts = this._normalizePatterns(preferredHosts);
    this.avoidHosts = this._normalizePatterns(avoidHosts);
    this.shortLivedThresholdMs = shortLivedThresholdMs;
    this.zeroPushThresholdMs = zeroPushThresholdMs;
    this.healthyResetMs = healthyResetMs;
    this.cooldownScheduleMs =
      Array.isArray(cooldownScheduleMs) && cooldownScheduleMs.length > 0
        ? cooldownScheduleMs
        : [300_000, 900_000, 1_800_000];
    this.nowFn = nowFn;
    this.hosts = new Map();
  }

  _normalizePatterns(list) {
    if (!Array.isArray(list)) return [];
    return list
      .map((s) => String(s || "").trim().toLowerCase())
      .filter((s) => s.length > 0);
  }

  _matchesAny(address, patterns) {
    if (!patterns || patterns.length === 0) return false;
    const lower = String(address || "").toLowerCase();
    return patterns.some((p) => lower.includes(p));
  }

  _ensureHost(address) {
    const key = String(address || "").trim();
    let st = this.hosts.get(key);
    if (!st) {
      st = {
        address: key,
        cluster: getHostCluster(key),
        consecutiveBad: 0,
        cooldownUntilMs: 0,
        lastAttemptMs: null,
        lastWelcomeMs: null,
        lastDisconnectMs: null,
        lastFailureReason: null,
        ewmaWelcomeRttMs: null,
        totalConnects: 0,
        healthyConnects: 0,
        shortLivedCount: 0,
        handshakeFailures: 0,
      };
      this.hosts.set(key, st);
    }
    return st;
  }

  recordAttempt(address, nowMs = this.nowFn()) {
    if (!address) return;
    const st = this._ensureHost(address);
    st.totalConnects += 1;
    st.lastAttemptMs = nowMs;
  }

  recordWelcome(address, { welcomeRttMs = null, nowMs = this.nowFn() } = {}) {
    if (!address) return;
    const st = this._ensureHost(address);
    st.lastWelcomeMs = nowMs;
    if (Number.isFinite(welcomeRttMs) && welcomeRttMs >= 0) {
      const rtt = Math.round(welcomeRttMs);
      st.ewmaWelcomeRttMs =
        st.ewmaWelcomeRttMs === null
          ? rtt
          : Math.round(st.ewmaWelcomeRttMs * 0.7 + rtt * 0.3);
    }
  }

  recordDisconnect(
    address,
    {
      connectedMs = 0,
      welcomeReceived = false,
      decodedMsgsReceived = 0,
      reason = "unknown",
      nowMs = this.nowFn(),
    } = {}
  ) {
    if (!address) return;
    const st = this._ensureHost(address);
    st.lastDisconnectMs = nowMs;
    const dur = Math.max(0, Number(connectedMs) || 0);

    if (CLEAN_DISCONNECT_REASONS.has(reason)) {
      if (welcomeReceived && dur >= this.healthyResetMs) {
        st.consecutiveBad = 0;
        st.cooldownUntilMs = 0;
        st.healthyConnects += 1;
      }
      return;
    }

    const isUnhealthy =
      !welcomeReceived ||
      dur < this.shortLivedThresholdMs ||
      (dur >= this.zeroPushThresholdMs && Number(decodedMsgsReceived || 0) === 0);

    if (isUnhealthy) {
      st.consecutiveBad += 1;
      if (!welcomeReceived) {
        st.handshakeFailures += 1;
      } else {
        st.shortLivedCount += 1;
      }
      const idx = Math.min(st.consecutiveBad - 1, this.cooldownScheduleMs.length - 1);
      st.cooldownUntilMs = nowMs + this.cooldownScheduleMs[idx];
      st.lastFailureReason = reason;
    } else if (dur >= this.healthyResetMs) {
      st.consecutiveBad = 0;
      st.cooldownUntilMs = 0;
      st.healthyConnects += 1;
    }
  }

  rankCandidates(
    addresses,
    {
      excludeAddresses = [],
      lastAddress = null,
      preferDifferentClusterFrom = null,
      strictExclude = false,
      nowMs = this.nowFn(),
    } = {}
  ) {
    const deduped = [];
    const seen = new Set();
    for (const raw of Array.isArray(addresses) ? addresses : []) {
      const addr = String(raw || "").trim();
      if (!addr || seen.has(addr)) continue;
      seen.add(addr);
      deduped.push(addr);
    }
    if (deduped.length === 0) return [];

    const excludeSet = new Set(
      (Array.isArray(excludeAddresses) ? excludeAddresses : [])
        .map((s) => String(s || "").trim())
        .filter(Boolean)
    );

    let pool = deduped.filter((addr) => !excludeSet.has(addr));
    if (pool.length === 0) {
      if (strictExclude) return [];
      pool = deduped.slice();
    }

    const origIndex = new Map();
    deduped.forEach((addr, idx) => origIndex.set(addr, idx));

    const targetCluster = preferDifferentClusterFrom
      ? getHostCluster(preferDifferentClusterFrom)
      : null;

    const available = [];
    const cooled = [];
    for (const addr of pool) {
      const st = this.hosts.get(addr);
      if (st && st.cooldownUntilMs > nowMs) {
        cooled.push(addr);
      } else {
        available.push(addr);
      }
    }

    available.sort((a, b) => {
      const aLast = lastAddress && a === lastAddress ? 1 : 0;
      const bLast = lastAddress && b === lastAddress ? 1 : 0;
      if (aLast !== bLast) return aLast - bLast;

      if (targetCluster) {
        const aSame = getHostCluster(a) === targetCluster ? 1 : 0;
        const bSame = getHostCluster(b) === targetCluster ? 1 : 0;
        if (aSame !== bSame) return aSame - bSame;
      }

      const stA = this.hosts.get(a);
      const stB = this.hosts.get(b);
      const aBad = stA && stA.consecutiveBad > 0 ? 1 : 0;
      const bBad = stB && stB.consecutiveBad > 0 ? 1 : 0;
      if (aBad !== bBad) return aBad - bBad;

      const aAvoid = this._matchesAny(a, this.avoidHosts) ? 1 : 0;
      const bAvoid = this._matchesAny(b, this.avoidHosts) ? 1 : 0;
      if (aAvoid !== bAvoid) return aAvoid - bAvoid;

      const aPref = this._matchesAny(a, this.preferredHosts) ? 0 : 1;
      const bPref = this._matchesAny(b, this.preferredHosts) ? 0 : 1;
      if (aPref !== bPref) return aPref - bPref;

      const aRtt = stA?.ewmaWelcomeRttMs ?? null;
      const bRtt = stB?.ewmaWelcomeRttMs ?? null;
      if (aRtt !== null && bRtt !== null && Math.abs(aRtt - bRtt) >= 25) {
        return aRtt - bRtt;
      }

      return origIndex.get(a) - origIndex.get(b);
    });

    cooled.sort((a, b) => {
      const aLast = lastAddress && a === lastAddress ? 1 : 0;
      const bLast = lastAddress && b === lastAddress ? 1 : 0;
      if (aLast !== bLast) return aLast - bLast;

      if (targetCluster) {
        const aSame = getHostCluster(a) === targetCluster ? 1 : 0;
        const bSame = getHostCluster(b) === targetCluster ? 1 : 0;
        if (aSame !== bSame) return aSame - bSame;
      }

      const aUntil = this.hosts.get(a)?.cooldownUntilMs ?? 0;
      const bUntil = this.hosts.get(b)?.cooldownUntilMs ?? 0;
      if (aUntil !== bUntil) return aUntil - bUntil;

      return origIndex.get(a) - origIndex.get(b);
    });

    return [...available, ...cooled];
  }

  getSnapshot(nowMs = this.nowFn()) {
    const out = [];
    for (const st of this.hosts.values()) {
      const remaining = Math.max(0, st.cooldownUntilMs - nowMs);
      out.push({
        address: st.address,
        cluster: st.cluster,
        in_cooldown: remaining > 0,
        cooldown_remaining_ms: remaining,
        consecutive_bad: st.consecutiveBad,
        ewma_welcome_rtt_ms: st.ewmaWelcomeRttMs,
        total_connects: st.totalConnects,
        healthy_connects: st.healthyConnects,
        short_lived_count: st.shortLivedCount,
        handshake_failures: st.handshakeFailures,
        last_failure_reason: st.lastFailureReason,
      });
    }
    out.sort((a, b) => a.address.localeCompare(b.address));
    return out;
  }
}
