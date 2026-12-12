import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

export const DEFAULT_EXPECTED_ROOM_ID = 1907445415;
export const DEFAULT_EXPECTED_STREAMER_UID = "3707022289668908";
export const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB compressed limit
export const MAX_DECOMPRESSED_BYTES = 100 * 1024 * 1024; // 100 MB decompressed bomb guard

export const CAPTURE_FILE_RE =
  /^captures\/(\d{4}-\d{2})\/(\d{8}-\d{4}(?:-\d+)?)\/([a-z0-9][a-z0-9_-]{1,31})\/(laplace_events\.jsonl\.gz|online_series\.jsonl\.gz|session_meta\.json)$/;

const REQUIRED_BUNDLE_FILES = [
  "laplace_events.jsonl.gz",
  "online_series.jsonl.gz",
  "session_meta.json",
];

const VALID_EVENT_KINDS = new Set(["dm", "sticker", "sc", "guard", "gift"]);
const VALID_CHAT_MARGINS = new Set(["pre_stream", "post_stream"]);
const VALID_PAID_MARGINS = new Set(["offline_paid"]);

const FORBIDDEN_META_KEYS = new Set([
  "DedeUserID",
  "DedeUserID__ckMd5",
  "SESSDATA",
  "bili_jct",
  "ac_time_value",
  "buvid3",
  "buvid4",
  "GITHUB_TOKEN",
  "HTTP_ADMIN_TOKEN",
  "http_admin_token",
  "pending_confirm",
]);

const LEAK_PATTERNS = [
  /SESSDATA=/i,
  /bili_jct=/i,
  /ac_time_value/i,
  /DedeUserID/i,
  /HTTP_ADMIN_TOKEN/i,
  /\bgh[pousr]_[A-Za-z0-9]{12,}/,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/,
  /Bearer\s+[A-Za-z0-9._-]{12,}/i,
];

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function isNonNegInt(val) {
  return typeof val === "number" && Number.isInteger(val) && val >= 0;
}

function isFiniteNonNegNumber(val) {
  return typeof val === "number" && Number.isFinite(val) && val >= 0;
}

function checkLeaks(text, label, errors) {
  for (const re of LEAK_PATTERNS) {
    if (re.test(text)) {
      errors.push(`${label}: forbidden credential/token pattern detected (${re.toString()})`);
    }
  }
}

export function gunzipBounded(gzBuf, maxDecompressedBytes = MAX_DECOMPRESSED_BYTES) {
  const gunzip = zlib.createGunzip();
  const chunks = [];
  let total = 0;

  // Synchronous streaming feed using zlib's internal _processChunk is avoided; use zlib.gunzipSync with maxOutputLength
  // supported natively in Node 24 for exact deterministic cap without OOM!
  const out = zlib.gunzipSync(gzBuf, { maxOutputLength: maxDecompressedBytes + 1 });
  if (out.length > maxDecompressedBytes) {
    throw new Error(`Decompressed size exceeds cap ${maxDecompressedBytes} bytes`);
  }
  void gunzip;
  void chunks;
  void total;
  return out;
}

