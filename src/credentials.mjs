import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_USER_AGENT, formatErrorDetails, maskSecretValue } from "./config.mjs";

// Bilibili documented web cookie refresh RSA-OAEP public key
export const BILIBILI_REFRESH_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDLgd2OAkcGVtoE3ThUREbio0Eg
Uc/prcajMKXvkCKFCWhJYJcLkcM2DKKcSeFpD/j6Boy538YXnR6VhcuUJOhH2x71
nzPjfdTcqMz7djHum0qSZA0AyCBDABUqCrfNgCiJ00Ra7GmRj+YCK1NJEuewlb40
JNrRuoEUXpabUzGB8QIDAQAB
-----END PUBLIC KEY-----`;

export const REQUIRED_COOKIE_FIELDS = ["SESSDATA", "bili_jct", "DedeUserID", "buvid3"];

export function validateCredentialsShape(creds) {
  if (!creds || typeof creds !== "object") {
    return { valid: false, missing: [...REQUIRED_COOKIE_FIELDS] };
  }
  const missing = REQUIRED_COOKIE_FIELDS.filter(
    (k) => !creds[k] || String(creds[k]).trim() === "" || String(creds[k]).includes("REPLACE_WITH_")
  );
  if (!/^\d+$/.test(String(creds.DedeUserID || "").trim())) {
    if (!missing.includes("DedeUserID")) missing.push("DedeUserID");
  }
  return { valid: missing.length === 0, missing };
}

export function parseCredentialsInput(input) {
  if (!input || typeof input !== "object") {
    throw new Error("Credentials payload must be a JSON object");
  }
  const merged = {};
  if (typeof input.cookie === "string" && input.cookie.trim()) {
    const raw = input.cookie.replace(/^Cookie:\s*/i, "").trim();
    for (const part of raw.split(";")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx <= 0) continue;
      const k = trimmed.slice(0, eqIdx).trim();
      const v = trimmed.slice(eqIdx + 1).trim();
      if (k && v) merged[k] = v;
    }
  }
  for (const key of ["SESSDATA", "bili_jct", "DedeUserID", "DedeUserID__ckMd5", "buvid3", "buvid4", "ac_time_value"]) {
    if (input[key] !== undefined && input[key] !== null && String(input[key]).trim() !== "") {
      merged[key] = String(input[key]).trim();
    }
  }
  const shape = validateCredentialsShape(merged);
  if (!shape.valid) {
    throw new Error(`Invalid credentials: missing/invalid ${shape.missing.join(", ")}`);
  }
  return {
    SESSDATA: merged.SESSDATA,
    bili_jct: merged.bili_jct,
    DedeUserID: String(merged.DedeUserID),
    buvid3: merged.buvid3,
    ...(merged.DedeUserID__ckMd5 ? { DedeUserID__ckMd5: merged.DedeUserID__ckMd5 } : {}),
    ...(merged.buvid4 ? { buvid4: merged.buvid4 } : {}),
    ...(merged.ac_time_value ? { ac_time_value: merged.ac_time_value } : {}),
    updated_at: new Date().toISOString(),
  };
}

export function computeCredentialsFileSignature(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const buf = fs.readFileSync(filePath);
  const sha = crypto.createHash("sha256").update(buf).digest("hex");
  return `${buf.length}:${sha}`;
}

export function loadCredentials(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, "utf8");
  return JSON.parse(raw);
}

export function saveCredentialsAtomic(filePath, credsDoc) {
  const absPath = path.resolve(filePath);
  const dir = path.dirname(absPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Ignore on platforms where POSIX modes are unsupported (e.g. Windows).
  }

  const tmpPath = `${absPath}.cred.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  const payload = `${JSON.stringify(credsDoc, null, 2)}\n`;
  const fd = fs.openSync(tmpPath, "w", 0o600);
  try {
    fs.writeSync(fd, payload, 0, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // Ignore on Windows.
  }
  fs.renameSync(tmpPath, absPath);
  try {
    fs.chmodSync(absPath, 0o600);
  } catch {
    // Ignore on Windows.
  }
  return absPath;
}

export function buildCookieHeader(creds) {
  if (!creds) return "";
  const pairs = [];
  for (const key of ["SESSDATA", "bili_jct", "DedeUserID", "DedeUserID__ckMd5", "buvid3", "buvid4"]) {
    const val = creds[key];
    if (val !== undefined && val !== null && String(val).trim() !== "") {
      pairs.push(`${key}=${String(val).trim()}`);
    }
  }
  return pairs.join("; ");
}

