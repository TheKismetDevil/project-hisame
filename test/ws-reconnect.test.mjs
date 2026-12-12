import assert from "node:assert/strict";
import test from "node:test";
import { formatErrorDetails, loadCollectorConfig } from "../src/config.mjs";
import { saveCredentialsAtomic } from "../src/credentials.mjs";
import { LiveCollectorDaemon, ManagedKeepLiveWS } from "../src/main.mjs";
import { SessionRecorder } from "../src/session.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

class MockWebSocket extends EventTarget {
  constructor(address, registry) {
    super();
    this.address = address;
    this.readyState = 0;
    this.binaryType = "arraybuffer";
    this.sentPackets = [];
    this.closedCalled = false;
    registry.push(this);
  }

  send(data) {
    this.sentPackets.push(Buffer.from(data));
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
}

function makeTempConfig(tmpDir, overrides = {}) {
  const credFile = path.join(tmpDir, "credentials", "credentials.json");
  saveCredentialsAtomic(credFile, {
    SESSDATA: "sess_token_secret_123456",
    bili_jct: "jct_csrf_secret_654321",
    DedeUserID: "88887777",
    buvid3: "buvid3_test_value",
  });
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

test("ManagedKeepLiveWS never spawns internal stale-key reconnects after close", async () => {
  const sockets = [];
  const keep = new ManagedKeepLiveWS(1907445415, {
    key: "initial_key_abc",
    address: "wss://node1.example/sub",
    uid: 88887777,
    buvid: "buvid3_test",
    createWebSocket: (addr) => new MockWebSocket(addr, sockets),
  });
  keep.interval = 40; // Fast timer so any leaked KeepLive timer would fire quickly

  assert.equal(sockets.length, 1);
  sockets[0].simulateOpen();
  assert.equal(sockets[0].sentPackets.length, 1);
  const joinJson = JSON.parse(sockets[0].sentPackets[0].subarray(16).toString("utf8"));
  assert.equal(joinJson.key, "initial_key_abc");

  let closeEvents = 0;
  keep.addEventListener("close", () => {
    closeEvents += 1;
  });

  // Trigger transport close WITHOUT setting keep.closed first (the upstream race case!)
  sockets[0].close();
  await new Promise((r) => setTimeout(r, 120));

  assert.equal(closeEvents, 1);
  assert.equal(sockets.length, 1, "Must NEVER open a second WebSocket internally with stale key");
  keep.close();
});

test("LiveCollectorDaemon re-fetches fresh getDanmuInfo key on reconnect, honors generationId, and records -352 gap", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-ws-test-"));
  try {
    const config = makeTempConfig(tmpDir);
    let danmuInfoCalls = 0;
    let triggerRiskControlOnce = true;
    const sockets = [];

    const mockFetch = async (url) => {
      if (url.includes("/x/web-interface/nav")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              isLogin: true,
              mid: 88887777,
              uname: "alt_user",
              wbi_img: {
                img_url: "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
                sub_url: "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
              },
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes("/room/v1/Room/get_info")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              room_id: 1907445415,
              uid: 3707022289668908,
              live_status: 1,
              live_time: "2026-12-03 20:00:00",
              title: "Reconnect Test Stream",
              area_name: "虚拟主播",
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes("/getDanmuInfo")) {
        danmuInfoCalls += 1;
        if (danmuInfoCalls === 2 && triggerRiskControlOnce) {
          triggerRiskControlOnce = false;
          return new Response(JSON.stringify({ code: -352, message: "风控" }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              token: `fresh_key_${danmuInfoCalls}`,
              host_list: [
                { host: `ws${danmuInfoCalls}.example.com`, wss_port: 443 },
              ],
            },
          }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 404 });
    };

    const daemon = new LiveCollectorDaemon({
      config,
      fetchImpl: mockFetch,
      createWebSocket: (addr) => new MockWebSocket(addr, sockets),
      logger: { info() {}, warn() {}, error() {} },
    });

    await daemon.credManager.init();
    daemon.recorder.setAuthMode("cookie");

    const conn1 = await daemon.connectOnce();
    assert.equal(conn1.token, "fresh_key_1");
    assert.equal(sockets.length, 1);
    sockets[0].simulateOpen();
    sockets[0].simulateBinaryFrame(8, 0, Buffer.from(JSON.stringify({ code: 0 })));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(daemon.wsConnected, true);

    // Generation guard: simulate stale socket emitting DANMU_MSG after superseded by gen 2
    const oldWs = sockets[0];
    const errAttempt = await daemon.connectOnce(); // triggers -352 risk control on call 2
    assert.equal(errAttempt, null);
    assert.ok(daemon.reconnectTimer !== null, "Risk control must schedule cooldown reconnect timer");
    assert.equal(daemon.recorder.activeGapReason, "risk_control_-352");

    // Stale event from gen 1 must be ignored because generationId moved to 2
    oldWs.simulateBinaryFrame(
      5,
      0,
      Buffer.from(
        JSON.stringify({
          cmd: "DANMU_MSG",
          info: [[0, 1, 25, 16777215, 1796299205000, 0, 0, "", 0, 0, 0, "", 0, "{}"], "stale", [1, "u", 0, 0, 0, 0, 1, ""], [], [1, 0, 0, 0, 0]],
        })
      )
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(daemon.recorder.active.meta.counts.raw_events, 0);

    // Connect generation 3 -> fresh token fresh_key_3 and closes risk-control gap upon verified op=8 code=0
    const conn3 = await daemon.connectOnce();
    assert.equal(conn3.token, "fresh_key_3");
    assert.equal(sockets.length, 2);
    sockets[1].simulateOpen();
    assert.equal(daemon.wsConnected, false, "wsConnected must stay false until op=8 code=0 welcome arrives");
    sockets[1].simulateBinaryFrame(8, 0, Buffer.from(JSON.stringify({ code: 0 })));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(daemon.wsConnected, true);
    assert.equal(daemon.recorder.active.meta.gaps.length, 1);
    assert.equal(daemon.recorder.active.meta.gaps[0].reason, "risk_control_-352");
    const join3 = JSON.parse(sockets[1].sentPackets[0].subarray(16).toString("utf8"));
    assert.equal(join3.key, "fresh_key_3");
    assert.equal(join3.uid, 88887777);

    // Seal via stop() with sealOnExit=true override
    daemon.config.sealOnExit = true;
    await daemon.stop();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function createControllableBilibiliFetch({
  hosts = ["hw-sg-live-comet-01.chat.bilibili.com", "broadcastlv.chat.bilibili.com"],
  shouldRoomFail = () => false,
  shouldDanmuFail = () => false,
  roomFailureError = () =>
    Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(
        new Error("Connect Timeout Error (attempted address: api.live.bilibili.com:443, timeout: 10000ms)"),
        { code: "UND_ERR_CONNECT_TIMEOUT" }
      ),
    }),
} = {}) {
  let danmuCount = 0;
  let roomCalls = 0;
  const fetchImpl = async (url) => {
    const s = String(url);
    if (s.includes("/x/web-interface/nav")) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            isLogin: true,
            mid: 88887777,
            uname: "alt_user",
            wbi_img: {
              img_url: "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
              sub_url: "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
            },
          },
        }),
        { status: 200 }
      );
    }
    if (s.includes("/room/v1/Room/get_info")) {
      roomCalls += 1;
      if (shouldRoomFail()) {
        throw roomFailureError();
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            room_id: 1907445415,
            uid: 3707022289668908,
            live_status: 1,
            live_time: "2026-12-07 21:05:01",
            title: "Reconnect Optimization Test",
            area_name: "虚拟日常",
          },
        }),
        { status: 200 }
      );
    }
    if (s.includes("/getDanmuInfo")) {
      danmuCount += 1;
      if (shouldDanmuFail()) {
        return new Response("bad gateway", { status: 502 });
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            token: `fresh_key_${danmuCount}`,
            host_list: hosts.map((host) => ({ host, wss_port: 443 })),
          },
        }),
        { status: 200 }
      );
    }
    return new Response("{}", { status: 404 });
  };
  return {
    fetchImpl,
    getDanmuCount: () => danmuCount,
    getRoomCalls: () => roomCalls,
  };
}

