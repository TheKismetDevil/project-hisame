import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { loadCollectorConfig } from "../src/config.mjs";
import { CredentialManager, saveCredentialsAtomic } from "../src/credentials.mjs";
import { PROTOBUF_PARSERS } from "../src/events.mjs";
import {
  DataDirLock,
  HandoffMultisetDedup,
  LiveCollectorDaemon,
  LockContentionError,
  inspectBilibiliFrameWelcome,
  isMainEntryModule,
} from "../src/main.mjs";
import {
  SessionRecorder,
  computeAdjacentChatBounds,
  replaySessionRawFile,
} from "../src/session.mjs";

const COLLECTOR_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAIN_MJS_PATH = path.join(COLLECTOR_DIR, "src", "main.mjs");

class MockWebSocket extends EventTarget {
  constructor(address, registry, options = {}) {
    super();
    this.address = address;
    this.readyState = 0;
    this.binaryType = "arraybuffer";
    this.sentPackets = [];
    this.closedCalled = false;
    this.onSend = options.onSend || null;
    registry.push(this);
  }

  send(data) {
    const buf = Buffer.from(data);
    this.sentPackets.push(buf);
    if (this.onSend) {
      this.onSend(this, buf);
    }
  }

  close() {
    if (this.readyState === 3) return;
    this.closedCalled = true;
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }

  simulateOpen() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }

  simulateBinaryFrame(operation, protocol, payloadBuf) {
    const header = Buffer.alloc(16);
    header.writeInt32BE(16 + payloadBuf.length, 0);
    header.writeInt16BE(16, 4);
    header.writeInt16BE(protocol, 6);
    header.writeInt32BE(operation, 8);
    header.writeInt32BE(1, 12);
    const frame = Buffer.concat([header, payloadBuf]);
    const msgEv = new Event("message");
    msgEv.data = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
    this.dispatchEvent(msgEv);
  }

  simulateWelcome(code = 0) {
    this.simulateBinaryFrame(8, 0, Buffer.from(JSON.stringify({ code })));
  }

  simulateHeartbeatReply(online = 42) {
    const body = Buffer.alloc(4);
    body.writeUInt32BE(online, 0);
    this.simulateBinaryFrame(3, 1, body);
  }

  simulateJsonCmd(obj) {
    const payload = Buffer.from(JSON.stringify(obj), "utf8");
    this.simulateBinaryFrame(5, 0, payload);
  }
}

function decodeWsPacketAuth(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  const op = buf.readInt32BE(8);
  if (op !== 7) return null;
  const hLen = buf.readInt16BE(4);
  const body = buf.subarray(hLen).toString("utf8");
  return JSON.parse(body);
}

function makeTempEnvConfig(tmpDir, overrides = {}, { writeCreds = true } = {}) {
  const credFile = path.join(tmpDir, "credentials", "credentials.json");
  if (writeCreds) {
    saveCredentialsAtomic(credFile, {
      SESSDATA: "sess_secret_token_alpha",
      bili_jct: "jct_secret_token_beta",
      DedeUserID: "88887777",
      buvid3: "buvid3_secret_gamma",
      ac_time_value: "ac_refresh_secret_delta",
    });
  }
  return loadCollectorConfig({
    baseDir: tmpDir,
    env: {
      ROOM_ID: "1907445415",
      STREAMER_UID: "3707022289668908",
      RECORDER_ID: "test-node",
      DATA_DIR: path.join(tmpDir, "data"),
      CREDENTIALS_FILE: credFile,
      GITHUB_PR_ENABLED: "false",
      HTTP_API_ENABLED: "false",
      POLL_INTERVAL_SEC: "60",
      ...overrides,
    },
  });
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
}

function makeDanmuPayload({ tsMs, text, uid = 1001, uname = "UserA", ct = "" }) {
  return {
    cmd: "DANMU_MSG",
    info: [
      [0, 1, 25, 16777215, tsMs, 0, 0, "", 0, 0, 0, "", 0, "{}", "", { user: {}, extra: "{}" }, [1]],
      text,
      [uid, uname, 0, 0, 0, 10000, 1, ""],
      [10, "水母", "主播", 1907445415],
      [20, 0, 0, 0, 0],
      [],
      0,
      0,
      null,
      { ts: Math.floor(tsMs / 1000), ct: ct || `ct_${tsMs}_${uid}` },
    ],
  };
}

function makeSuperChatPayload({ tsMs, id, price = 30, uid = 3003, uname = "RichFan", msg = "SC test" }) {
  return {
    cmd: "SUPER_CHAT_MESSAGE",
    data: {
      id,
      uid,
      price,
      rate: 1000,
      time: 60,
      token: `sc_tok_${id}`,
      message: msg,
      start_time: Math.floor(tsMs / 1000),
      ts: Math.floor(tsMs / 1000),
      gift: { gift_id: 12000, gift_name: "醒目留言", num: 1 },
      user_info: { uname, face: "http://i0.hdslb.com/a.jpg", guard_level: 3 },
      uinfo: { base: { name: uname, face: "http://i0.hdslb.com/a.jpg" } },
    },
  };
}

function makeThreeSubItemGiftV2Payload({ recvMs, uid = 4004, uname = "BlindBoxFan", coinPerItem = 10000 }) {
  const sec = Math.floor(recvMs / 1000);
  const pbMsg = PROTOBUF_PARSERS.SendGiftV2.fromJSON({
    uid,
    uname,
    blind_gift: {
      blind_gift_config_id: 77,
      from: 0,
      gift_action: "爆出",
      original_gift_id: 31001,
      original_gift_name: "心动盲盒",
      original_gift_price: 10000,
    },
    gift_item: [
      {
        gift_id: 32001,
        gift_name: "棉花糖",
        num: 1,
        total_coin: coinPerItem,
        coin_type: "gold",
        timestamp: sec,
        action: "投喂",
      },
      {
        gift_id: 32002,
        gift_name: "棒棒糖",
        num: 1,
        total_coin: coinPerItem,
        coin_type: "gold",
        timestamp: sec,
        action: "投喂",
      },
      {
        gift_id: 32003,
        gift_name: "冰阔落",
        num: 1,
        total_coin: coinPerItem,
        coin_type: "gold",
        timestamp: sec,
        action: "投喂",
      },
    ],
  });
  const encoded = Buffer.from(PROTOBUF_PARSERS.SendGiftV2.encode(pbMsg).finish()).toString("base64");
  return { cmd: "SEND_GIFT_V2", data: { pb: encoded } };
}

function createBilibiliMockFetch({
  liveStatus = 1,
  liveTimeSec = 1764770400,
  navValid = true,
  needRefresh = false,
  danmuFailCount = 0,
  cookieRefreshSucceeds = true,
} = {}) {
  const calls = [];
  let danmuCalls = 0;
  return {
    calls,
    fetchImpl: async (url, init = {}) => {
      const sUrl = String(url);
      calls.push({ url: sUrl, method: init.method || "GET", headers: init.headers || {} });

      if (sUrl.includes("/x/web-interface/nav")) {
        if (!navValid) {
          return new Response(JSON.stringify({ code: -101, message: "not login", data: { isLogin: false } }), {
            status: 200,
          });
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              isLogin: true,
              mid: 88887777,
              uname: "TestHelper",
              wbi_img: {
                img_url: "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
                sub_url: "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
              },
            },
          }),
          { status: 200 }
        );
      }

      if (sUrl.includes("/x/passport-login/web/cookie/info")) {
        return new Response(
          JSON.stringify({ code: 0, data: { refresh: needRefresh, timestamp: Date.now() } }),
          { status: 200 }
        );
      }

      if (sUrl.includes("/x/passport-login/web/cookie/refresh")) {
        if (!cookieRefreshSucceeds) {
          return new Response(JSON.stringify({ code: -101, message: "refresh failed" }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ code: 0, data: { refresh_token: "new_refresh_tok" } }),
          {
            status: 200,
            headers: {
              "set-cookie":
                "SESSDATA=refreshed_sess_xyz; bili_jct=refreshed_jct_xyz; DedeUserID=88887777",
            },
          }
        );
      }

      if (sUrl.includes("/x/passport-login/web/confirm/refresh")) {
        return new Response(JSON.stringify({ code: 0 }), { status: 200 });
      }

      if (sUrl.includes("/room/v1/Room/get_info")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              room_id: 1907445415,
              short_id: 0,
              uid: 3707022289668908,
              live_status: liveStatus,
              live_time: liveStatus === 1 ? "2026-12-03 22:00:00" : "0000-00-00 00:00:00",
              title: "Hardening Mock Live",
              area_name: "虚拟日常",
              online: 120,
            },
          }),
          { status: 200 }
        );
      }

      if (sUrl.includes("/xlive/web-room/v1/index/getDanmuInfo")) {
        danmuCalls += 1;
        if (danmuCalls <= danmuFailCount) {
          return new Response("upstream error", { status: 502 });
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              token: `dm_token_${danmuCalls}`,
              host_list: [{ host: "danmu-mock.example", wss_port: 443 }],
            },
          }),
          { status: 200 }
        );
      }

      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Real child-process daemon stays alive past reconnect backoff & exits 0