export function validateEventLine(obj) {
  if (!isPlainObject(obj)) {
    return "must be a JSON object";
  }
  if (!isNonNegInt(obj.raw_seq)) {
    return "raw_seq must be a non-negative integer";
  }
  const subIdx = obj.sub_idx === undefined ? 0 : obj.sub_idx;
  if (!isNonNegInt(subIdx)) {
    return "sub_idx must be a non-negative integer";
  }
  if (typeof obj.raw_cmd !== "string" || !obj.raw_cmd.trim()) {
    return "raw_cmd must be a non-empty string";
  }
  if (typeof obj.ts_ms !== "number" || !Number.isFinite(obj.ts_ms) || obj.ts_ms <= 0) {
    return "ts_ms must be a finite positive number";
  }
  if (typeof obj.recv_ts_ms !== "number" || !Number.isFinite(obj.recv_ts_ms) || obj.recv_ts_ms <= 0) {
    return "recv_ts_ms must be a finite positive number";
  }
  if (typeof obj.kind !== "string" || !VALID_EVENT_KINDS.has(obj.kind)) {
    return `invalid kind=${JSON.stringify(obj.kind)}`;
  }
  if (obj.uid !== undefined && obj.uid !== null && (!Number.isInteger(obj.uid) || typeof obj.uid === "boolean")) {
    return "uid must be an integer or null";
  }
  if (obj.is_anon !== undefined && typeof obj.is_anon !== "boolean") {
    return "is_anon must be a boolean";
  }
  if (obj.username !== undefined && obj.username !== null && typeof obj.username !== "string") {
    return "username must be a string or null";
  }
  if (obj.message !== undefined && obj.message !== null && typeof obj.message !== "string") {
    return "message must be a string or null";
  }

  if (obj.offline_margin !== undefined && obj.offline_margin !== null) {
    if (typeof obj.offline_margin !== "string") {
      return "offline_margin must be a string or null";
    }
    if (obj.kind === "dm" || obj.kind === "sticker") {
      if (!VALID_CHAT_MARGINS.has(obj.offline_margin)) {
        return `offline_margin='${obj.offline_margin}' invalid for kind='${obj.kind}'`;
      }
    } else if (!VALID_PAID_MARGINS.has(obj.offline_margin)) {
      return `offline_margin='${obj.offline_margin}' invalid for kind='${obj.kind}'`;
    }
  }

  for (const pf of ["price", "priceNormalized", "paid_cny"]) {
    if (obj[pf] !== undefined && obj[pf] !== null && !isFiniteNonNegNumber(obj[pf])) {
      return `${pf} must be a non-negative finite number`;
    }
  }

  if (obj.kind === "gift") {
    if (!isNonNegInt(obj.giftId)) {
      return "gift.giftId must be a non-negative integer";
    }
    if (!isNonNegInt(obj.giftAmount)) {
      return "gift.giftAmount must be a non-negative integer";
    }
    if (obj.coinType !== undefined && obj.coinType !== null && typeof obj.coinType !== "string") {
      return "gift.coinType must be a string";
    }
    if (obj.blindGift !== undefined && obj.blindGift !== null) {
      if (!isPlainObject(obj.blindGift)) {
        return "gift.blindGift must be an object or null";
      }
      if (
        obj.blindGift.original_gift_price !== undefined &&
        obj.blindGift.original_gift_price !== null &&
        !isFiniteNonNegNumber(obj.blindGift.original_gift_price)
      ) {
        return "gift.blindGift.original_gift_price must be a non-negative finite number";
      }
    }
  } else if (obj.kind === "guard") {
    if (!isNonNegInt(obj.toastType)) {
      return "guard.toastType must be a non-negative integer";
    }
    if (obj.toastAmount !== undefined && obj.toastAmount !== null && !isNonNegInt(obj.toastAmount)) {
      return "guard.toastAmount must be a non-negative integer";
    }
  }

  return null;
}

export function validateOnlineLine(obj) {
  if (!isPlainObject(obj)) {
    return "must be a JSON object";
  }
  if (!isFiniteNonNegNumber(obj.minute_ts_ms)) {
    return "minute_ts_ms must be a non-negative finite number";
  }
  if (typeof obj.t_sec !== "number" || !Number.isFinite(obj.t_sec)) {
    return "t_sec must be a finite number";
  }
  if (!isNonNegInt(obj.samples)) {
    return "samples must be a non-negative integer";
  }
  for (const field of [
    "watched_max",
    "online_count_avg",
    "online_count_max",
    "rank_count_avg",
    "rank_count_max",
    "heartbeat_max",
  ]) {
    if (obj[field] !== undefined && obj[field] !== null && !isFiniteNonNegNumber(obj[field])) {
      return `${field} must be a non-negative finite number or null`;
    }
  }
  return null;
}

export function parseGitRawDiffZ(rawBuf) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf || "");
  const entries = [];
  let offset = 0;
  while (offset < buf.length) {
    const nul1 = buf.indexOf(0, offset);
    if (nul1 < 0) {
      throw new Error("Malformed git diff --raw -z output: missing metadata NUL terminator");
    }
    const meta = buf.subarray(offset, nul1).toString("utf8");
    const nul2 = buf.indexOf(0, nul1 + 1);
    if (nul2 < 0) {
      throw new Error("Malformed git diff --raw -z output: missing path NUL terminator");
    }
    const filePath = buf.subarray(nul1 + 1, nul2).toString("utf8");
    offset = nul2 + 1;

    if (!meta.startsWith(":")) {
      throw new Error(`Malformed git diff --raw record header: ${meta}`);
    }
    const parts = meta.slice(1).split(/\s+/);
    if (parts.length < 5) {
      throw new Error(`Malformed git diff --raw metadata: ${meta}`);
    }
    const [oldMode, newMode, oldSha, newSha, status] = parts;
    entries.push({ oldMode, newMode, oldSha, newSha, status, path: filePath });
  }
  return entries;
}