export function computeCorrespondPath(timestampMs = Date.now(), publicKeyPem = BILIBILI_REFRESH_PUBLIC_KEY) {
  const plaintext = Buffer.from(`refresh_${timestampMs}`, "utf8");
  const encrypted = crypto.publicEncrypt(
    {
      key: publicKeyPem,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    plaintext
  );
  return encrypted.toString("hex");
}

export function extractSetCookieUpdates(headers) {
  if (!headers) return {};
  let rawCookies = [];
  if (typeof headers.getSetCookie === "function") {
    rawCookies = headers.getSetCookie();
  } else if (typeof headers.get === "function") {
    const headerVal = headers.get("set-cookie");
    if (headerVal) {
      // Split comma-joined Set-Cookie values carefully without breaking Expires=Wed, 01 Jan...
      rawCookies = headerVal.split(/,(?=\s*[A-Za-z0-9_-]+=)/);
    }
  } else if (Array.isArray(headers["set-cookie"])) {
    rawCookies = headers["set-cookie"];
  }

  const updates = {};
  const wanted = new Set(["SESSDATA", "bili_jct", "DedeUserID", "DedeUserID__ckMd5", "buvid3", "buvid4"]);
  for (const line of rawCookies) {
    const firstSemi = String(line).split(";")[0].trim();
    const eqIdx = firstSemi.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = firstSemi.slice(0, eqIdx).trim();
    const val = firstSemi.slice(eqIdx + 1).trim();
    if (wanted.has(name) && val) {
      updates[name] = val;
    }
  }
  return updates;
}

export function extractRefreshCsrfFromHtml(html) {
  const m = String(html || "").match(/<div\s+id=["']1-name["'][^>]*>([^<]+)<\/div>/i);
  return m ? m[1].trim() : null;
}

function buildBiliHeaders(creds, userAgent, referer = "https://www.bilibili.com/") {
  const headers = {
    "User-Agent": userAgent || DEFAULT_USER_AGENT,
    Referer: referer,
    Origin: "https://www.bilibili.com",
  };
  const cookie = buildCookieHeader(creds);
  if (cookie) headers.Cookie = cookie;
  return headers;
}

export async function checkNavAuth(creds, { fetchImpl = fetch, userAgent = DEFAULT_USER_AGENT } = {}) {
  try {
    const resp = await fetchImpl("https://api.bilibili.com/x/web-interface/nav", {
      method: "GET",
      headers: buildBiliHeaders(creds, userAgent),
    });
    if (!resp.ok) {
      return { ok: false, reason: `HTTP ${resp.status}` };
    }
    const body = await resp.json();
    const data = body?.data || {};
    const wbiImgUrl = data?.wbi_img?.img_url || "";
    const wbiSubUrl = data?.wbi_img?.sub_url || "";

    if (!creds) {
      return {
        ok: false,
        isLogin: Boolean(data.isLogin),
        wbiImgUrl,
        wbiSubUrl,
        reason: "no_credentials",
      };
    }

    if (body?.code !== 0 || !data.isLogin) {
      return {
        ok: false,
        code: body?.code,
        isLogin: Boolean(data.isLogin),
        wbiImgUrl,
        wbiSubUrl,
        reason: `not_logged_in(code=${body?.code})`,
      };
    }

    if (String(data.mid) !== String(creds.DedeUserID)) {
      return {
        ok: false,
        code: body.code,
        mid: String(data.mid),
        uname: data.uname || "",
        wbiImgUrl,
        wbiSubUrl,
        reason: `uid_mismatch(nav=${maskSecretValue(data.mid)}, file=${maskSecretValue(creds.DedeUserID)})`,
      };
    }

    return {
      ok: true,
      code: 0,
      mid: String(data.mid),
      uname: data.uname || "",
      wbiImgUrl,
      wbiSubUrl,
      reason: "ok",
    };
  } catch (err) {
    return { ok: false, reason: `request_error: ${formatErrorDetails(err).error}` };
  }
}

export async function checkCookieInfo(creds, { fetchImpl = fetch, userAgent = DEFAULT_USER_AGENT } = {}) {
  try {
    const csrf = encodeURIComponent(String(creds?.bili_jct || ""));
    const url = `https://passport.bilibili.com/x/passport-login/web/cookie/info?csrf=${csrf}`;
    const resp = await fetchImpl(url, {
      method: "GET",
      headers: buildBiliHeaders(creds, userAgent, "https://passport.bilibili.com/"),
    });
    if (!resp.ok) {
      return { status: "request_error", httpStatus: resp.status, message: `HTTP ${resp.status}` };
    }
    const body = await resp.json();
    if (body?.code === 0) {
      const refresh = Boolean(body?.data?.refresh);
      return {
        status: refresh ? "needs_refresh" : "ok",
        refresh,
        timestamp: body?.data?.timestamp ?? Date.now(),
        code: 0,
      };
    }
    if (body?.code === -101 || body?.code === -111) {
      return {
        status: "invalid",
        refresh: false,
        code: body.code,
        message: body?.message || "Cookie invalid",
      };
    }
    return {
      status: "request_error",
      refresh: false,
      code: body?.code,
      message: body?.message || "Unexpected response",
    };
  } catch (err) {
    return { status: "request_error", refresh: false, message: formatErrorDetails(err).error };
  }
}

export class CredentialManager {
  constructor({
    credentialsFile,
    allowAnonymousFallback = false,
    userAgent = DEFAULT_USER_AGENT,
    fetchImpl = fetch,
    publicKeyPem = BILIBILI_REFRESH_PUBLIC_KEY,
    logger = null,
  }) {
    this.credentialsFile = credentialsFile;
    this.allowAnonymousFallback = allowAnonymousFallback;
    this.userAgent = userAgent;
    this.fetchImpl = fetchImpl;
    this.publicKeyPem = publicKeyPem;
    this.logger = logger;
    this.creds = null;
    this.authStatus = "uninitialized";
    this.lastNavResult = null;
    this.lastCheckedAt = null;
    this.lastRefreshAt = null;
    this.needsRefresh = false;
    this.fileSignature = null;
    this._mutex = Promise.resolve();
    this._refreshLock = null;
  }

  _withMutex(fn) {
    const p = this._mutex.then(() => fn());
    this._mutex = p.catch(() => {});
    return p;
  }

  getEffectiveCreds() {
    if (this.creds && this.authStatus === "ok") {
      return this.creds;
    }
    return null;
  }

  getSecretsForRedaction() {
    if (!this.creds) return [];
    return [
      this.creds.SESSDATA,
      this.creds.bili_jct,
      this.creds.ac_time_value,
      this.creds.DedeUserID,
      this.creds.pending_confirm?.old_refresh_token,
    ].filter(Boolean);
  }

  getSafeSummary() {
    const uid = this.creds?.DedeUserID ? String(this.creds.DedeUserID) : "";
    return {
      auth_mode: this.creds && this.authStatus === "ok" ? "cookie" : "anonymous",
      auth_status: this.authStatus,
      has_credentials: Boolean(this.creds),
      has_ac_time_value: Boolean(this.creds?.ac_time_value),
      has_pending_confirm: Boolean(this.creds?.pending_confirm?.old_refresh_token),
      needs_refresh: this.needsRefresh,
      last_checked_at: this.lastCheckedAt,
      last_refresh_at: this.lastRefreshAt,
      account_hint: uid ? maskSecretValue(uid) : null,
    };
  }

  async validateCandidateCredentials(candidateCreds) {
    const shape = validateCredentialsShape(candidateCreds);
    if (!shape.valid) {
      return {
        ok: false,
        reason: `invalid_shape: missing ${shape.missing.join(", ")}`,
      };
    }
    const nav = await checkNavAuth(candidateCreds, {
      fetchImpl: this.fetchImpl,
      userAgent: this.userAgent,
    });
    return {
      ok: Boolean(nav.ok),
      nav,
      reason: nav.reason,
    };
  }

  async commitCredentials(validatedCreds, { navResult = null } = {}) {
    return this._withMutex(async () => {
      const nextDoc = {
        ...validatedCreds,
        updated_at: new Date().toISOString(),
      };
      delete nextDoc.pending_confirm;
      saveCredentialsAtomic(this.credentialsFile, nextDoc);
      this.creds = nextDoc;
      this.authStatus = "ok";
      this.needsRefresh = false;
      this.lastCheckedAt = new Date().toISOString();
      if (navResult) this.lastNavResult = navResult;
      this.fileSignature = computeCredentialsFileSignature(this.credentialsFile);
      this.logger?.info("Committed updated Bilibili credentials.", this.getSafeSummary());
      return this.getSafeSummary();
    });
  }

  hasDiskCredentialsChanged() {
    const curSig = computeCredentialsFileSignature(this.credentialsFile);
    return Boolean(curSig && curSig !== this.fileSignature);
  }

  async init() {
    const loaded = loadCredentials(this.credentialsFile);
    if (!loaded) {
      if (this.allowAnonymousFallback) {
        this.creds = null;
        this.authStatus = "anonymous_fallback";
        this.logger?.warn("Credentials file not found; continuing in ALLOW_ANONYMOUS_FALLBACK=true mode (UIDs will be masked!)");
        return this.getSafeSummary();
      }
      this.authStatus = "missing";
      throw new Error(
        `Credentials file not found at ${this.credentialsFile}. Run 'npm run import-creds' or set ALLOW_ANONYMOUS_FALLBACK=true for temporary testing.`
      );
    }

    const shape = validateCredentialsShape(loaded);
    if (!shape.valid) {
      this.authStatus = "invalid_shape";
      throw new Error(`Invalid credentials file (${this.credentialsFile}): missing/invalid fields: ${shape.missing.join(", ")}`);
    }

    this.creds = loaded;
    this.fileSignature = computeCredentialsFileSignature(this.credentialsFile);

    // Resume unfinished 2-phase commit before running nav check
    if (this.creds.pending_confirm?.old_refresh_token) {
      this.logger?.warn("Detected pending_confirm from previous interrupted cookie refresh; completing confirm/refresh.");
      await this._completePendingConfirm();
    }

    const nav = await checkNavAuth(this.creds, {
      fetchImpl: this.fetchImpl,
      userAgent: this.userAgent,
    });
    this.lastNavResult = nav;
    if (!nav.ok) {
      this.authStatus = "invalid";
      if (!this.allowAnonymousFallback) {
        throw new Error(`Bilibili startup auth check failed: ${nav.reason}`);
      }
      this.logger?.error(`Bilibili startup auth check failed (${nav.reason}); falling back due to ALLOW_ANONYMOUS_FALLBACK=true.`);
    } else {
      this.authStatus = "ok";
      this.logger?.info("Bilibili startup auth verified.", this.getSafeSummary());
    }
    return this.getSafeSummary();
  }

  async checkNav() {
    const res = await checkNavAuth(this.creds, {
      fetchImpl: this.fetchImpl,
      userAgent: this.userAgent,
    });
    this.lastNavResult = res;
    if (this.creds) {
      this.authStatus = res.ok ? "ok" : "invalid";
    }
    return res;
  }

  async _completePendingConfirm() {
    const pending = this.creds?.pending_confirm;
    if (!pending?.old_refresh_token) return true;
    try {
      const form = new URLSearchParams({
        csrf: String(this.creds.bili_jct),
        refresh_token: String(pending.old_refresh_token),
      });
      const resp = await this.fetchImpl(
        "https://passport.bilibili.com/x/passport-login/web/confirm/refresh",
        {
          method: "POST",
          headers: {
            ...buildBiliHeaders(this.creds, this.userAgent, "https://passport.bilibili.com/"),
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: form.toString(),
        }
      );
      if (!resp.ok) {
        this.logger?.warn(`confirm/refresh returned HTTP ${resp.status}; retaining pending_confirm.`);
        return false;
      }
      const body = await resp.json();
      if (body?.code === 0) {
        const cleaned = { ...this.creds };
        delete cleaned.pending_confirm;
        cleaned.updated_at = new Date().toISOString();
        this.creds = cleaned;
        saveCredentialsAtomic(this.credentialsFile, cleaned);
        this.logger?.info("Completed Bilibili cookie confirm/refresh and cleared pending_confirm.");
        return true;
      }
      this.logger?.warn(`confirm/refresh returned code=${body?.code} (${body?.message || ""}); keeping pending_confirm.`);
      return false;
    } catch (err) {
      const details = formatErrorDetails(err, this.getSecretsForRedaction());
      this.logger?.warn(`confirm/refresh network failure: ${details.error}`);
      return false;
    }
  }

  async runDailyCheckAndRefresh() {
    return this._withMutex(async () => {
      if (!this.creds) {
        return { status: "anonymous" };
      }
      if (this._refreshLock) {
        return this._refreshLock;
      }
      this._refreshLock = this._runDailyCheckAndRefreshInner().finally(() => {
        this._refreshLock = null;
      });
      return this._refreshLock;
    });
  }

  async _runDailyCheckAndRefreshInner() {
    if (this.creds.pending_confirm?.old_refresh_token) {
      await this._completePendingConfirm();
    }

    const info = await checkCookieInfo(this.creds, {
      fetchImpl: this.fetchImpl,
      userAgent: this.userAgent,
    });
    this.lastCheckedAt = new Date().toISOString();
    if (info.status === "ok") {
      this.authStatus = "ok";
      this.needsRefresh = false;
      return { status: "ok", refreshed: false };
    }
    if (info.status === "invalid") {
      this.authStatus = "invalid";
      this.needsRefresh = true;
      this.logger?.error("COOKIE_INVALID_ALERT: Bilibili cookies expired or invalidated. Re-import fresh credentials.", {
        code: info.code,
        message: info.message,
      });
      return { status: "invalid", refreshed: false, code: info.code };
    }
    if (info.status === "request_error") {
      return { status: "request_error", refreshed: false, message: info.message };
    }

    // status === "needs_refresh"
    this.needsRefresh = true;
    if (!this.creds.ac_time_value) {
      this.logger?.error(
        "COOKIE_REFRESH_REQUIRED_NO_AC_TIME_VALUE: Bilibili signaled cookie refresh=true, but ac_time_value is not configured."
      );
      return { status: "needs_manual_refresh", refreshed: false };
    }

    const correspondPath = computeCorrespondPath(info.timestamp || Date.now(), this.publicKeyPem);
    const corrResp = await this.fetchImpl(`https://www.bilibili.com/correspond/1/${correspondPath}`, {
      method: "GET",
      headers: buildBiliHeaders(this.creds, this.userAgent),
    });
    if (!corrResp.ok) {
      throw new Error(`Correspond page failed with HTTP ${corrResp.status}`);
    }
    const corrHtml = await corrResp.text();
    const refreshCsrf = extractRefreshCsrfFromHtml(corrHtml);
    if (!refreshCsrf) {
      throw new Error("Could not extract refresh_csrf (<div id='1-name'>) from correspond HTML");
    }

    const oldRefreshToken = String(this.creds.ac_time_value);
    const refreshForm = new URLSearchParams({
      csrf: String(this.creds.bili_jct),
      refresh_csrf: refreshCsrf,
      source: "main_web",
      refresh_token: oldRefreshToken,
    });
    const refreshResp = await this.fetchImpl(
      "https://passport.bilibili.com/x/passport-login/web/cookie/refresh",
      {
        method: "POST",
        headers: {
          ...buildBiliHeaders(this.creds, this.userAgent, "https://passport.bilibili.com/"),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: refreshForm.toString(),
      }
    );
    if (!refreshResp.ok) {
      throw new Error(`cookie/refresh returned HTTP ${refreshResp.status}`);
    }
    const refreshJson = await refreshResp.json();
    if (refreshJson?.code !== 0) {
      throw new Error(`cookie/refresh failed: code=${refreshJson?.code} ${refreshJson?.message || ""}`);
    }

    const cookieUpdates = extractSetCookieUpdates(refreshResp.headers);
    const newAcTimeValue = refreshJson?.data?.refresh_token;
    if (!newAcTimeValue) {
      throw new Error("cookie/refresh succeeded without new data.refresh_token");
    }

    const nextCreds = {
      ...this.creds,
      ...cookieUpdates,
      ac_time_value: String(newAcTimeValue),
      pending_confirm: {
        old_refresh_token: oldRefreshToken,
        rotated_at: new Date().toISOString(),
      },
      updated_at: new Date().toISOString(),
    };

    // Crash-safe 2-phase commit: persist rotated secrets + pending_confirm BEFORE confirm/refresh!
    saveCredentialsAtomic(this.credentialsFile, nextCreds);
    this.creds = nextCreds;
    this.fileSignature = computeCredentialsFileSignature(this.credentialsFile);
    this.logger?.info("Saved rotated Bilibili cookies with pending_confirm; confirming with passport API.");

    const verifyNav = await checkNavAuth(this.creds, {
      fetchImpl: this.fetchImpl,
      userAgent: this.userAgent,
    });
    this.lastNavResult = verifyNav;
    if (!verifyNav.ok) {
      this.logger?.warn(`Post-refresh /nav check returned warning (${verifyNav.reason}); proceeding carefully with confirm.`);
    }

    const confirmed = await this._completePendingConfirm();
    this.fileSignature = computeCredentialsFileSignature(this.credentialsFile);
    this.authStatus = "ok";
    this.needsRefresh = false;
    this.lastRefreshAt = new Date().toISOString();
    return { status: "ok", refreshed: true, confirmed };
  }
}