test("formatErrorDetails unwraps cause chains, AggregateError codes, circular causes, and redacts secrets", () => {
  const timeoutErr = Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(
      new Error("Connect Timeout Error (attempted address: api.live.bilibili.com:443, timeout: 10000ms)"),
      { code: "UND_ERR_CONNECT_TIMEOUT" }
    ),
  });
  const d1 = formatErrorDetails(timeoutErr);
  assert.equal(d1.error_code, "UND_ERR_CONNECT_TIMEOUT");
  assert.match(d1.error_cause, /Connect Timeout Error/);
  assert.match(d1.error, /^fetch failed \(UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error/);

  const dnsErr = Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("getaddrinfo EAI_AGAIN api.live.bilibili.com"), {
      code: "EAI_AGAIN",
      syscall: "getaddrinfo",
    }),
  });
  const d2 = formatErrorDetails(dnsErr);
  assert.equal(d2.error_code, "EAI_AGAIN");
  assert.equal(d2.error_syscall, "getaddrinfo");
  assert.equal(d2.error, "fetch failed (getaddrinfo EAI_AGAIN api.live.bilibili.com)");

  const agg = new AggregateError(
    [
      Object.assign(new Error("connect ENETUNREACH 1.2.3.4:443"), {
        code: "ENETUNREACH",
        syscall: "connect",
      }),
      Object.assign(new Error("connect ETIMEDOUT 5.6.7.8:443"), {
        code: "ETIMEDOUT",
        syscall: "connect",
      }),
    ],
    ""
  );
  const d3 = formatErrorDetails(Object.assign(new TypeError("fetch failed"), { cause: agg }));
  assert.equal(d3.error_code, "ENETUNREACH,ETIMEDOUT");
  assert.equal(d3.error_syscall, "connect");
  assert.match(d3.error, /ENETUNREACH,ETIMEDOUT/);

  const c1 = new Error("outer");
  const c2 = new Error("inner");
  c1.cause = c2;
  c2.cause = c1;
  const d4 = formatErrorDetails(c1);
  assert.equal(d4.error, "outer (inner)");

  const secretErr = Object.assign(new Error("request failed"), {
    cause: new Error("rejected SESSDATA=secret_cookie_999"),
  });
  const d5 = formatErrorDetails(secretErr, ["secret_cookie_999"]);
  assert.equal(d5.error.includes("secret_cookie_999"), false);
  assert.equal(d5.error_cause.includes("secret_cookie_999"), false);
  assert.match(d5.error_cause, /\[REDACTED\]/);
});