// ---------------------------------------------------------------------------

test("one retry per failed socket preserves the SDK cause and the start of the outage", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-sdk-timeout-"));
  const sockets = [];
  const retries = [];
  const daemon = new LiveCollectorDaemon({
    config: makeTempEnvConfig(tmpDir),
    fetchImpl: createBilibiliMockFetch().fetchImpl,
    createWebSocket: (addr) => new MockWebSocket(addr, sockets),
    logger: {
      info() {}, error() {},
      warn(msg, details) { if (details?.delay_ms !== undefined) retries.push(details); },
    },
  });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  await daemon.credManager.init();
  await daemon.connectOnce();
  sockets[0].simulateOpen();
  sockets[0].simulateWelcome();
  sockets[0].simulateHeartbeatReply();
  await new Promise(setImmediate);
  assert.equal(daemon.wsConnected, true);

  // Exercise the installed SDK watchdog, including its synchronous close-before-timeout.
  t.mock.timers.tick(45_000);
  await new Promise(setImmediate);
  assert.equal(retries.length, 1);
  assert.equal(retries[0].attempt, 1);
  assert.equal(retries[0].reason, "ws_heartbeat_timeout");
  assert.equal(retries[0].last_heartbeat_age_ms, 45_000);
  assert.equal(daemon.recorder.activeGapReason, "ws_heartbeat_timeout");
  const gapStart = daemon.wsDisconnectedSinceMs;

  await daemon.connectOnce();
  t.mock.timers.tick(100);
  sockets[1].dispatchEvent(new CloseEvent("close", { code: 1006, reason: "edge recycle", wasClean: false }));
  await new Promise(setImmediate);
  assert.equal(retries.length, 2);
  assert.equal(retries[1].reason, "ws_closed");
  assert.equal(retries[1].close_code, 1006);
  assert.equal(retries[1].close_reason, "edge recycle");
  assert.equal(retries[1].transport_error, null);
  assert.equal(retries[1].transport_opened, false);
  assert.equal(retries[1].last_heartbeat_age_ms, null);
  assert.equal(daemon.wsDisconnectedSinceMs, gapStart);

  await daemon.connectOnce();
  const errDetail = {
    message: "connect ETIMEDOUT",
    error: Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }),
  };
  const errEvent =
    typeof ErrorEvent === "function"
      ? new ErrorEvent("error", errDetail)
      : Object.assign(new Event("error"), errDetail);
  sockets[2].dispatchEvent(errEvent);
  await new Promise(setImmediate);
  assert.equal(retries.length, 3);
  assert.equal(retries[2].attempt, 3);
  assert.equal(retries[2].reason, "ws_error");
  assert.equal(retries[2].transport_error, "connect ETIMEDOUT");
  assert.equal(retries[2].close_reason, null);
});

test("child process daemon survives initial getDanmuInfo failure, retries attempt #2, and shuts down cleanly", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-s25-child-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const credFile = path.join(tmpDir, "credentials", "credentials.json");
  saveCredentialsAtomic(credFile, {
    SESSDATA: "child_sess",
    bili_jct: "child_jct",
    DedeUserID: "88887777",
    buvid3: "child_buvid",
  });

  const attemptLog = path.join(tmpDir, "danmu_attempts.log");
  const preloadPath = path.join(tmpDir, "preload-mock.mjs");
  fs.writeFileSync(
    preloadPath,
    `import fs from "node:fs";
const attemptLog = ${JSON.stringify(attemptLog)};
let danmuCount = 0;
globalThis.fetch = async (url) => {
  const s = String(url);
  if (s.includes("/x/web-interface/nav")) {
    return new Response(JSON.stringify({
      code: 0,
      data: {
        isLogin: true, mid: 88887777, uname: "ChildTest",
        wbi_img: {
          img_url: "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
          sub_url: "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
        },
      },
    }), { status: 200 });
  }
  if (s.includes("/x/passport-login/web/cookie/info")) {
    return new Response(JSON.stringify({ code: 0, data: { refresh: false } }), { status: 200 });
  }
  if (s.includes("/room/v1/Room/get_info")) {
    return new Response(JSON.stringify({
      code: 0,
      data: {
        room_id: 1907445415, uid: 3707022289668908, live_status: 1,
        live_time: "2026-12-03 22:00:00", title: "ChildDaemonTest", area_name: "聊天",
      },
    }), { status: 200 });
  }
  if (s.includes("/xlive/web-room/v1/index/getDanmuInfo")) {
    danmuCount += 1;
    fs.appendFileSync(attemptLog, String(danmuCount) + ":" + Date.now() + "\\n");
    return new Response("bad gateway", { status: 502 });
  }
  return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
};
process.on("message", (msg) => {
  if (msg === "SIGINT") {
    process.emit("SIGINT", "SIGINT");
  }
});
`,
    "utf8"
  );

  const child = spawn(
    process.execPath,
    ["--import", pathToFileURL(preloadPath).href, MAIN_MJS_PATH],
    {
      cwd: COLLECTOR_DIR,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: {
        ...process.env,
        ROOM_ID: "1907445415",
        STREAMER_UID: "3707022289668908",
        RECORDER_ID: "child-test",
        DATA_DIR: path.join(tmpDir, "data"),
        CREDENTIALS_FILE: credFile,
        GITHUB_PR_ENABLED: "false",
        HTTP_API_ENABLED: "false",
        POLL_INTERVAL_SEC: "60",
      },
    }
  );

  let exited = false;
  let exitCode = null;
  let stderrBuf = "";
  child.stderr.on("data", (d) => {
    stderrBuf += d.toString();
  });
  const exitPromise = new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      exited = true;
      exitCode = code;
      resolve({ code, signal });
    });
  });

  // Poll up to 8s for attempt #2 (backoff is ~2000-3000ms)
  const deadline = Date.now() + 8000;
  let attempts = 0;
  while (Date.now() < deadline) {
    assert.equal(exited, false, `Child exited prematurely with code=${exitCode}; stderr=${stderrBuf}`);
    if (fs.existsSync(attemptLog)) {
      attempts = fs
        .readFileSync(attemptLog, "utf8")
        .trim()
        .split(/\r?\n/)
        .filter(Boolean).length;
      if (attempts >= 2) break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  assert.ok(attempts >= 2, `Expected >=2 getDanmuInfo attempts while alive, got ${attempts}`);

  if (process.platform === "win32") {
    child.send("SIGINT");
  } else {
    child.kill("SIGINT");
  }
  const done = await Promise.race([
    exitPromise,
    new Promise((_, rej) => setTimeout(() => rej(new Error("Child failed to exit on SIGINT")), 5000)),
  ]);
  assert.equal(done.code, 0, `Expected clean exit 0, got code=${done.code}, stderr=${stderrBuf}`);
});

test("isMainEntryModule recognizes direct execution and PM2 pm_exec_path wrapper while rejecting library imports", () => {
  const mainUrl = pathToFileURL(MAIN_MJS_PATH).href;
  assert.equal(
    isMainEntryModule({ moduleUrl: mainUrl, argv1: MAIN_MJS_PATH, pmExecPath: undefined }),
    true
  );
  assert.equal(
    isMainEntryModule({
      moduleUrl: mainUrl,
      argv1: "/usr/lib/node_modules/pm2/lib/ProcessContainerFork.js",
      pmExecPath: MAIN_MJS_PATH,
    }),
    true
  );
  assert.equal(
    isMainEntryModule({
      moduleUrl: mainUrl,
      argv1: "/usr/lib/node_modules/pm2/lib/ProcessContainerFork.js",
      pmExecPath: path.join(COLLECTOR_DIR, "src", "replay.mjs"),
    }),
    false
  );
  assert.equal(
    isMainEntryModule({
      moduleUrl: mainUrl,
      argv1: path.join(COLLECTOR_DIR, "test", "stage25-hardening.test.mjs"),
      pmExecPath: undefined,
    }),
    false
  );
  assert.equal(
    isMainEntryModule({ moduleUrl: mainUrl, argv1: "", pmExecPath: "" }),
    false
  );
});

