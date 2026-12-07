import fs from "node:fs";
import path from "node:path";

export const DEFAULT_ROOM_ID = 1907445415;
export const DEFAULT_STREAMER_UID = "3707022289668908";
export const RECORDER_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
export const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export function parseEnvContent(content) {
  const parsed = {};
  for (const rawLine of String(content || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    } else {
      const commentIdx = val.indexOf(" #");
      if (commentIdx >= 0) val = val.slice(0, commentIdx).trim();
    }
    parsed[key] = val;
  }
  return parsed;
}

export function loadDotEnv(envPath, targetEnv = process.env) {
  if (!envPath || !fs.existsSync(envPath)) return {};
  const parsed = parseEnvContent(fs.readFileSync(envPath, "utf8"));
  for (const [k, v] of Object.entries(parsed)) {
    if (targetEnv[k] === undefined || targetEnv[k] === "") {
      targetEnv[k] = v;
    }
  }
  return parsed;
}

function parseBool(val, fallback = false) {
  if (val === undefined || val === null || val === "") return fallback;
  const s = String(val).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return fallback;
}

function parseBoundedInt(val, fallback, minVal, maxVal) {
  if (val === undefined || val === null || val === "") return fallback;
  const n = Number.parseInt(String(val), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(minVal, Math.min(maxVal, n));
}

function parseCsvList(val) {
  if (val === undefined || val === null || val === "") return [];
  return String(val)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
}

export function loadCollectorConfig({ baseDir = process.cwd(), envFile = null, env = null } = {}) {
  const resolvedBase = path.resolve(baseDir);
  const mergedEnv = env ? { ...env } : { ...process.env };
  const resolvedEnvPath = envFile ? path.resolve(resolvedBase, envFile) : path.join(resolvedBase, ".env");
  loadDotEnv(resolvedEnvPath, mergedEnv);

  const roomRaw = mergedEnv.ROOM_ID ?? String(DEFAULT_ROOM_ID);
  const roomId = Number.parseInt(String(roomRaw).trim(), 10);
  if (!Number.isInteger(roomId) || roomId <= 0) {
    throw new Error(`Invalid ROOM_ID: ${roomRaw}`);
  }

  const uidRaw = String(mergedEnv.STREAMER_UID ?? DEFAULT_STREAMER_UID).trim();
  let streamerUidMode = "strict";
  let streamerUid = uidRaw;
  if (uidRaw.toLowerCase() === "auto") {
    streamerUidMode = "auto";
    streamerUid = null;
  } else if (!/^\d+$/.test(uidRaw) || uidRaw === "0") {
    throw new Error(`Invalid STREAMER_UID (expected positive integer or 'auto'): ${uidRaw}`);
  }

  const recorderId = String(mergedEnv.RECORDER_ID ?? "vps-main").trim();
  if (!RECORDER_ID_RE.test(recorderId)) {
    throw new Error(
      `Invalid RECORDER_ID '${recorderId}': must match ${RECORDER_ID_RE.toString()}`
    );
  }

  const dataDir = path.resolve(resolvedBase, mergedEnv.DATA_DIR || "./data");
  const credentialsFile = path.resolve(
    resolvedBase,
    mergedEnv.CREDENTIALS_FILE || "./credentials/credentials.json"
  );

  const prEnabled = parseBool(mergedEnv.GITHUB_PR_ENABLED, false);
  const githubPr = {
    enabled: prEnabled,
    upstreamRepo: String(mergedEnv.GITHUB_UPSTREAM_REPO || "").trim(),
    forkRepo: String(mergedEnv.GITHUB_FORK_REPO || "").trim(),
    baseBranch: String(mergedEnv.GITHUB_BASE_BRANCH || "main").trim() || "main",
    token: String(mergedEnv.GITHUB_TOKEN || "").trim(),
    apiBase: String(mergedEnv.GITHUB_API_BASE || "https://api.github.com").trim().replace(/\/+$/, ""),
  };

  if (githubPr.enabled) {
    for (const [k, v] of [
      ["GITHUB_UPSTREAM_REPO", githubPr.upstreamRepo],
      ["GITHUB_FORK_REPO", githubPr.forkRepo],
      ["GITHUB_TOKEN", githubPr.token],
    ]) {
      if (!v) {
        throw new Error(`GITHUB_PR_ENABLED=true requires ${k}`);
      }
    }
  }

  const preStreamChatSec = parseBoundedInt(mergedEnv.PRE_STREAM_CHAT_SEC, 600, 0, 1800);
  const postStreamChatSec = parseBoundedInt(mergedEnv.POST_STREAM_CHAT_SEC, 300, 0, 1800);
  const minGraceSec = Math.min(3600, 2 * postStreamChatSec);
  const rawGraceSec =
    mergedEnv.END_GRACE_SEC !== undefined && mergedEnv.END_GRACE_SEC !== ""
      ? parseBoundedInt(mergedEnv.END_GRACE_SEC, Math.max(600, minGraceSec), 0, 3600)
      : Math.max(600, minGraceSec);
  const endGraceSec = Math.min(3600, Math.max(minGraceSec, rawGraceSec));
  const offlinePaidToNext = parseBool(mergedEnv.OFFLINE_PAID_TO_NEXT, true);
  const minMarginDurationSec = parseBoundedInt(mergedEnv.MIN_MARGIN_DURATION_SEC, 120, 0, 3600);
  const credWatchIntervalSec = parseBoundedInt(mergedEnv.CRED_WATCH_INTERVAL_SEC, 60, 0, 3600);

  const httpApiEnabled = parseBool(mergedEnv.HTTP_API_ENABLED, true);
  const httpHost = String(mergedEnv.HTTP_HOST ?? "127.0.0.1").trim() || "127.0.0.1";
  if (httpApiEnabled && !ALLOWED_LOOPBACK_HOSTS.has(httpHost.toLowerCase())) {
    throw new Error(
      `Refusing non-loopback HTTP_HOST '${httpHost}': admin HTTP API must bind strictly to 127.0.0.1, ::1, or localhost (use SSH tunnel or TLS reverse proxy for remote access).`
    );
  }
  const httpApi = {
    enabled: httpApiEnabled,
    host: httpHost,
    port: parseBoundedInt(mergedEnv.HTTP_PORT, 19074, 0, 65535),
    adminToken: String(mergedEnv.HTTP_ADMIN_TOKEN || "").trim(),
  };

  const isTestMode =
    roomId !== DEFAULT_ROOM_ID || streamerUidMode === "auto" || !githubPr.enabled;

  const wsPreferredHosts = parseCsvList(mergedEnv.WS_PREFERRED_HOSTS);
  const wsAvoidHosts = parseCsvList(mergedEnv.WS_AVOID_HOSTS);
  const wsDiagnosticLogSec =
    String(mergedEnv.WS_DIAGNOSTIC_LOG_SEC ?? "").trim() === "0"
      ? 0
      : parseBoundedInt(mergedEnv.WS_DIAGNOSTIC_LOG_SEC, 60, 15, 600);
  const wsDualActive = parseBool(mergedEnv.WS_DUAL_ACTIVE, false);
  const wsDualDedupWindowMs = parseBoundedInt(mergedEnv.WS_DUAL_DEDUP_WINDOW_MS, 30_000, 5000, 120_000);

  return {
    baseDir: resolvedBase,
    roomId,
    streamerUidMode,
    streamerUid,
    recorderId,
    dataDir,
    credentialsFile,
    pollIntervalSec: parseBoundedInt(mergedEnv.POLL_INTERVAL_SEC, 45, 15, 120),
    cookieCheckIntervalHours: parseBoundedInt(mergedEnv.COOKIE_CHECK_INTERVAL_HOURS, 24, 1, 168),
    rawRetentionDays: parseBoundedInt(mergedEnv.RAW_RETENTION_DAYS, 14, 0, 3650),
    timezone: String(mergedEnv.TIMEZONE || "Asia/Shanghai").trim() || "Asia/Shanghai",
    userAgent: String(mergedEnv.USER_AGENT || DEFAULT_USER_AGENT).trim() || DEFAULT_USER_AGENT,
    allowAnonymousFallback: parseBool(mergedEnv.ALLOW_ANONYMOUS_FALLBACK, false),
    sealOnExit: parseBool(mergedEnv.SEAL_ON_EXIT, false),
    autoConnect: parseBool(mergedEnv.AUTO_CONNECT, true),
    preStreamChatSec,
    postStreamChatSec,
    endGraceSec,
    offlinePaidToNext,
    minMarginDurationSec,
    credWatchIntervalSec,
    wsPreferredHosts,
    wsAvoidHosts,
    wsDiagnosticLogSec,
    wsDualActive,
    wsDualDedupWindowMs,
    httpApi,
    githubPr,
    isTestMode,
  };
}

export function maskSecretValue(val) {
  const s = String(val ?? "");
  if (!s) return "";
  if (s.length <= 6) return "***";
  return `${s.slice(0, 2)}***${s.slice(-2)}`;
}

export function redactSecrets(input, extraSecrets = []) {
  let out = typeof input === "string" ? input : String(input ?? "");
  for (const secret of extraSecrets) {
    if (secret && typeof secret === "string" && secret.length >= 4) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  out = out.replace(/(SESSDATA=)([^;\s&"']+)/gi, "$1[REDACTED]");
  out = out.replace(/(bili_jct=)([^;\s&"']+)/gi, "$1[REDACTED]");
  out = out.replace(/(ac_time_value["'=:\s]+)([^;\s&"',}]+)/gi, "$1[REDACTED]");
  out = out.replace(/(DedeUserID(?:__ckMd5)?=)([^;\s&"']+)/gi, "$1[REDACTED]");
  out = out.replace(/(refresh_token=)([^;\s&"']+)/gi, "$1[REDACTED]");
  out = out.replace(/(refresh_csrf=)([^;\s&"']+)/gi, "$1[REDACTED]");
  out = out.replace(/([?&]csrf=)([^&\s"']+)/gi, "$1[REDACTED]");
  out = out.replace(/([?&]key=)([^&\s"']+)/gi, "$1[REDACTED]");
  out = out.replace(/(Bearer\s+)([A-Za-z0-9._-]+)/gi, "$1[REDACTED]");
  out = out.replace(/(HTTP_ADMIN_TOKEN["'=:\s]+)([^;\s&"',}]+)/gi, "$1[REDACTED]");
  out = out.replace(/\b(gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{16,})\b/g, "[REDACTED_GH_TOKEN]");
  return out;
}

export function formatErrorDetails(err, secrets = []) {
  const baseMsg = redactSecrets(String(err?.message || err || "unknown error"), secrets);
  const visited = new Set();
  const codes = [];
  let syscall = null;
  let causeMsg = null;

  const walk = (node, depth, isRoot) => {
    if (!node || typeof node !== "object" || depth > 5 || visited.has(node)) return;
    visited.add(node);

    if (typeof node.code === "string" && node.code && !codes.includes(node.code)) {
      codes.push(node.code);
    }
    if (!syscall && typeof node.syscall === "string" && node.syscall) {
      syscall = node.syscall;
    }
    if (!isRoot && typeof node.message === "string" && node.message.trim()) {
      const cleaned = redactSecrets(node.message.trim(), secrets);
      if (cleaned && cleaned !== baseMsg) {
        causeMsg = cleaned;
      }
    }

    if (Array.isArray(node.errors) && node.errors.length > 0) {
      for (const subErr of node.errors) {
        if (subErr && typeof subErr === "object" && typeof subErr.code === "string" && subErr.code) {
          if (!codes.includes(subErr.code)) codes.push(subErr.code);
        }
      }
      walk(node.errors[0], depth + 1, false);
    }
    if (node.cause) {
      walk(node.cause, depth + 1, false);
    }
  };

  if (err && typeof err === "object") {
    walk(err, 0, true);
  }

  const code = codes.length > 1 ? codes.join(",") : codes[0] || null;
  let error = baseMsg;
  const causeSummary =
    code && causeMsg
      ? causeMsg.includes(code)
        ? causeMsg
        : `${code}: ${causeMsg}`
      : causeMsg || code;
  if (causeSummary && !baseMsg.includes(causeSummary)) {
    error = `${baseMsg} (${causeSummary})`;
  }

  return {
    error,
    ...(code ? { error_code: code } : {}),
    ...(syscall ? { error_syscall: syscall } : {}),
    ...(causeMsg ? { error_cause: causeMsg } : {}),
  };
}

function sanitizeLogValue(val, secrets) {
  if (val === null || val === undefined) return val;
  if (typeof val === "string") return redactSecrets(val, secrets);
  if (Array.isArray(val)) return val.map((item) => sanitizeLogValue(item, secrets));
  if (typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (
        /^(sessdata|bili_jct|ac_time_value|dedeuserid|refresh_token|refresh_csrf|token|key|password|authorization|http_admin_token|admintoken)$/i.test(
          k
        ) &&
        v
      ) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeLogValue(v, secrets);
      }
    }
    return out;
  }
  return val;
}

export function createLogger({
  component = "collector",
  secretProvider = () => [],
  writeLine = (line) => process.stdout.write(`${line}\n`),
} = {}) {
  const emit = (level, msg, extra = undefined) => {
    const secrets = secretProvider ? secretProvider() : [];
    const record = {
      ts: new Date().toISOString(),
      level,
      component,
      msg: redactSecrets(msg, secrets),
    };
    if (extra !== undefined) {
      record.extra = sanitizeLogValue(extra, secrets);
    }
    writeLine(JSON.stringify(record));
  };
  return {
    info: (msg, extra) => emit("INFO", msg, extra),
    warn: (msg, extra) => emit("WARN", msg, extra),
    error: (msg, extra) => emit("ERROR", msg, extra),
  };
}