test("reconnect backoff uses 20s cap in LIVE state, staggers dual-WS wakeups, and preserves risk_control cooldown", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_796_648_701_000 });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-backoff-test-"));
  const warns = [];
  const mock = createControllableBilibiliFetch();
  const daemon = new LiveCollectorDaemon({
    config: makeTempConfig(tmpDir, { WS_DUAL_ACTIVE: "true" }),
    fetchImpl: mock.fetchImpl,
    createWebSocket: (addr) => new MockWebSocket(addr, []),
    logger: {
      info() {},
      error() {},
      warn(msg, extra) {
        warns.push({ msg, extra });
      },
    },
  });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await daemon.credManager.init();
  daemon.recorder.setAuthMode("cookie");

  // IDLE state caps at 60s
  assert.equal(daemon.recorder.state, "IDLE");
  daemon.backoffAttempt = 5;
  daemon._scheduleReconnect("connect_error");
  const idleWarn = warns.at(-1).extra;
  assert.equal(idleWarn.backoff_cap_ms, 60_000);
  assert.ok(idleWarn.delay_ms >= 60_000 && idleWarn.delay_ms < 61_000);
  daemon._clearReconnectTimer();

  // Transition into LIVE state -> caps at 20s and staggers primary vs secondary
  await daemon.verifyAndPollRoom();
  assert.equal(daemon.recorder.state, "LIVE");

  daemon.backoffAttempt = 4;
  daemon.secondaryBackoffAttempt = 4;
  daemon._scheduleSecondaryReconnect("ws_heartbeat_timeout");
  const secWarn = warns.at(-1).extra;
  assert.equal(secWarn.backoff_cap_ms, 20_000);
  assert.ok(secWarn.delay_ms >= 20_000 && secWarn.delay_ms <= 21_000);

  t.mock.timers.tick(7);
  daemon._scheduleReconnect("ws_heartbeat_timeout");
  const priWarn = warns.at(-1).extra;
  assert.equal(priWarn.backoff_cap_ms, 20_000);
  assert.equal(priWarn.staggered, true);
  const diffMs = Math.abs(
    daemon._primaryReconnectMeta.dueAtMs - daemon._secondaryReconnectMeta.dueAtMs
  );
  assert.ok(diffMs >= 10_000, `Expected >=10000ms half-cycle phase separation, got ${diffMs}`);

  // Risk-control cooldown must NEVER be shortened or staggered
  daemon._scheduleReconnect("risk_control_-352", 240_000);
  const rcWarn = warns.at(-1).extra;
  assert.equal(rcWarn.backoff_cap_ms, 240_000);
  assert.equal(rcWarn.staggered, false);
  assert.ok(rcWarn.delay_ms >= 240_000 && rcWarn.delay_ms < 241_000);
  assert.equal(daemon._primaryReconnectMeta.isRiskControl, true);
});