test("child process launched via PM2-style ProcessContainerFork wrapper starts daemon, prints logs, and serves /health", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-s25-pm2-"));
  let exited = false;
  let child = null;
  let exitPromise = null;
  t.after(async () => {
    if (child && !exited) {
      try {
        child.kill("SIGKILL");
        await exitPromise;
      } catch {
        // ignore cleanup kill failure
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const credFile = path.join(tmpDir, "credentials", "credentials.json");
  saveCredentialsAtomic(credFile, {
    SESSDATA: "pm2_sess",
    bili_jct: "pm2_jct",
    DedeUserID: "88887777",
    buvid3: "pm2_buvid",
  });

  const preloadPath = path.join(tmpDir, "preload-mock.mjs");
  fs.writeFileSync(
    preloadPath,
    `globalThis.fetch = async (url) => {
  const s = String(url);
  if (s.includes("/x/web-interface/nav")) {
    return new Response(JSON.stringify({
      code: 0,
      data: {
        isLogin: true, mid: 88887777, uname: "Pm2Test",
        wbi_img: {
          img_url: "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
          sub_url: "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
        },
      },
    }), { status: 200 });
  }
  if (s.includes("/x/passport-login/web/cookie/info")) {
    return new Response(JSON.stringify({ code: 0, data: { refresh: false } }), { status: 200 });
  }
  if (s.includes("/room/v1/Room/get_info")) {
    return new Response(JSON.stringify({
      code: 0,
      data: {
        room_id: 1907445415, uid: 3707022289668908, live_status: 0,
        live_time: "0000-00-00 00:00:00", title: "Pm2WrapperTest", area_name: "聊天",
      },
    }), { status: 200 });
  }
  return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
};
process.on("message", (msg) => {
  if (msg === "SIGINT") {
    process.emit("SIGINT", "SIGINT");
  }
});
`,
    "utf8"
  );

  const fakePm2Wrapper = path.join(tmpDir, "ProcessContainerFork.mjs");
  fs.writeFileSync(
    fakePm2Wrapper,
    `import { pathToFileURL } from "node:url";
await import(pathToFileURL(process.env.pm_exec_path).href);
`,
    "utf8"
  );

  child = spawn(
    process.execPath,
    ["--import", pathToFileURL(preloadPath).href, fakePm2Wrapper],
    {
      cwd: COLLECTOR_DIR,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: {
        ...process.env,
        pm_exec_path: MAIN_MJS_PATH,
        ROOM_ID: "1907445415",
        STREAMER_UID: "3707022289668908",
        RECORDER_ID: "pm2-test",
        DATA_DIR: path.join(tmpDir, "data"),
        CREDENTIALS_FILE: credFile,
        GITHUB_PR_ENABLED: "false",
        AUTO_CONNECT: "false",
        HTTP_API_ENABLED: "true",
        HTTP_HOST: "127.0.0.1",
        HTTP_PORT: "0",
        POLL_INTERVAL_SEC: "60",
      },
    }
  );

  let exitCode = null;
  let stdoutRem = "";
  let stderrBuf = "";
  const logRecords = [];
  child.stdout.on("data", (d) => {
    stdoutRem += d.toString();
    const lines = stdoutRem.split(/\r?\n/);
    stdoutRem = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        logRecords.push(JSON.parse(trimmed));
      } catch {
        // ignore non-JSON output lines
      }
    }
  });
  child.stderr.on("data", (d) => {
    stderrBuf += d.toString();
  });
  exitPromise = new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      exited = true;
      exitCode = code;
      resolve({ code, signal });
    });
  });

  const deadline = Date.now() + 8000;
  let httpLog = null;
  while (Date.now() < deadline) {
    assert.equal(exited, false, `Child exited prematurely with code=${exitCode}; stderr=${stderrBuf}`);
    httpLog = logRecords.find((r) => r.msg === "Started local loopback health/admin HTTP server.");
    if (httpLog) break;
    await new Promise((r) => setTimeout(r, 50));
  }

  assert.ok(httpLog, `Expected HTTP startup log, got logs=${JSON.stringify(logRecords)}; stderr=${stderrBuf}`);
  assert.ok(
    logRecords.some((r) => r.msg === "Bilibili startup auth verified."),
    "Expected Bilibili startup auth verified log"
  );
  const actualPort = Number(httpLog.extra?.port);
  assert.ok(Number.isInteger(actualPort) && actualPort > 0, `Invalid actualPort=${actualPort}`);

  const healthResp = await fetch(`http://127.0.0.1:${actualPort}/health`);
  assert.equal(healthResp.status, 200);
  const health = await healthResp.json();
  assert.equal(health.status, "ok");
  assert.equal(health.recorder_id, "pm2-test");
  assert.equal(health.room_id, 1907445415);

  if (process.platform === "win32") {
    child.send("SIGINT");
  } else {
    child.kill("SIGINT");
  }
  const done = await Promise.race([
    exitPromise,
    new Promise((_, rej) => setTimeout(() => rej(new Error("Child failed to exit on SIGINT")), 5000)),
  ]);
  assert.equal(done.code, 0, `Expected clean exit 0, got code=${done.code}, stderr=${stderrBuf}`);
});

// ---------------------------------------------------------------------------
// 2. Concurrent child-process stale lock reclaim race & cross-hostname check
// ---------------------------------------------------------------------------

test("two concurrent child processes reclaiming stale .collector.lock allow exactly 1 winner and preserve winner instance_id", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-s25-lock-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const staleLockPath = path.join(dataDir, ".collector.lock");
  fs.writeFileSync(
    staleLockPath,
    JSON.stringify({
      instance_id: "stale-dead-instance",
      pid: 999999,
      hostname: os.hostname(),
      recorder_id: "old",
      started_at_ms: Date.now() - 200_000,
      heartbeat_ms: Date.now() - 200_000,
      lease_ttl_ms: 45_000,
    }),
    "utf8"
  );

  const workerPath = path.join(tmpDir, "lock-racer.mjs");
  const mainUrl = pathToFileURL(MAIN_MJS_PATH).href;
  fs.writeFileSync(
    workerPath,
    `import { DataDirLock } from ${JSON.stringify(mainUrl)};
const [,, dataDir, recId] = process.argv;
const lock = new DataDirLock(dataDir, { recorderId: recId, leaseTtlMs: 30000 });
process.on("message", async (msg) => {
  if (msg === "go") {
    try {
      lock.acquire();
      process.send({ acquired: true, instanceId: lock.instanceId });
      setTimeout(() => {
        lock.release();
        process.exit(0);
      }, 600);
    } catch (err) {
      process.send({ acquired: false, error: err.message });
      process.exit(2);
    }
  }
});
process.send({ ready: true });
`,
    "utf8"
  );

  const spawnRacer = (recId) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [workerPath, dataDir, recId], {
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      let outcome = null;
      p.on("message", (m) => {
        if (m.ready) resolve({ proc: p, getOutcome: () => outcome });
        if ("acquired" in m) outcome = m;
      });
    });

  const [r1, r2] = await Promise.all([spawnRacer("racer-1"), spawnRacer("racer-2")]);
  const waitExit = (p) => new Promise((res) => p.once("exit", (code) => res(code)));
  const e1 = waitExit(r1.proc);
  const e2 = waitExit(r2.proc);

  r1.proc.send("go");
  r2.proc.send("go");

  // Wait ~200ms after race settled while winner still holds the lock, then inspect disk lock!
  await new Promise((r) => setTimeout(r, 250));
  const outcomes = [r1.getOutcome(), r2.getOutcome()];
  const winners = outcomes.filter((o) => o && o.acquired === true);
  const losers = outcomes.filter((o) => o && o.acquired === false);
  assert.equal(winners.length, 1, `Expected 1 lock winner, got ${JSON.stringify(outcomes)}`);
  assert.equal(losers.length, 1, `Expected 1 lock loser, got ${JSON.stringify(outcomes)}`);

  const diskLock = JSON.parse(fs.readFileSync(staleLockPath, "utf8"));
  assert.equal(diskLock.instance_id, winners[0].instanceId);

  const codes = await Promise.all([e1, e2]);
  assert.deepEqual(codes.sort(), [0, 2]);

  // Cross-hostname fresh lease rejection (even when PID is bogus/non-existent locally)
  fs.writeFileSync(
    staleLockPath,
    JSON.stringify({
      instance_id: "remote-container-uuid",
      pid: 999999,
      hostname: "other-k8s-pod-xyz",
      recorder_id: "remote",
      started_at_ms: Date.now(),
      heartbeat_ms: Date.now(),
      lease_ttl_ms: 45_000,
    }),
    "utf8"
  );
  const localLock = new DataDirLock(dataDir, { recorderId: "local" });
  assert.throws(() => localLock.acquire(), LockContentionError);
});

