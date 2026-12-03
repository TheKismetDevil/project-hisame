import crypto from "node:crypto";
import http from "node:http";
import { ALLOWED_LOOPBACK_HOSTS } from "./config.mjs";

const MAX_BODY_BYTES = 16 * 1024;

function sendJson(res, statusCode, payload) {
  const body = `${JSON.stringify(payload, null, 2)}\n`;
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function verifyBearerToken(req, adminToken) {
  if (!adminToken || typeof adminToken !== "string" || adminToken.trim() === "") {
    return {
      ok: false,
      status: 403,
      error: "Admin write endpoint disabled because HTTP_ADMIN_TOKEN is not configured.",
    };
  }
  const authHeader = String(req.headers?.authorization || "").trim();
  const match = /^Bearer\s+(.+)$/i.exec(authHeader);
  if (!match) {
    return {
      ok: false,
      status: 401,
      error: "Missing Authorization: Bearer <token> header.",
    };
  }
  const provided = Buffer.from(match[1].trim(), "utf8");
  const expected = Buffer.from(adminToken.trim(), "utf8");
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
    return {
      ok: false,
      status: 401,
      error: "Invalid admin bearer token.",
    };
  }
  return { ok: true };
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error(`Request body exceeds ${maxBytes} bytes`);
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        const parseErr = new Error(`Invalid JSON body: ${err.message}`);
        parseErr.statusCode = 400;
        reject(parseErr);
      }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export class AdminHttpServer {
  constructor({ host = "127.0.0.1", port = 19074, adminToken = "", daemon, logger = null }) {
    if (!ALLOWED_LOOPBACK_HOSTS.has(String(host).toLowerCase())) {
      throw new Error(
        `Refusing non-loopback HTTP bind '${host}': admin HTTP server only permits 127.0.0.1, ::1, or localhost.`
      );
    }
    this.host = host;
    this.port = port;
    this.adminToken = String(adminToken || "").trim();
    this.daemon = daemon;
    this.logger = logger;
    this.server = null;
    this.actualPort = null;
  }

  async _handleRequest(req, res) {
    const method = String(req.method || "GET").toUpperCase();
    const urlPath = new URL(req.url || "/", "http://127.0.0.1").pathname;

    if (method === "GET" && urlPath === "/health") {
      const health = this.daemon.getHealthSnapshot();
      sendJson(res, 200, health);
      return;
    }

    if (urlPath.startsWith("/admin/")) {
      const auth = verifyBearerToken(req, this.adminToken);
      if (!auth.ok) {
        sendJson(res, auth.status, { ok: false, error: auth.error });
        return;
      }

      if (method !== "POST") {
        sendJson(res, 405, { ok: false, error: "Method not allowed" });
        return;
      }

      let body = {};
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        return;
      }

      try {
        if (urlPath === "/admin/credentials") {
          const result = await this.daemon.updateCredentialsViaAdmin(body);
          sendJson(res, result.ok ? 200 : 400, result);
          return;
        }
        if (urlPath === "/admin/reload-credentials") {
          const result = await this.daemon.reloadCredentialsFromDisk("admin_api", {
            force: Boolean(body?.force),
          });
          sendJson(res, result.ok === false ? 400 : 200, result);
          return;
        }
        if (urlPath === "/admin/reconnect") {
          const result = await this.daemon.hotSwapConnection({ reason: "admin_reconnect" });
          sendJson(res, result.ok ? 200 : 502, result);
          return;
        }
        if (urlPath === "/admin/check-cookie") {
          const result = await this.daemon.checkAndRefreshCookiesNow();
          sendJson(res, 200, result);
          return;
        }
        sendJson(res, 404, { ok: false, error: "Unknown admin endpoint" });
        return;
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message });
        return;
      }
    }

    sendJson(res, 404, { ok: false, error: "Not found" });
  }

  start() {
    if (this.server) return Promise.resolve({ host: this.host, port: this.actualPort });
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        void this._handleRequest(req, res).catch((err) => {
          try {
            sendJson(res, 500, { ok: false, error: err.message });
          } catch {
            // ignore socket write error
          }
        });
      });
      srv.once("error", reject);
      srv.listen(this.port, this.host, () => {
        srv.removeListener("error", reject);
        const addr = srv.address();
        this.server = srv;
        this.actualPort = typeof addr === "object" && addr ? addr.port : this.port;
        this.logger?.info("Started local loopback health/admin HTTP server.", {
          host: this.host,
          port: this.actualPort,
          admin_writes_enabled: Boolean(this.adminToken),
        });
        resolve({ host: this.host, port: this.actualPort });
      });
    });
  }

  stop() {
    if (!this.server) return Promise.resolve();
    const srv = this.server;
    this.server = null;
    this.actualPort = null;
    return new Promise((resolve) => {
      try {
        if (typeof srv.closeAllConnections === "function") {
          srv.closeAllConnections();
        }
        srv.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}