test("verifyAndPollRoom wakes sleeping WS timers only after poll failure recovery and never wakes risk_control", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_796_648_701_000 });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-wake-test-"));
  const sockets = [];
  const infos = [];
  let roomShouldFail = false;
  let danmuShouldFail = false;
  const mock = createControllableBilibiliFetch({
    shouldRoomFail: () => roomShouldFail,
    shouldDanmuFail: () => danmuShouldFail,
  });
  const daemon = new LiveCollectorDaemon({
    config: makeTempConfig(tmpDir, { WS_DUAL_ACTIVE: "true" }),
    fetchImpl: mock.fetchImpl,
    createWebSocket: (addr) => new MockWebSocket(addr, sockets),
    logger: {
      info(msg, extra) {
        infos.push({ msg, extra });
      },
      warn() {},
      error() {},
    },
  });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await daemon.credManager.init();
  daemon.recorder.setAuthMode("cookie");
  await daemon.verifyAndPollRoom();
  assert.equal(daemon.recorder.state, "LIVE");

  // Negative guard: Room/get_info healthy (_consecutiveRoomPollErrors === 0) while getDanmuInfo fails
  danmuShouldFail = true;
  daemon.backoffAttempt = 4;
  daemon._scheduleReconnect("connect_error");
  await daemon.verifyAndPollRoom({ wakePrimaryOnRecovery: true, wakeSecondaryOnRecovery: true });
  assert.equal(daemon._consecutiveRoomPollErrors, 0);
  assert.equal(daemon._primaryReconnectMeta?.reason, "connect_error");
  daemon._clearReconnectTimer();

  // Negative guard: risk_control cooldown is never woken even after Room/get_info recovers
  roomShouldFail = true;
  await assert.rejects(
    daemon.verifyAndPollRoom({ wakePrimaryOnRecovery: true, wakeSecondaryOnRecovery: true }),
    /fetch failed/
  );
  assert.equal(daemon._consecutiveRoomPollErrors, 1);
  daemon._scheduleReconnect("risk_control_-352", 240_000);
  roomShouldFail = false;
  await daemon.verifyAndPollRoom({ wakePrimaryOnRecovery: true, wakeSecondaryOnRecovery: true });
  assert.equal(daemon._primaryReconnectMeta?.isRiskControl, true);
  assert.equal(daemon._primaryReconnectMeta?.reason, "risk_control_-352");
  daemon._clearReconnectTimer();

  // Positive wake-up: poll failed -> both WS sleeping in 20s LIVE backoff -> poll succeeds -> wake!
  roomShouldFail = true;
  await assert.rejects(
    daemon.verifyAndPollRoom({ wakePrimaryOnRecovery: true, wakeSecondaryOnRecovery: true }),
    /fetch failed/
  );
  await assert.rejects(
    daemon.verifyAndPollRoom({ wakePrimaryOnRecovery: true, wakeSecondaryOnRecovery: true }),
    /fetch failed/
  );
  assert.equal(daemon._consecutiveRoomPollErrors, 2);

  daemon.backoffAttempt = 4;
  daemon.secondaryBackoffAttempt = 4;
  daemon._scheduleReconnect("ws_heartbeat_timeout");
  daemon._scheduleSecondaryReconnect("ws_heartbeat_timeout");
  const wakeBaseNow = Date.now();
  roomShouldFail = false;
  danmuShouldFail = false;

  await daemon.verifyAndPollRoom({ wakePrimaryOnRecovery: true, wakeSecondaryOnRecovery: true });
  assert.equal(daemon._consecutiveRoomPollErrors, 0);
  assert.equal(daemon.backoffAttempt, 0);
  assert.equal(daemon.secondaryBackoffAttempt, 0);
  assert.equal(daemon._primaryReconnectMeta?.reason, "poll_recovery_wake");
  assert.equal(daemon._primaryReconnectMeta?.dueAtMs, wakeBaseNow);
  assert.equal(daemon._secondaryReconnectMeta?.reason, "poll_recovery_wake");
  assert.equal(daemon._secondaryReconnectMeta?.dueAtMs, wakeBaseNow + 1500);
  const wakeLog = infos.find((e) => e.msg.includes("waking sleeping WS reconnect timers"));
  assert.ok(wakeLog);
  assert.equal(wakeLog.extra.recovered_after_errors, 2);
  assert.equal(wakeLog.extra.waking_primary, true);
  assert.equal(wakeLog.extra.waking_secondary, true);

  // Advance mock timers by 0ms -> primary reconnect fires; then 1500ms -> secondary reconnect fires
  t.mock.timers.tick(0);
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(sockets.length, 1);

  t.mock.timers.tick(1500);
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(sockets.length, 2);
});