// ---------------------------------------------------------------------------
// 3. 3-sub-item SEND_GIFT_V2 crash recovery across all 5 breakpoints + replay + startup recovery
// ---------------------------------------------------------------------------

test("3-sub-item SEND_GIFT_V2 ledger claim recovers cleanly from crashes at all 5 checkpoints with replay & PR idempotency", async (t) => {
  const baseMs = Date.parse("2026-12-03T22:00:00+08:00");
  const liveTimeSec = Math.floor(baseMs / 1000);
  const giftPayload = makeThreeSubItemGiftV2Payload({ recvMs: baseMs - 60_000, coinPerItem: 10000 });

  for (const crashPoint of ["after_raw", "after_laplace_item", "after_meta_claim", "after_ledger_commit"]) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `hisame-s25-crash-${crashPoint}-`));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const dataDir = path.join(tmpDir, "data");

    // Step A: record offline 3-item blindbox into durable ledger while IDLE
    const preRec = new SessionRecorder({
      dataDir,
      roomId: 1907445415,
      streamerUid: "3707022289668908",
      recorderId: "node-a",
      endGraceSec: 600,
      nowFn: () => baseMs - 60_000,
    });
    t.after(() => preRec.shutdown());
    preRec.handleRawCommand("SEND_GIFT_V2", giftPayload, baseMs - 60_000);
    assert.equal(preRec.getPendingOfflinePaidCount(), 1);
    await preRec.shutdown();

    // Step B: start session with crashHook armed at target point
    let hookHits = 0;
    const crashingRec = new SessionRecorder({
      dataDir,
      roomId: 1907445415,
      streamerUid: "3707022289668908",
      recorderId: "node-a",
      endGraceSec: 600,
      nowFn: () => baseMs + 1000,
      crashHook: (point, extra) => {
        if (point === crashPoint) {
          if (point === "after_laplace_item" && extra?.sub_idx !== 0) return;
          hookHits += 1;
          throw new Error(`SIMULATED_CRASH:${point}`);
        }
      },
    });
    t.after(() => crashingRec.shutdown());
    await assert.rejects(
      () =>
        crashingRec.handleRoomInfo(
          { live_status: 1, live_time_sec: liveTimeSec, title: "CrashRecover", area_name: "唱见" },
          baseMs + 1000
        ),
      /SIMULATED_CRASH/
    );
    assert.equal(hookHits, 1);

    // Step C: recover with clean recorder & seal session
    const cleanRec = new SessionRecorder({
      dataDir,
      roomId: 1907445415,
      streamerUid: "3707022289668908",
      recorderId: "node-a",
      endGraceSec: 0,
      nowFn: () => baseMs + 300_000,
    });
    t.after(() => cleanRec.shutdown());
    await cleanRec.handleRoomInfo(
      { live_status: 1, live_time_sec: liveTimeSec, title: "CrashRecover", area_name: "唱见" },
      baseMs + 2000
    );
    const sealed = await cleanRec.sealSession({ endMs: baseMs + 300_000, reason: "test_done" });
    assert.ok(sealed);

    const rawRows = readJsonl(path.join(sealed.sessionDir, "raw_events.jsonl"));
    const lapRows = readJsonl(path.join(sealed.sessionDir, "laplace_events.jsonl"));
    assert.equal(rawRows.filter((r) => r.cmd === "SEND_GIFT_V2").length, 1, `${crashPoint}: raw lines must be 1`);
    assert.equal(lapRows.length, 3, `${crashPoint}: laplace rows must be 3`);
    assert.deepEqual(
      lapRows.map((r) => r.sub_idx),
      [0, 1, 2],
      `${crashPoint}: sub_idx must be 0,1,2`
    );
    const totalYuan = lapRows.reduce((acc, r) => acc + Number(r.paid_cny || 0), 0);
    assert.equal(totalYuan, 30, `${crashPoint}: total revenue must equal ¥30`);
    assert.ok(lapRows.every((r) => r.offline_margin === "offline_paid"));

    const replayed = replaySessionRawFile(sealed.sessionDir, { writeFiles: false });
    assert.equal(replayed.laplaceEvents.length, 3);
    assert.ok(replayed.laplaceEvents.every((ev) => ev.kind === "gift" && ev.offline_margin === "offline_paid"));
    assert.equal(
      replayed.laplaceEvents.reduce((acc, ev) => acc + Number(ev.paid_cny || 0), 0),
      30
    );
    await cleanRec.shutdown();
  }

  // 5th crash point: crash right after sealed=true before PR submission -> Daemon startup recovers & submits once
  const tmpDir5 = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-s25-crash-pr-"));
  t.after(() => fs.rmSync(tmpDir5, { recursive: true, force: true }));
  const rec5 = new SessionRecorder({
    dataDir: path.join(tmpDir5, "data"),
    roomId: 1907445415,
    streamerUid: "3707022289668908",
    recorderId: "node-a",
    endGraceSec: 0,
    nowFn: () => baseMs,
    crashHook: (point) => {
      if (point === "after_seal_before_pr") throw new Error("SIMULATED_CRASH:after_seal_before_pr");
    },
  });
  t.after(() => rec5.shutdown());
  await rec5.handleRoomInfo({ live_status: 1, live_time_sec: liveTimeSec, title: "PrCrash" }, baseMs);
  await assert.rejects(() => rec5.sealSession({ endMs: baseMs + 240_000 }), /after_seal_before_pr/);

  const rec5Check = new SessionRecorder({
    dataDir: path.join(tmpDir5, "data"),
    roomId: 1907445415,
    streamerUid: "3707022289668908",
    recorderId: "node-a",
  });
  const unsubmitted = rec5Check.findSealedUnsubmittedSessions();
  assert.equal(unsubmitted.length, 1);

  let prCreates = 0;
  const { fetchImpl: biliFetch5 } = createBilibiliMockFetch({ liveStatus: 0 });
  const mockGhFetch = async (url, init = {}) => {
    const s = String(url);
    const method = init.method || "GET";
    if (s.startsWith("https://api.github.com/")) {
      if (s.endsWith("/merge-upstream") && method === "POST") {
        return new Response(JSON.stringify({ message: "Merged" }), { status: 200 });
      }
      if (s.includes("/git/ref/heads/main")) {
        return new Response(JSON.stringify({ object: { sha: "base_commit_sha" } }), { status: 200 });
      }
      if (s.includes("/git/ref/heads/capture")) {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }
      if (s.endsWith("/git/refs") && method === "POST") {
        return new Response(JSON.stringify({ ref: "refs/heads/capture/x", object: { sha: "base_commit_sha" } }), { status: 201 });
      }
      if (s.includes("/git/commits/base_commit_sha")) {
        return new Response(JSON.stringify({ sha: "base_commit_sha", tree: { sha: "base_tree_sha" } }), { status: 200 });
      }
      if (s.includes("/git/trees/base_tree_sha")) {
        return new Response(JSON.stringify({ tree: [] }), { status: 200 });
      }
      if (s.endsWith("/git/blobs") && method === "POST") {
        return new Response(JSON.stringify({ sha: `blob_${Math.random().toString(16).slice(2, 8)}` }), { status: 201 });
      }
      if (s.endsWith("/git/trees") && method === "POST") {
        return new Response(JSON.stringify({ sha: "new_tree_sha" }), { status: 201 });
      }
      if (s.endsWith("/git/commits") && method === "POST") {
        return new Response(JSON.stringify({ sha: "new_commit_sha" }), { status: 201 });
      }
      if (s.includes("/git/refs/heads/capture") && method === "PATCH") {
        return new Response(JSON.stringify({ object: { sha: "new_commit_sha" } }), { status: 200 });
      }
      if (s.includes("/pulls?")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (s.endsWith("/pulls") && method === "POST") {
        prCreates += 1;
        return new Response(JSON.stringify({ number: 12, html_url: "https://github.com/u/r/pull/12" }), { status: 201 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }
    return biliFetch5(url, init);
  };

  const cfg5 = makeTempEnvConfig(tmpDir5, {
    RECORDER_ID: "node-a",
    AUTO_CONNECT: "false",
    GITHUB_PR_ENABLED: "true",
    GITHUB_UPSTREAM_REPO: "u/r",
    GITHUB_FORK_REPO: "u/r-fork",
    GITHUB_BASE_BRANCH: "main",
    GITHUB_TOKEN: "ghp_test_token_12345",
  });
  const daemon5 = new LiveCollectorDaemon({ config: cfg5, fetchImpl: mockGhFetch });
  t.after(() => daemon5.stop());
  await daemon5.start();
  await daemon5.stop();
  assert.equal(prCreates, 1);
  assert.equal(rec5Check.findSealedUnsubmittedSessions().length, 0);

  // Restart again: idempotent (must NOT create a 2nd PR)
  const daemon5b = new LiveCollectorDaemon({ config: cfg5, fetchImpl: mockGhFetch });
  t.after(() => daemon5b.stop());
  await daemon5b.start();
  await daemon5b.stop();
  assert.equal(prCreates, 1);
});

test("startup recoverStaleUnsealedSessions seals offline crashed sessions cleanly and splits on new live_time_sec", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-s25-stale-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const dataDir = path.join(tmpDir, "data");
  const s1StartMs = Date.parse("2026-12-03T20:00:00+08:00");
  const s1Sec = Math.floor(s1StartMs / 1000);

  const recA = new SessionRecorder({
    dataDir,
    roomId: 1907445415,
    streamerUid: "3707022289668908",
    recorderId: "node-a",
    nowFn: () => s1StartMs,
  });
  await recA.handleRoomInfo({ live_status: 1, live_time_sec: s1Sec, title: "S1" }, s1StartMs);
  recA.recordConnectionOpen(s1StartMs + 5000);
  recA.handleRawCommand("DANMU_MSG", makeDanmuPayload({ tsMs: s1StartMs + 30_000, text: "last event" }), s1StartMs + 30_000);
  recA.flush();
  // Leave unsealed without calling seal/shutdown (simulate SIGKILL)

  // Recover while offline long later
  const nowOfflineMs = s1StartMs + 7200_000;
  const recB = new SessionRecorder({
    dataDir,
    roomId: 1907445415,
    streamerUid: "3707022289668908",
    recorderId: "node-a",
    nowFn: () => nowOfflineMs,
  });
  const sealedOffline = await recB.recoverStaleUnsealedSessions({ live_status: 0 }, nowOfflineMs);
  assert.equal(sealedOffline.length, 1);
  assert.equal(sealedOffline[0].meta.sealed, true);
  assert.equal(sealedOffline[0].meta.end_time_quality, "recovered_offline_uncertain");
  // Open interval closed at last_event_ms (~+30s), NOT nowOfflineMs (+2h)
  assert.equal(sealedOffline[0].meta.connection_intervals[0].disconnected_at_ms, s1StartMs + 30_000);
  await recB.shutdown();

  // Case 2: crash while S2 active, restart while S3 (new live_time_sec) is already live!
  const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-s25-stale2-"));
  t.after(() => fs.rmSync(tmpDir2, { recursive: true, force: true }));
  const dataDir2 = path.join(tmpDir2, "data");
  const s2StartMs = Date.parse("2026-12-03T21:00:00+08:00");
  const s2Sec = Math.floor(s2StartMs / 1000);
  const s3StartMs = s2StartMs + 900_000;
  const s3Sec = Math.floor(s3StartMs / 1000);

  const rec2a = new SessionRecorder({
    dataDir: dataDir2,
    roomId: 1907445415,
    streamerUid: "3707022289668908",
    recorderId: "node-a",
    nowFn: () => s2StartMs,
  });
  await rec2a.handleRoomInfo({ live_status: 1, live_time_sec: s2Sec, title: "S2" }, s2StartMs);
  rec2a.handleRawCommand("DANMU_MSG", makeDanmuPayload({ tsMs: s2StartMs + 200_000, text: "s2 msg" }), s2StartMs + 200_000);
  rec2a.flush();

  const rec2b = new SessionRecorder({
    dataDir: dataDir2,
    roomId: 1907445415,
    streamerUid: "3707022289668908",
    recorderId: "node-a",
    nowFn: () => s3StartMs + 10_000,
  });
  const sealedNew = await rec2b.recoverStaleUnsealedSessions(
    { live_status: 1, live_time_sec: s3Sec, title: "S3" },
    s3StartMs + 10_000
  );
  assert.equal(sealedNew.length, 1);
  assert.equal(sealedNew[0].meta.live_time_sec, s2Sec);
  await rec2b.handleRoomInfo({ live_status: 1, live_time_sec: s3Sec, title: "S3" }, s3StartMs + 10_000);
  assert.equal(rec2b.active.meta.live_time_sec, s3Sec);
  await rec2b.shutdown();
});

// ---------------------------------------------------------------------------
// 4. ENDING_GRACE strictly keyed on live_time_sec + exact disjoint chat splits
// ---------------------------------------------------------------------------

test("ENDING_GRACE resumes only on same live_time_sec and splits disjoint boundaries across 379s, 700s, pre=0, <120s, and late start", async (t) => {
  // Pure boundary math assertions matching Python bit-for-bit
  const P0 = Date.parse("2026-12-03T21:00:00+08:00");
  // gap=379s -> exact midpoint 21:03:09.5 (+189,500ms)
  const b379 = computeAdjacentChatBounds(P0, P0 + 379_000, 600_000, 300_000);
  assert.equal(b379.prevPostEndMs, P0 + 189_500);
  assert.equal(b379.nextPreStartMs, P0 + 189_501);

  // gap=700s -> S1 owns up to P+300s (+200s in S1), S2 starts at P+300s+1ms (+325s in S2 only)
  const b700 = computeAdjacentChatBounds(P0, P0 + 700_000, 600_000, 300_000);
  assert.equal(b700.prevPostEndMs, P0 + 300_000);
  assert.equal(b700.nextPreStartMs, P0 + 300_001);

  // preMs=0 edge -> prevPostEndMs = N - 1 = 99,999ms (no overlap with N=100,000ms)
  const bPre0 = computeAdjacentChatBounds(0, 100_000, 0, 300_000);
  assert.equal(bPre0.prevPostEndMs, 99_999);
  assert.equal(bPre0.nextPreStartMs, 100_000);

  // 4A. Same live_time_sec auto-resumes inside ENDING_GRACE; different live_time_sec splits immediately
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-s25-grace-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  let clock = P0 - 1800_000;
  const s1StartMs = clock;
  const s1Sec = Math.floor(s1StartMs / 1000);

  const rec = new SessionRecorder({
    dataDir: path.join(tmpDir, "data"),
    roomId: 1907445415,
    streamerUid: "3707022289668908",
    recorderId: "node-a",
    preStreamChatSec: 600,
    postStreamChatSec: 300,
    endGraceSec: 600,
    minMarginDurationSec: 120,
    nowFn: () => clock,
  });
  t.after(() => rec.shutdown());
  await rec.handleRoomInfo({ live_status: 1, live_time_sec: s1Sec, title: "Part1" }, clock);
  clock += 300_000;
  await rec.handleRoomInfo({ live_status: 0 }, clock);
  assert.equal(rec.state, "ENDING_GRACE");

  // Message buffered during grace reclaimable when SAME live_time_sec resumes
  clock += 30_000;
  rec.handleRawCommand("DANMU_MSG", makeDanmuPayload({ tsMs: clock, text: "reconnected msg" }), clock);
  clock += 10_000;
  await rec.handleRoomInfo({ live_status: 1, live_time_sec: s1Sec, title: "Part1 Resumed" }, clock);
  assert.equal(rec.state, "LIVE");
  assert.equal(rec.active.meta.grace_resumes, 1);

  // Offline again -> different live_time_sec arrives during grace -> immediately seals S1 & starts S2
  clock = P0;
  await rec.handleRoomInfo({ live_status: 0 }, clock);
  assert.equal(rec.state, "ENDING_GRACE");

  // Buffer gap=379s boundary events: +189s chat, +190s chat, +50s offline paid
  rec.handleRawCommand("DANMU_MSG", makeDanmuPayload({ tsMs: P0 + 189_000, text: "s1 post" }), P0 + 189_000);
  rec.handleRawCommand("DANMU_MSG", makeDanmuPayload({ tsMs: P0 + 190_000, text: "s2 pre" }), P0 + 190_000);
  rec.handleRawCommand("SUPER_CHAT_MESSAGE", makeSuperChatPayload({ tsMs: P0 + 50_000, id: "sc_gap", price: 30 }), P0 + 50_000);

  const s2StartMs = P0 + 379_000;
  const s2Sec = Math.floor(s2StartMs / 1000);
  clock = s2StartMs + 5000;
  await rec.handleRoomInfo({ live_status: 1, live_time_sec: s2Sec, title: "S2" }, clock);
  assert.equal(rec.state, "LIVE");
  assert.equal(rec.active.meta.live_time_sec, s2Sec);

  const all = rec._listAllSessions();
  const s1Dir = all.find((x) => x.meta.live_time_sec === s1Sec).sessionDir;
  const s1Lap = readJsonl(path.join(s1Dir, "laplace_events.jsonl"));
  assert.equal(s1Lap.some((e) => e.message === "reconnected msg" && e.offline_margin === null), true);
  assert.equal(s1Lap.some((e) => e.message === "s1 post" && e.offline_margin === "post_stream"), true);
  assert.equal(s1Lap.some((e) => e.message === "s2 pre"), false);

  const s2Lap = readJsonl(path.join(rec.active.sessionDir, "laplace_events.jsonl"));
  assert.equal(s2Lap.some((e) => e.message === "s2 pre" && e.offline_margin === "pre_stream"), true);
  assert.equal(s2Lap.some((e) => e.kind === "sc" && e.offline_margin === "offline_paid"), true);
  await rec.shutdown();

  // 4B. < 120s neighbor ignored in ledger last_sealed_session + late start N=P+540s discovered at P+610s (unsubmitted + published conflict)
  const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-s25-late-"));
  t.after(() => fs.rmSync(tmpDir2, { recursive: true, force: true }));
  const base2 = Date.parse("2026-12-03T18:00:00+08:00");
  let c2 = base2;
  const rec2 = new SessionRecorder({
    dataDir: path.join(tmpDir2, "data"),
    roomId: 1907445415,
    streamerUid: "3707022289668908",
    recorderId: "node-a",
    preStreamChatSec: 600,
    postStreamChatSec: 300,
    endGraceSec: 0,
    minMarginDurationSec: 120,
    nowFn: () => c2,
  });
  t.after(() => rec2.shutdown());

  // Short 60s neighbor session -> NOT written to last_sealed_session
  await rec2.handleRoomInfo({ live_status: 1, live_time_sec: Math.floor((base2 - 600_000) / 1000), title: "Short60" }, base2 - 600_000);
  await rec2.sealSession({ endMs: base2 - 540_000, reason: "short" });
  assert.equal(rec2._readLedgerState().last_sealed_session, null);

  // Full 10-min S1 ends at P = base2; seals before knowing S2 starts at P+540s
  c2 = base2;
  await rec2.handleRoomInfo({ live_status: 1, live_time_sec: Math.floor((base2 - 600_000) / 1000), title: "LongS1" }, base2 - 600_000);
  c2 = base2 + 10_000;
  // Simulate +285s chat written to ledger while offline before S1 sealed, or claimed on S1 seal
  const pMs = base2;
  rec2._appendOfflineLedgerEntry({
    cmd: "DANMU_MSG",
    payload: makeDanmuPayload({ tsMs: pMs + 285_000, text: "late shifted +285s" }),
    recvTsMs: pMs + 285_000,
    tsMs: pMs + 285_000,
    category: "chat",
  });
  const s1Sealed = await rec2.sealSession({ endMs: pMs, reason: "grace_expired" });
  assert.equal(s1Sealed.meta.post_end_ms, pMs + 300_000);
  assert.equal(readJsonl(path.join(s1Sealed.sessionDir, "laplace_events.jsonl")).some((e) => e.message === "late shifted +285s"), true);

  // Now S2 arrives late at P+610s reporting live_time = P+540s (split ideal is P+270s)
  c2 = pMs + 610_000;
  await rec2.handleRoomInfo({ live_status: 1, live_time_sec: Math.floor((pMs + 540_000) / 1000), title: "LateS2" }, c2);

  // Unsubmitted S1 was repartitioned to P+270s and +285s moved to S2 pre_stream!
  const s1MetaAfter = JSON.parse(fs.readFileSync(path.join(s1Sealed.sessionDir, "session_meta.json"), "utf8"));
  assert.equal(s1MetaAfter.post_end_ms, pMs + 270_000);
  assert.equal(readJsonl(path.join(s1Sealed.sessionDir, "laplace_events.jsonl")).some((e) => e.message === "late shifted +285s"), false);
  const s2LapAfter = readJsonl(path.join(rec2.active.sessionDir, "laplace_events.jsonl"));
  assert.equal(s2LapAfter.some((e) => e.message === "late shifted +285s" && e.offline_margin === "pre_stream"), true);

  // Also verify already-published conflict detection when pr_status.json exists on sealed prev
  const s2Sealed = await rec2.sealSession({ endMs: pMs + 900_000, reason: "end_s2" });
  fs.writeFileSync(path.join(s2Sealed.sessionDir, "pr_status.json"), JSON.stringify({ pr_number: 1 }), "utf8");
  const s3Start = pMs + 900_000 + 540_000;
  c2 = pMs + 900_000 + 610_000;
  await rec2.handleRoomInfo({ live_status: 1, live_time_sec: Math.floor(s3Start / 1000), title: "LateS3" }, c2);
  assert.ok(rec2.active.meta.late_start_boundary_conflict);
  assert.equal(rec2.active.meta.late_start_boundary_conflict.conflict, true);
  assert.equal(rec2.active.meta.late_start_boundary_conflict.ideal_split_ms, pMs + 900_000 + 270_000);
  await rec2.shutdown();
});

// ---------------------------------------------------------------------------
// 5. Ledger isolation (multi-room), pre-poll in-stream paid, OFFLINE_PAID_TO_NEXT=false, uncertain bounds
// ---------------------------------------------------------------------------

test("ledger enforces room/recorder isolation, classifies post-start pre-poll gifts as in-stream, honors OFFLINE_PAID_TO_NEXT=false, and quarantines ts<=prevEndMs", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-s25-ledger-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const dataDir = path.join(tmpDir, "data");
  const baseMs = Date.parse("2026-12-03T20:00:00+08:00");

  // 1) Test room 9999 records an offline SC
  const testRec = new SessionRecorder({
    dataDir,
    roomId: 9999,
    streamerUid: "999900",
    recorderId: "node-a",
    nowFn: () => baseMs,
  });
  testRec.handleRawCommand("SUPER_CHAT_MESSAGE", makeSuperChatPayload({ tsMs: baseMs, id: "test_room_sc", price: 50 }), baseMs);
  await testRec.shutdown();

  // 2) Production room 1907445415 records:
  //    (a) S1 ends at baseMs + 600_000
  const prodRec = new SessionRecorder({
    dataDir,
    roomId: 1907445415,
    streamerUid: "3707022289668908",
    recorderId: "node-a",
    endGraceSec: 0,
    nowFn: () => baseMs,
  });
  t.after(() => prodRec.shutdown());
  await prodRec.handleRoomInfo({ live_status: 1, live_time_sec: Math.floor(baseMs / 1000), title: "Prod1" }, baseMs);
  const prevEndMs = baseMs + 600_000;
  await prodRec.sealSession({ endMs: prevEndMs, reason: "end_prod1" });

  //    (b) Paid SC strictly <= prevEndMs (ambiguous!) AND valid offline SC after prevEndMs
  //        AND in-stream SC arriving >= S2 startMs BEFORE Room/get_info poll detects live!
  const s2StartMs = prevEndMs + 1200_000;
  prodRec.handleRawCommand("SUPER_CHAT_MESSAGE", makeSuperChatPayload({ tsMs: prevEndMs - 5000, id: "ambig_sc", price: 66 }), prevEndMs);
  prodRec.handleRawCommand("SUPER_CHAT_MESSAGE", makeSuperChatPayload({ tsMs: prevEndMs + 120_000, id: "true_offline_sc", price: 88 }), prevEndMs + 120_000);
  prodRec.handleRawCommand("SUPER_CHAT_MESSAGE", makeSuperChatPayload({ tsMs: s2StartMs + 3000, id: "late_poll_live_sc", price: 99 }), s2StartMs + 3000);

  await prodRec.handleRoomInfo({ live_status: 1, live_time_sec: Math.floor(s2StartMs / 1000), title: "Prod2" }, s2StartMs + 15_000);
  const lap2 = readJsonl(path.join(prodRec.active.sessionDir, "laplace_events.jsonl"));
  assert.equal(lap2.some((e) => e.scId === "test_room_sc"), false, "Test room SC must NEVER leak into prod room");
  assert.equal(lap2.some((e) => e.scId === "ambig_sc"), false, "ts <= prevEndMs must NOT attach blindly as offline_paid");
  assert.equal((prodRec.active.meta.uncertain_offline_paid_ids || []).length, 1);

  const trueOfflineEv = lap2.find((e) => e.paid_cny === 88);
  assert.equal(trueOfflineEv?.offline_margin, "offline_paid");
  const latePollLiveEv = lap2.find((e) => e.paid_cny === 99);
  assert.equal(latePollLiveEv?.offline_margin, null, "Gift at ts >= startMs before poll must be classified live (null)");
  await prodRec.shutdown();

  // 3) OFFLINE_PAID_TO_NEXT=false skips offline_paid carryover while claiming pre_stream chat
  const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-s25-nopaid-"));
  t.after(() => fs.rmSync(tmpDir2, { recursive: true, force: true }));
  const recNoPaid = new SessionRecorder({
    dataDir: path.join(tmpDir2, "data"),
    roomId: 1907445415,
    streamerUid: "3707022289668908",
    recorderId: "node-a",
    offlinePaidToNext: false,
    nowFn: () => baseMs,
  });
  t.after(() => recNoPaid.shutdown());
  recNoPaid.handleRawCommand("DANMU_MSG", makeDanmuPayload({ tsMs: baseMs, text: "pre chat ok" }), baseMs);
  recNoPaid.handleRawCommand("SUPER_CHAT_MESSAGE", makeSuperChatPayload({ tsMs: baseMs, id: "skip_sc", price: 45 }), baseMs);
  await recNoPaid.handleRoomInfo({ live_status: 1, live_time_sec: Math.floor((baseMs + 60_000) / 1000), title: "NoPaid" }, baseMs + 60_000);
  const lapNoPaid = readJsonl(path.join(recNoPaid.active.sessionDir, "laplace_events.jsonl"));
  assert.equal(lapNoPaid.some((e) => e.message === "pre chat ok" && e.offline_margin === "pre_stream"), true);
  assert.equal(lapNoPaid.some((e) => e.paid_cny === 45), false);
  await recNoPaid.shutdown();
});