export function listGitChangedEntries(rootDir, baseSha, headSha) {
  const absRoot = path.resolve(rootDir);
  const mergeBase = execFileSync(
    "git",
    ["-C", absRoot, "merge-base", baseSha, headSha],
    { encoding: "utf8" }
  ).trim();
  if (!mergeBase) {
    throw new Error(`Unable to compute merge-base between ${baseSha} and ${headSha}`);
  }
  const rawDiff = execFileSync(
    "git",
    ["-C", absRoot, "diff", "--raw", "-z", "--no-renames", mergeBase, headSha]
  );
  return parseGitRawDiffZ(rawDiff);
}

export function validateCaptureBundle(
  rootDir,
  changedItems,
  {
    expectedRoomId = DEFAULT_EXPECTED_ROOM_ID,
    expectedStreamerUid = DEFAULT_EXPECTED_STREAMER_UID,
    maxFileBytes = MAX_FILE_BYTES,
    maxDecompressedBytes = MAX_DECOMPRESSED_BYTES,
  } = {}
) {
  const absRoot = path.resolve(rootDir);
  const realRoot = fs.existsSync(absRoot) ? fs.realpathSync(absRoot) : absRoot;
  const realCapturesRoot = path.join(realRoot, "captures");
  const errors = [];
  const bundleDirs = new Map();

  if (!Array.isArray(changedItems) || changedItems.length === 0) {
    return {
      ok: false,
      errors: ["No changed files supplied to PR validator."],
      sessionsChecked: [],
      summaryMarkdown: "",
    };
  }

  for (const item of changedItems) {
    const isObj = isPlainObject(item);
    const rawPath = isObj ? item.path : item;
    const normPath = String(rawPath || "").replace(/\\/g, "/").replace(/^\.\//, "").trim();
    if (!normPath) continue;

    if (isObj) {
      if (item.status !== "A" && item.status !== "M") {
        errors.push(
          `Disallowed git status '${item.status}' on '${normPath}': PRs may only Add (A) or Modify (M) capture files`
        );
        continue;
      }
      if (item.newMode !== "100644") {
        errors.push(
          `Disallowed git mode '${item.newMode}' on '${normPath}': only regular files (100644) are permitted (symlinks/executables/submodules forbidden)`
        );
        continue;
      }
    }

    const match = CAPTURE_FILE_RE.exec(normPath);
    if (!match) {
      errors.push(
        `Disallowed changed path '${normPath}': PRs may only add/update captures/YYYY-MM/YYYYMMDD-HHMM/<recorder_id>/{laplace_events.jsonl.gz,online_series.jsonl.gz,session_meta.json}`
      );
      continue;
    }
    const [, yearMonth, sessionDir, recorderId] = match;
    const bundleKey = `captures/${yearMonth}/${sessionDir}/${recorderId}`;
    if (!bundleDirs.has(bundleKey)) {
      bundleDirs.set(bundleKey, { yearMonth, sessionDir, recorderId, bundleKey });
    }
  }

  const sessionsChecked = [];

  for (const info of bundleDirs.values()) {
    const { yearMonth, sessionDir, recorderId, bundleKey } = info;
    const absBundle = path.join(absRoot, bundleKey);

    for (const reqFile of REQUIRED_BUNDLE_FILES) {
      const fpath = path.join(absBundle, reqFile);
      if (!fs.existsSync(fpath)) {
        errors.push(`${bundleKey}: missing required file '${reqFile}'`);
        continue;
      }
      const lst = fs.lstatSync(fpath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        errors.push(`${bundleKey}/${reqFile}: must be a regular non-symlink file`);
        continue;
      }
      const realFile = fs.realpathSync(fpath);
      const relFromCaptures = path.relative(realCapturesRoot, realFile);
      if (relFromCaptures.startsWith("..") || path.isAbsolute(relFromCaptures)) {
        errors.push(`${bundleKey}/${reqFile}: resolved path escapes captures/ directory`);
        continue;
      }
      if (lst.size > maxFileBytes) {
        errors.push(`${bundleKey}/${reqFile}: size ${lst.size} exceeds cap ${maxFileBytes}`);
      }
    }

    const metaPath = path.join(absBundle, "session_meta.json");
    if (!fs.existsSync(metaPath) || fs.lstatSync(metaPath).isSymbolicLink()) continue;

    let meta;
    try {
      const metaText = fs.readFileSync(metaPath, "utf8");
      checkLeaks(metaText, `${bundleKey}/session_meta.json`, errors);
      meta = JSON.parse(metaText);
    } catch (err) {
      errors.push(`${bundleKey}/session_meta.json: invalid JSON (${err.message})`);
      continue;
    }

    if (!isPlainObject(meta)) {
      errors.push(`${bundleKey}/session_meta.json: root must be a JSON object`);
      continue;
    }

    for (const badKey of FORBIDDEN_META_KEYS) {
      if (Object.prototype.hasOwnProperty.call(meta, badKey)) {
        errors.push(`${bundleKey}/session_meta.json: forbidden key '${badKey}' must not be present`);
      }
    }

    if (Number(meta.room_id) !== Number(expectedRoomId)) {
      errors.push(`${bundleKey}/session_meta.json: room_id=${meta.room_id} != expected ${expectedRoomId}`);
    }
    if (String(meta.streamer_uid) !== String(expectedStreamerUid)) {
      errors.push(
        `${bundleKey}/session_meta.json: streamer_uid=${meta.streamer_uid} != expected ${expectedStreamerUid}`
      );
    }
    if (meta.recorder_id !== recorderId) {
      errors.push(`${bundleKey}/session_meta.json: recorder_id='${meta.recorder_id}' != path '${recorderId}'`);
    }
    if (meta.session_dir !== sessionDir) {
      errors.push(`${bundleKey}/session_meta.json: session_dir='${meta.session_dir}' != path '${sessionDir}'`);
    }
    if (!String(meta.start_cst || "").startsWith(yearMonth)) {
      errors.push(`${bundleKey}/session_meta.json: start_cst='${meta.start_cst}' not in '${yearMonth}'`);
    }
    if (meta.sealed !== true) {
      errors.push(`${bundleKey}/session_meta.json: sealed must be true`);
    }

    const manifestFiles = isPlainObject(meta.seal_manifest?.files) ? meta.seal_manifest.files : null;
    if (!manifestFiles) {
      errors.push(`${bundleKey}/session_meta.json: missing seal_manifest.files object`);
      continue;
    }

    for (const gzName of ["laplace_events.jsonl.gz", "online_series.jsonl.gz"]) {
      const gzPath = path.join(absBundle, gzName);
      if (!fs.existsSync(gzPath) || fs.lstatSync(gzPath).isSymbolicLink()) continue;

      const manifestEntry = manifestFiles[gzName];
      if (!isPlainObject(manifestEntry)) {
        errors.push(`${bundleKey}/session_meta.json: missing seal_manifest entry for '${gzName}'`);
        continue;
      }
      if (!isNonNegInt(manifestEntry.bytes)) {
        errors.push(`${bundleKey}/session_meta.json: seal_manifest.${gzName}.bytes must be non-negative int`);
      }
      if (typeof manifestEntry.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(manifestEntry.sha256)) {
        errors.push(`${bundleKey}/session_meta.json: seal_manifest.${gzName}.sha256 must be 64-hex`);
      }
      if (!isNonNegInt(manifestEntry.lines)) {
        errors.push(`${bundleKey}/session_meta.json: seal_manifest.${gzName}.lines must be non-negative int`);
      }

      const gzBuf = fs.readFileSync(gzPath);
      if (gzBuf.length > maxFileBytes) {
        errors.push(`${bundleKey}/${gzName}: size ${gzBuf.length} exceeds cap ${maxFileBytes}`);
        continue;
      }
      const actualSha = crypto.createHash("sha256").update(gzBuf).digest("hex");
      if (gzBuf.length !== manifestEntry.bytes) {
        errors.push(
          `${bundleKey}/${gzName}: byte count ${gzBuf.length} != seal_manifest ${manifestEntry.bytes}`
        );
      }
      if (actualSha.toLowerCase() !== String(manifestEntry.sha256 || "").toLowerCase()) {
        errors.push(
          `${bundleKey}/${gzName}: sha256 ${actualSha} != seal_manifest ${manifestEntry.sha256}`
        );
      }

      let plainText = "";
      try {
        plainText = gunzipBounded(gzBuf, maxDecompressedBytes).toString("utf8");
      } catch (err) {
        errors.push(`${bundleKey}/${gzName}: gunzip failed (${err.message})`);
        continue;
      }

      checkLeaks(plainText, `${bundleKey}/${gzName}`, errors);

      let parsedLines = 0;
      const lines = plainText.split(/\r?\n/);
      const rowValidator = gzName === "laplace_events.jsonl.gz" ? validateEventLine : validateOnlineLine;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        parsedLines += 1;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch (err) {
          errors.push(`${bundleKey}/${gzName} line ${i + 1}: invalid JSON (${err.message})`);
          break;
        }
        const rowErr = rowValidator(obj);
        if (rowErr) {
          errors.push(`${bundleKey}/${gzName} line ${i + 1}: schema violation (${rowErr})`);
          break;
        }
      }
      if (parsedLines !== manifestEntry.lines) {
        errors.push(
          `${bundleKey}/${gzName}: line count ${parsedLines} != seal_manifest ${manifestEntry.lines}`
        );
      }
    }

    sessionsChecked.push({
      bundleKey,
      title: meta.title,
      start_cst: meta.start_cst,
      end_cst: meta.end_cst,
      duration_seconds: meta.duration_seconds,
      counts: meta.counts || {},
      identity_stats: meta.identity_stats || {},
      gaps: (meta.gaps || []).length,
    });
  }

  const ok = errors.length === 0 && sessionsChecked.length > 0;
  const rows = sessionsChecked
    .map((s) => {
      const c = s.counts;
      const idn = s.identity_stats;
      return `| \`${s.bundleKey}\` | ${s.duration_seconds ?? 0}s | dm=${c.dm ?? 0}, sc=${c.sc ?? 0}, guard=${c.guard ?? 0}, gift=${c.gift ?? 0} | identified=${idn.identified ?? 0}, anon=${idn.anon ?? 0} | ${s.gaps} |`;
    })
    .join("\n");

  const summaryMarkdown = [
    `### Capture PR Validation: ${ok ? "PASSED" : "FAILED"}`,
    "",
    sessionsChecked.length
      ? [
          "| Capture Bundle | Duration | Counts | Identity | Gaps |",
          "| --- | ---: | --- | --- | ---: |",
          rows,
        ].join("\n")
      : "_No valid capture bundles inspected._",
    errors.length ? `\n#### Errors (${errors.length})\n${errors.map((e) => `- ${e}`).join("\n")}` : "",
  ].join("\n");

  return { ok, errors, sessionsChecked, summaryMarkdown };
}