test("WS_DUAL_ACTIVE logs non-null disconnected_ms on whichever slot reconnects first after total outage", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-disc-ms-"));
  const sockets = [];
  const infos = [];
  let fakeNow = 1_796_648_701_000;
  const mock = createControllableBilibiliFetch();

  const daemon = new LiveCollectorDaemon({
    config: makeTempConfig(tmpDir, { WS_DUAL_ACTIVE: "true" }),
    fetchImpl: mock.fetchImpl,
    createWebSocket: (addr) => new MockWebSocket(addr, sockets),
    nowFn: () => fakeNow,
    logger: {
      info(msg, extra) {
        infos.push({ msg, extra });
      },
      warn() {},
      error() {},
    },
  });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await daemon.credManager.init();
  daemon.recorder.setAuthMode("cookie");

  await daemon.connectOnce();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sockets.length, 2);

  sockets[0].simulateOpen();
  sockets[0].simulateBinaryFrame(8, 0, Buffer.from(JSON.stringify({ code: 0 })));
  sockets[1].simulateOpen();
  sockets[1].simulateBinaryFrame(8, 0, Buffer.from(JSON.stringify({ code: 0 })));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(daemon.primaryConnected, true);
  assert.equal(daemon.secondaryConnected, true);

  // Drop both sockets -> full outage begins at fakeNow
  fakeNow += 5_000;
  sockets[0].dispatchEvent(new Event("error"));
  sockets[1].dispatchEvent(new Event("error"));
  await new Promise(setImmediate);
  assert.equal(daemon.wsConnected, false);
  assert.equal(daemon.wsDisconnectedSinceMs, fakeNow);

  // Secondary recovers FIRST after 12,345ms
  fakeNow += 12_345;
  await daemon._connectSecondary();
  assert.equal(sockets.length, 3);
  sockets[2].simulateOpen();
  sockets[2].simulateBinaryFrame(8, 0, Buffer.from(JSON.stringify({ code: 0 })));
  await new Promise((r) => setTimeout(r, 20));

  const secWelcome = infos
    .filter((e) => e.msg === "Secondary WebSocket room welcome accepted.")
    .at(-1);
  assert.equal(secWelcome.extra.disconnected_ms, 12_345);
  assert.equal(daemon.wsDisconnectedSinceMs, null);

  // Primary recovers 2s later -> disconnected_ms is null because secondary already restored wsConnected
  fakeNow += 2_000;
  await daemon.connectOnce();
  assert.equal(sockets.length, 4);
  sockets[3].simulateOpen();
  sockets[3].simulateBinaryFrame(8, 0, Buffer.from(JSON.stringify({ code: 0 })));
  await new Promise((r) => setTimeout(r, 20));

  const priWelcome = infos
    .filter((e) => e.msg === "WebSocket room welcome accepted.")
    .at(-1);
  assert.equal(priWelcome.extra.disconnected_ms, null);
  assert.equal(daemon.recorder.active.meta.gaps.length, 1);
  assert.equal(daemon.recorder.active.meta.gaps[0].duration_sec, 12.3);
});