// ---------------------------------------------------------------------------
// 6. WS op=8 reject, HandoffMultisetDedup, anon degrade, mutex, Admin HTTP, _HEARTBEAT replay
// ---------------------------------------------------------------------------

test("WS op=8 -101 rejection keeps healthy WS & disk creds intact; HandoffMultisetDedup preserves exact count 2", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-s25-ws8-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const cfg = makeTempEnvConfig(tmpDir, { AUTO_CONNECT: "true" });
  const beforeDiskCreds = fs.readFileSync(cfg.credentialsFile, "utf8");

  const sockets = [];
  let rejectSecond = false;
  const mockCreateWs = (address) => {
    const ws = new MockWebSocket(address, sockets, {
      onSend: (sock, buf) => {
        if (decodeWsPacketAuth(buf)) {
          queueMicrotask(() => {
            if (rejectSecond && sockets.length >= 2) {
              sock.simulateWelcome(-101);
            } else {
              sock.simulateWelcome(0);
            }
          });
        }
      },
    });
    queueMicrotask(() => ws.simulateOpen());
    return ws;
  };

  const { fetchImpl } = createBilibiliMockFetch({ liveStatus: 1 });
  const daemon = new LiveCollectorDaemon({
    config: cfg,
    fetchImpl,
    createWebSocket: mockCreateWs,
    handoffOverlapMs: 20,
    liveAckTimeoutMs: 500,
  });
  t.after(() => daemon.stop());
  await daemon.start();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(daemon.wsConnected, true);
  const healthyGen = daemon.generationId;

  // Attempt admin update whose candidate credentials pass /nav but get op=8 code=-101 on WS handshake!
  rejectSecond = true;
  const updateRes = await daemon.updateCredentialsViaAdmin({
    SESSDATA: "new_cand_sess_invalid_ws",
    bili_jct: "new_cand_jct",
    DedeUserID: "88887777",
    buvid3: "new_cand_buvid",
  });
  assert.equal(updateRes.ok, false);
  assert.equal(daemon.generationId, healthyGen, "Old healthy WS generation must stay active");
  assert.equal(sockets[0].closedCalled, false, "Old WS must not close when candidate op=8 fails");
  assert.equal(fs.readFileSync(cfg.credentialsFile, "utf8"), beforeDiskCreds, "Disk creds must stay intact");
  await daemon.stop();

  // HandoffMultisetDedup: 2 identical back-to-back gifts duplicated across old/new WS -> EXACTLY 2 pass!
  let mockNow = 1_764_770_400_000;
  const ring = new HandoffMultisetDedup(5000, () => mockNow);
  const giftPayload = {
    cmd: "SEND_GIFT",
    data: { uid: 555, timestamp: 1764770400, giftId: 1, num: 1, total_coin: 1000 },
  };
  let accepted = 0;
  if (ring.shouldEmit(1, "SEND_GIFT", giftPayload)) accepted += 1;
  if (ring.shouldEmit(1, "SEND_GIFT", giftPayload)) accepted += 1;
  // Connection 2 replays both duplicates during overlap:
  if (ring.shouldEmit(2, "SEND_GIFT", giftPayload)) accepted += 1;
  if (ring.shouldEmit(2, "SEND_GIFT", giftPayload)) accepted += 1;
  assert.equal(accepted, 2);

  // Smoke-check inspectBilibiliFrameWelcome parser helper
  const header = Buffer.alloc(16);
  const body = Buffer.from(JSON.stringify({ code: -101 }));
  header.writeInt32BE(16 + body.length, 0);
  header.writeInt16BE(16, 4);
  header.writeInt16BE(0, 6);
  header.writeInt32BE(8, 8);
  header.writeInt32BE(1, 12);
  const frameInfo = inspectBilibiliFrameWelcome(Buffer.concat([header, body]));
  assert.equal(frameInfo.found, true);
  assert.equal(frameInfo.ok, false);
  assert.equal(frameInfo.code, -101);
});