function main() {
  const args = process.argv.slice(2);
  let rootDir = process.cwd();
  let filesArg = "";
  let baseSha = "";
  let headSha = "";
  let summaryOut = "";

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--root" && i + 1 < args.length) rootDir = args[++i];
    else if (args[i] === "--files" && i + 1 < args.length) filesArg = args[++i];
    else if (args[i] === "--base-sha" && i + 1 < args.length) baseSha = args[++i];
    else if (args[i] === "--head-sha" && i + 1 < args.length) headSha = args[++i];
    else if (args[i] === "--summary-out" && i + 1 < args.length) summaryOut = args[++i];
  }

  let changedItems;
  if (baseSha && headSha) {
    changedItems = listGitChangedEntries(rootDir, baseSha, headSha);
  } else {
    changedItems = filesArg
      ? filesArg.split(/\r?\n|,/).map((s) => s.trim()).filter(Boolean)
      : [];
  }

  const expectedRoomId = Number(process.env.EXPECTED_ROOM_ID || DEFAULT_EXPECTED_ROOM_ID);
  const expectedStreamerUid = String(
    process.env.EXPECTED_STREAMER_UID || DEFAULT_EXPECTED_STREAMER_UID
  );

  const res = validateCaptureBundle(rootDir, changedItems, {
    expectedRoomId,
    expectedStreamerUid,
  });

  if (summaryOut) {
    fs.writeFileSync(summaryOut, res.summaryMarkdown, "utf8");
  }
  process.stdout.write(`${JSON.stringify({ ok: res.ok, errors: res.errors, checked: res.sessionsChecked.length }, null, 2)}\n`);
  return res.ok ? 0 : 1;
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  process.exit(main());
}