test("ALLOW_ANONYMOUS_FALLBACK=false blocks anonymous WS reconnects across primary, secondary, and hotSwapConnection (P1-4)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-no-anon-"));
  const sockets = [];
  const danmuCookies = [];
  let navInvalid = false;
  let infoInvalid = false;
  let roomShouldFail = false;

  const autoWelcomeCreateWs = (addr) => {
    const ws = new MockWebSocket(addr, sockets);
    const origSend = ws.send.bind(ws);
    ws.send = (data) => {
      origSend(data);
      const buf = Buffer.from(data);
      if (buf.readInt32BE(8) === 7) {
        queueMicrotask(() => ws.simulateBinaryFrame(8, 0, Buffer.from(JSON.stringify({ code: 0 }))));
      }
    };
    queueMicrotask(() => ws.simulateOpen());
    return ws;
  };

  const fetchImpl = async (url, init = {}) => {
    const s = String(url);
    if (s.includes("/x/web-interface/nav")) {
      return new Response(
        JSON.stringify({
          code: navInvalid ? -101 : 0,
          data: {
            isLogin: !navInvalid,
            mid: navInvalid ? 0 : 88887777,
            uname: "alt_user",
            wbi_img: {
              img_url: "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
              sub_url: "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
            },
          },
        }),
        { status: 200 }
      );
    }
    if (s.includes("/x/passport-login/web/cookie/info")) {
      return new Response(
        JSON.stringify(infoInvalid ? { code: -101, message: "expired" } : { code: 0, data: { refresh: false } }),
        { status: 200 }
      );
    }
    if (s.includes("/room/v1/Room/get_info")) {
      if (roomShouldFail) throw new TypeError("fetch failed");
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            room_id: 1907445415,
            uid: 3707022289668908,
            live_status: 1,
            live_time: "2026-12-07 21:05:01",
            title: "Strict Auth Stream",
            area_name: "虚拟日常",
          },
        }),
        { status: 200 }
      );
    }
    if (s.includes("/getDanmuInfo")) {
      danmuCookies.push(init?.headers?.Cookie || init?.headers?.cookie || "");
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            token: "cookie_token",
            host_list: [
              { host: "hw-sg-live-comet-01.chat.bilibili.com", wss_port: 443 },
              { host: "broadcastlv.chat.bilibili.com", wss_port: 443 },
            ],
          },
        }),
        { status: 200 }
      );
    }
    return new Response("{}", { status: 404 });
  };

  const cfg = makeTempConfig(tmpDir, {
    ALLOW_ANONYMOUS_FALLBACK: "false",
    WS_DUAL_ACTIVE: "true",
    POLL_INTERVAL_SEC: "120",
    CRED_WATCH_INTERVAL_SEC: "0",
    WS_DIAGNOSTIC_LOG_SEC: "0",
  });
  const daemon = new LiveCollectorDaemon({
    config: cfg,
    fetchImpl,
    createWebSocket: autoWelcomeCreateWs,
    handoffOverlapMs: 5,
    authRequiredRetryDelayMs: 60_000,
    logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await daemon.start();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sockets.length, 2);
  assert.equal(daemon.primaryConnected, true);
  assert.equal(daemon.secondaryConnected, true);

  // Invalidate cookies via daily check -> must NOT degrade to anonymous
  navInvalid = true;
  infoInvalid = true;
  await daemon.checkAndRefreshCookiesNow();
  assert.equal(daemon.credManager.authStatus, "invalid");
  assert.equal(daemon.credManager.getEffectiveCreds(), null);

  const danmuCountBefore = danmuCookies.length;
  const swapBlocked = await daemon.hotSwapConnection({ reason: "test_blocked" });
  assert.equal(swapBlocked.ok, false);
  assert.match(swapBlocked.error, /ALLOW_ANONYMOUS_FALLBACK=false/);
  assert.equal(sockets.length, 2);
  assert.equal(danmuCookies.length, danmuCountBefore);

  // Drop both connections -> primary & secondary reconnects refuse anonymous mode
  sockets[0].dispatchEvent(new Event("error"));
  sockets[1].dispatchEvent(new Event("error"));
  await new Promise(setImmediate);
  assert.equal(daemon.recorder.activeGapReason, "ws_error");
  // Clear prior ws_error gap start so auth_required gap recording is verified directly too
  daemon.recorder.activeGapStartMs = null;
  daemon.recorder.activeGapReason = null;
  assert.equal(await daemon.connectOnce(), null);
  assert.equal(await daemon._connectSecondary(), null);
  assert.equal(sockets.length, 2, "Must open zero uid=0 sockets");
  assert.equal(danmuCookies.length, danmuCountBefore);
  assert.equal(daemon.recorder.activeGapReason, "auth_required");
  assert.equal(daemon._primaryReconnectMeta?.reason, "auth_required");
  assert.equal(daemon._primaryReconnectMeta?.isAuthBlocked, true);
  assert.equal(daemon._secondaryReconnectMeta?.isAuthBlocked, true);

  // Room poll recovery must NOT wake auth-blocked reconnect timers
  roomShouldFail = true;
  await assert.rejects(
    daemon.verifyAndPollRoom({ wakePrimaryOnRecovery: true, wakeSecondaryOnRecovery: true }),
    /fetch failed/
  );
  roomShouldFail = false;
  await daemon.verifyAndPollRoom({ wakePrimaryOnRecovery: true, wakeSecondaryOnRecovery: true });
  assert.equal(daemon._primaryReconnectMeta?.reason, "auth_required");

  // Reloading fresh valid credentials from disk immediately recovers primary WS with real uid
  navInvalid = false;
  infoInvalid = false;
  saveCredentialsAtomic(cfg.credentialsFile, {
    SESSDATA: "fresh_sess_recovered_999",
    bili_jct: "fresh_jct_recovered_999",
    DedeUserID: "88887777",
    buvid3: "fresh_buvid_recovered",
  });
  const reloadRes = await daemon.reloadCredentialsFromDisk("test_recover", { force: true });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(reloadRes.ok, true);
  assert.equal(sockets.length >= 3, true);
  const joinPkt = JSON.parse(sockets[2].sentPackets[0].subarray(16).toString("utf8"));
  assert.equal(joinPkt.uid, 88887777);
});