test("anonymous degrade clears uid/buvid, concurrent admin+refresh serialize via _withOpLock, Admin HTTP enforces auth/health redaction, and _HEARTBEAT replays losslessly", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-s25-http-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1) Reject non-loopback HTTP_HOST
  assert.throws(
    () =>
      makeTempEnvConfig(tmpDir, {
        HTTP_API_ENABLED: "true",
        HTTP_HOST: "0.0.0.0",
        HTTP_ADMIN_TOKEN: "top_secret_token",
      }),
    /loopback|127\.0\.0\.1/i
  );

  // 2) Anonymous degrade: when nav fails, hotSwapConnection swaps to creds=null (uid=0, buvid=undefined)
  let navFail = false;
  const seenDanmuCookies = [];
  const baseFetch = createBilibiliMockFetch({ liveStatus: 1 }).fetchImpl;
  const trackedFetch = async (url, init = {}) => {
    const s = String(url);
    if (s.includes("/x/web-interface/nav")) {
      if (navFail) {
        return new Response(
          JSON.stringify({
            code: -101,
            message: "expired",
            data: {
              isLogin: false,
              wbi_img: {
                img_url: "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
                sub_url: "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
              },
            },
          }),
          { status: 200 }
        );
      }
      return baseFetch(url, init);
    }
    if (s.includes("/x/passport-login/web/cookie/info")) {
      if (navFail) {
        return new Response(JSON.stringify({ code: -101, message: "expired" }), { status: 200 });
      }
      return baseFetch(url, init);
    }
    if (s.includes("/xlive/web-room/v1/index/getDanmuInfo")) {
      seenDanmuCookies.push(init.headers?.Cookie || init.headers?.cookie || "");
    }
    return baseFetch(url, init);
  };

  const sockets = [];
  const mockCreateWs = (address) => {
    const ws = new MockWebSocket(address, sockets, {
      onSend: (sock, buf) => {
        if (decodeWsPacketAuth(buf)) {
          queueMicrotask(() => sock.simulateWelcome(0));
        }
      },
    });
    queueMicrotask(() => ws.simulateOpen());
    return ws;
  };

  const cfgAnon = makeTempEnvConfig(tmpDir, {
    ALLOW_ANONYMOUS_FALLBACK: "true",
    HTTP_API_ENABLED: "false",
  });
  const daemonAnon = new LiveCollectorDaemon({
    config: cfgAnon,
    fetchImpl: trackedFetch,
    createWebSocket: mockCreateWs,
    handoffOverlapMs: 10,
  });
  t.after(() => daemonAnon.stop());
  await daemonAnon.start();
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(seenDanmuCookies[0].includes("SESSDATA="));
  assert.equal(decodeWsPacketAuth(sockets[0].sentPackets[0]).uid, 88887777);

  // Expire cookies and run checkAndRefreshCookiesNow -> clean degrade to anonymous
  navFail = true;
  await daemonAnon.checkAndRefreshCookiesNow();
  assert.equal(daemonAnon.credManager.getEffectiveCreds(), null);
  assert.equal(seenDanmuCookies[seenDanmuCookies.length - 1], "");
  const anonAuthPkt = decodeWsPacketAuth(sockets[sockets.length - 1].sentPackets[0]);
  assert.equal(anonAuthPkt.uid, 0);
  assert.equal(anonAuthPkt.buvid, undefined);
  await daemonAnon.stop();

  // 3) Admin HTTP 403 when token unset, 401 on wrong token, /health redaction, concurrent ops, file watch reload
  const tmpDirHttp = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-s25-http2-"));
  t.after(() => fs.rmSync(tmpDirHttp, { recursive: true, force: true }));
  const cfgNoTok = makeTempEnvConfig(tmpDirHttp, {
    HTTP_API_ENABLED: "true",
    HTTP_HOST: "127.0.0.1",
    HTTP_PORT: "0",
    HTTP_ADMIN_TOKEN: "",
    AUTO_CONNECT: "false",
  });
  const dNoTok = new LiveCollectorDaemon({ config: cfgNoTok, fetchImpl: baseFetch });
  t.after(() => dNoTok.stop());
  await dNoTok.start();
  const res403 = await fetch(`http://127.0.0.1:${dNoTok.adminServer.actualPort}/admin/reload-credentials`, {
    method: "POST",
    body: "{}",
  });
  assert.equal(res403.status, 403);
  await dNoTok.stop();

  const tmpDirAdmin = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-s25-admin-"));
  t.after(() => fs.rmSync(tmpDirAdmin, { recursive: true, force: true }));
  const adminToken = "super_admin_bearer_secret_987";
  const cfgAdmin = makeTempEnvConfig(tmpDirAdmin, {
    HTTP_API_ENABLED: "true",
    HTTP_HOST: "127.0.0.1",
    HTTP_PORT: "0",
    HTTP_ADMIN_TOKEN: adminToken,
    CRED_WATCH_INTERVAL_SEC: "0",
    POLL_INTERVAL_SEC: "300",
  });
  const adminSockets = [];
  const dAdmin = new LiveCollectorDaemon({
    config: cfgAdmin,
    fetchImpl: createBilibiliMockFetch({ liveStatus: 1, needRefresh: false }).fetchImpl,
    createWebSocket: (address) => {
      const ws = new MockWebSocket(address, adminSockets, {
        onSend: (sock, buf) => {
          if (decodeWsPacketAuth(buf)) queueMicrotask(() => sock.simulateWelcome(0));
        },
      });
      queueMicrotask(() => ws.simulateOpen());
      return ws;
    },
    handoffOverlapMs: 10,
  });
  t.after(() => dAdmin.stop());
  await dAdmin.start();
  await new Promise((r) => setTimeout(r, 30));
  const baseUrl = `http://127.0.0.1:${dAdmin.adminServer.actualPort}`;

  // Wrong token -> 401
  const r401 = await fetch(`${baseUrl}/admin/reload-credentials`, {
    method: "POST",
    headers: { Authorization: "Bearer wrong_tok" },
    body: "{}",
  });
  assert.equal(r401.status, 401);

  // Trigger WS heartbeat + check /health has zero secret leaks and distinct last_ws_heartbeat_at
  adminSockets[0].simulateHeartbeatReply(77);
  await new Promise((r) => setTimeout(r, 15));
  const healthRes = await fetch(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  const healthText = await healthRes.text();
  const healthJson = JSON.parse(healthText);
  assert.equal(healthJson.ws_connected, true);
  assert.ok(healthJson.last_ws_heartbeat_at);
  assert.ok(healthJson.updated_at);
  assert.equal(healthText.includes("sess_secret_token_alpha"), false);
  assert.equal(healthText.includes("jct_secret_token_beta"), false);
  assert.equal(healthText.includes(adminToken), false);

  // Concurrent admin credentials update + checkAndRefreshCookiesNow serialize cleanly via _withOpLock
  const [pAdmin, pRefresh] = await Promise.all([
    dAdmin.updateCredentialsViaAdmin({
      SESSDATA: "admin_updated_sess_final",
      bili_jct: "admin_updated_jct_final",
      DedeUserID: "88887777",
      buvid3: "admin_updated_buvid",
    }),
    dAdmin.checkAndRefreshCookiesNow(),
  ]);
  assert.equal(pAdmin.ok, true);
  assert.ok(pRefresh);
  assert.equal(dAdmin.credManager.getEffectiveCreds().SESSDATA, "admin_updated_sess_final");

  // File watch reload via hasDiskCredentialsChanged / reloadCredentialsFromDisk
  saveCredentialsAtomic(cfgAdmin.credentialsFile, {
    SESSDATA: "disk_watched_sess_value",
    bili_jct: "disk_watched_jct",
    DedeUserID: "88887777",
    buvid3: "disk_watched_buvid",
  });
  const rReload = await fetch(`${baseUrl}/admin/reload-credentials`, {
    method: "POST",
    headers: { Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({}),
  });
  assert.equal(rReload.status, 200);
  const reloadBody = await rReload.json();
  assert.equal(reloadBody.reloaded, true);
  assert.equal(dAdmin.credManager.getEffectiveCreds().SESSDATA, "disk_watched_sess_value");

  // _HEARTBEAT lossless replay on live vs offline_margin-tagged _HEARTBEAT rows
  const sealRes = await dAdmin.recorder.sealSession({ endMs: Date.now() + 60_000, reason: "hb_check" });
  const rawHbPath = path.join(sealRes.sessionDir, "raw_events.jsonl");
  const extraOfflineHb = {
    seq: 999999,
    recv_ts_ms: Date.now(),
    cmd: "_HEARTBEAT",
    payload: { online: 999 },
    offline_margin: "post_stream",
  };
  fs.appendFileSync(rawHbPath, `${JSON.stringify(extraOfflineHb)}\n`, "utf8");
  const replayedHb = replaySessionRawFile(sealRes.sessionDir, { writeFiles: false });
  assert.equal(replayedHb.onlineSeries.some((p) => p.heartbeat_max === 77), true);
  assert.equal(replayedHb.onlineSeries.some((p) => p.heartbeat_max === 999), false);

  await dAdmin.stop();
});