test("hotSwapConnection closes open recorder disconnect gap when recovering from total outage (P2-1)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-hotswap-gap-"));
  const sockets = [];
  let fakeNow = 1_796_648_701_000;
  const mock = createControllableBilibiliFetch();

  const daemon = new LiveCollectorDaemon({
    config: makeTempConfig(tmpDir, { POLL_INTERVAL_SEC: "120" }),
    fetchImpl: mock.fetchImpl,
    createWebSocket: (addr) => {
      const ws = new MockWebSocket(addr, sockets);
      const origSend = ws.send.bind(ws);
      ws.send = (data) => {
        origSend(data);
        const buf = Buffer.from(data);
        if (buf.readInt32BE(8) === 7) {
          queueMicrotask(() => ws.simulateBinaryFrame(8, 0, Buffer.from(JSON.stringify({ code: 0 }))));
        }
      };
      queueMicrotask(() => ws.simulateOpen());
      return ws;
    },
    nowFn: () => fakeNow,
    handoffOverlapMs: 5,
    logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await daemon.start();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(daemon.wsConnected, true);
  assert.equal(daemon.recorder.transportConnected, true);

  // Drop WS completely
  fakeNow += 5_000;
  sockets[0].dispatchEvent(new Event("error"));
  await new Promise(setImmediate);
  assert.equal(daemon.wsConnected, false);
  assert.equal(daemon.recorder.transportConnected, false);
  assert.equal(daemon.recorder.activeGapStartMs, fakeNow);

  // Recover via manual hotSwapConnection
  fakeNow += 8_000;
  const swapRes = await daemon.hotSwapConnection({ reason: "admin_reconnect" });
  assert.equal(swapRes.ok, true);
  assert.equal(daemon.wsConnected, true);
  assert.equal(daemon.wsDisconnectedSinceMs, null);
  assert.equal(daemon.recorder.transportConnected, true);
  assert.equal(daemon.recorder.activeGapStartMs, null);
  assert.equal(daemon.recorder.active.meta.gaps.length, 1);
  assert.equal(daemon.recorder.active.meta.gaps[0].duration_sec, 8);
  assert.equal(daemon.recorder.active.meta.connection_intervals.at(-1).disconnected_at_ms, null);
});

test("startup defers stale unsealed session recovery until first successful room poll (P2-2)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-defer-recov-"));
  const cfg = makeTempConfig(tmpDir, {
    AUTO_CONNECT: "true",
    GITHUB_PR_ENABLED: "true",
    GITHUB_UPSTREAM_REPO: "u/r",
    GITHUB_FORK_REPO: "u/r",
    GITHUB_TOKEN: "ghp_mock_token_12345",
    POLL_INTERVAL_SEC: "120",
  });

  // Seed an unsealed crashed session on disk
  const s1StartMs = Date.parse("2026-12-03T20:00:00+08:00");
  const preRec = new SessionRecorder({
    dataDir: cfg.dataDir,
    roomId: cfg.roomId,
    streamerUid: cfg.streamerUid,
    recorderId: cfg.recorderId,
    nowFn: () => s1StartMs,
  });
  await preRec.handleRoomInfo(
    { live_status: 1, live_time_sec: Math.floor(s1StartMs / 1000), title: "CrashedPrev" },
    s1StartMs
  );
  await preRec.shutdown({ sealOnExit: false });

  let roomPollAttempt = 0;
  let prCreates = 0;
  const sockets = [];
  const fetchImpl = async (url, init = {}) => {
    const s = String(url);
    const method = init.method || "GET";
    if (s.includes("/x/web-interface/nav")) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            isLogin: true,
            mid: 88887777,
            uname: "alt_user",
            wbi_img: { img_url: "", sub_url: "" },
          },
        }),
        { status: 200 }
      );
    }
    if (s.includes("/x/passport-login/web/cookie/info")) {
      return new Response(JSON.stringify({ code: 0, data: { refresh: false } }), { status: 200 });
    }
    if (s.includes("/room/v1/Room/get_info")) {
      roomPollAttempt += 1;
      if (roomPollAttempt <= 2) {
        throw new Error("initial room query timeout");
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            room_id: 1907445415,
            uid: 3707022289668908,
            live_status: 0,
            live_time: "0000-00-00 00:00:00",
            title: "Offline",
          },
        }),
        { status: 200 }
      );
    }
    if (s.startsWith("https://api.github.com/")) {
      if (s.includes("/git/ref/heads/main")) {
        return new Response(JSON.stringify({ object: { sha: "base_sha" } }), { status: 200 });
      }
      if (s.includes("/git/commits/base_sha")) {
        return new Response(JSON.stringify({ sha: "base_sha", tree: { sha: "base_tree" } }), { status: 200 });
      }
      if (s.includes("/git/ref/heads/capture")) {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }
      if (s.endsWith("/git/blobs") && method === "POST") {
        return new Response(JSON.stringify({ sha: `b_${Math.random().toString(16).slice(2, 8)}` }), { status: 201 });
      }
      if (s.endsWith("/git/trees") && method === "POST") {
        return new Response(JSON.stringify({ sha: "new_tree" }), { status: 201 });
      }
      if (s.endsWith("/git/commits") && method === "POST") {
        return new Response(JSON.stringify({ sha: "new_commit" }), { status: 201 });
      }
      if (s.endsWith("/git/refs") && method === "POST") {
        return new Response(JSON.stringify({ ref: "refs/heads/capture/x" }), { status: 201 });
      }
      if (s.includes("/pulls?") && method === "GET") {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (s.endsWith("/pulls") && method === "POST") {
        prCreates += 1;
        return new Response(JSON.stringify({ number: 77, html_url: "https://github.com/u/r/pull/77" }), { status: 201 });
      }
    }
    return new Response("{}", { status: 404 });
  };

  const daemon = new LiveCollectorDaemon({
    config: cfg,
    fetchImpl,
    createWebSocket: (addr) => new MockWebSocket(addr, sockets),
    nowFn: () => s1StartMs + 3600_000,
    logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Initial room probe & connectOnce poll fail -> startup continues and recovery stays pending
  await daemon.start();
  assert.equal(daemon._startupRecoveryPending, true);
  assert.equal(prCreates, 0);

  // Subsequent Room/get_info succeeds -> stale unsealed session is sealed and submitted to PR queue
  await daemon.verifyAndPollRoom();
  assert.equal(daemon._startupRecoveryPending, false);
  assert.equal(prCreates, 1);
  assert.equal(daemon.recorder.findSealedUnsubmittedSessions().length, 0);
});

test("WS_DUAL_ACTIVE schedules backoff recheck when host_list temporarily lacks an alternate node (P2-3)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-sec-recheck-"));
  const sockets = [];
  let danmuCalls = 0;

  const fetchImpl = async (url) => {
    const s = String(url);
    if (s.includes("/x/web-interface/nav")) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            isLogin: true,
            mid: 88887777,
            uname: "alt_user",
            wbi_img: {
              img_url: "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
              sub_url: "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
            },
          },
        }),
        { status: 200 }
      );
    }
    if (s.includes("/room/v1/Room/get_info")) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            room_id: 1907445415,
            uid: 3707022289668908,
            live_status: 1,
            live_time: "2026-12-07 21:05:01",
            title: "Dual Retry Test",
          },
        }),
        { status: 200 }
      );
    }
    if (s.includes("/getDanmuInfo")) {
      danmuCalls += 1;
      const hostList =
        danmuCalls === 1
          ? [{ host: "hw-sg-live-comet-01.chat.bilibili.com", wss_port: 443 }]
          : [
              { host: "hw-sg-live-comet-01.chat.bilibili.com", wss_port: 443 },
              { host: "broadcastlv.chat.bilibili.com", wss_port: 443 },
            ];
      return new Response(
        JSON.stringify({
          code: 0,
          data: { token: `key_${danmuCalls}`, host_list: hostList },
        }),
        { status: 200 }
      );
    }
    return new Response("{}", { status: 404 });
  };

  const daemon = new LiveCollectorDaemon({
    config: makeTempConfig(tmpDir, { WS_DUAL_ACTIVE: "true" }),
    fetchImpl,
    createWebSocket: (addr) => {
      const ws = new MockWebSocket(addr, sockets);
      const origSend = ws.send.bind(ws);
      ws.send = (data) => {
        origSend(data);
        const buf = Buffer.from(data);
        if (buf.readInt32BE(8) === 7) {
          queueMicrotask(() => ws.simulateBinaryFrame(8, 0, Buffer.from(JSON.stringify({ code: 0 }))));
        }
      };
      queueMicrotask(() => ws.simulateOpen());
      return ws;
    },
    noAlternateHostBaseDelayMs: 25,
    noAlternateHostMaxDelayMs: 100,
    logger: { info() {}, warn() {}, error() {} },
  });
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await daemon.credManager.init();
  await daemon.connectOnce();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sockets.length, 1);
  assert.equal(daemon.primaryConnected, true);
  assert.equal(daemon.secondaryConnected, false);
  assert.ok(daemon.secondaryReconnectTimer !== null);
  assert.equal(daemon._secondaryReconnectMeta?.reason, "no_alternate_host");

  // Wait for backoff recheck to discover the newly available alternate host without touching primary
  for (let i = 0; i < 40 && !daemon.secondaryConnected; i += 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(daemon.primaryConnected, true);
  assert.equal(daemon.secondaryConnected, true);
  assert.equal(sockets.length, 2);
  assert.notEqual(daemon.secondaryAddress, daemon.primaryAddress);
});
