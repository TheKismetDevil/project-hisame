import assert from "node:assert/strict";
import diagnosticsChannel from "node:diagnostics_channel";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadCollectorConfig } from "../src/config.mjs";
import { saveCredentialsAtomic } from "../src/credentials.mjs";
import { PROTOBUF_PARSERS } from "../src/events.mjs";
import { HostSelector, getHostCluster } from "../src/host-selector.mjs";
import { LiveCollectorDaemon } from "../src/main.mjs";
import { EventLoopObserver, UndiciWsDiagnostics, inspectBilibiliPacketHeader } from "../src/telemetry.mjs";

const COLLECTOR_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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
    this.simulateBinaryFrame(5, 0, Buffer.from(JSON.stringify(obj), "utf8"));
  }
}

function decodeWsPacketOp(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  return buf.readInt32BE(8);
}

function makeTempConfig(tmpDir, overrides = {}) {
  const credFile = path.join(tmpDir, "credentials", "credentials.json");
  saveCredentialsAtomic(credFile, {
    SESSDATA: "sess_token_hs_test_1234",
    bili_jct: "jct_csrf_hs_test_5678",
    DedeUserID: "88887777",
    buvid3: "buvid3_hs_test",
    ac_time_value: "ac_hs_test",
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
      WS_DIAGNOSTIC_LOG_SEC: "0",
      ...overrides,
    },
  });
}

function createMockBilibiliFetch(hostList, { liveStatus = 1, onDanmuInfo = null } = {}) {
  let danmuCount = 0;
  return {
    getDanmuCount: () => danmuCount,
    fetchImpl: async (url) => {
      const s = String(url);
      if (s.includes("/x/web-interface/nav")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              isLogin: true,
              mid: 88887777,
              uname: "TestUser",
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
        return new Response(JSON.stringify({ code: 0, data: { refresh: false } }), { status: 200 });
      }
      if (s.includes("/room/v1/Room/get_info")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              room_id: 1907445415,
              short_id: 0,
              uid: 3707022289668908,
              live_status: liveStatus,
              live_time: liveStatus === 1 ? "2026-12-04 17:01:32" : "0000-00-00 00:00:00",
              title: "Selector Telemetry Test Live",
              area_name: "虚拟日常",
              online: 300,
            },
          }),
          { status: 200 }
        );
      }
      if (s.includes("/xlive/web-room/v1/index/getDanmuInfo")) {
        danmuCount += 1;
        onDanmuInfo?.(danmuCount);
        const hosts = typeof hostList === "function" ? hostList(danmuCount) : hostList;
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              token: `tok_${danmuCount}`,
              host_list: hosts.map((h) => (typeof h === "string" ? { host: h, wss_port: 443 } : h)),
            },
          }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 404 });
    },
  };
}

function makeDanmuPayload({ tsMs, text, uid = 1001, uname = "UserA", ct = "" }) {
  return {
    cmd: "DANMU_MSG",
    info: [
      [0, 1, 25, 16777215, tsMs, 0, 0, "", 0, 0, 0, "", 0, "{}", "", { user: {}, extra: "{}" }, [1]],
      text,
      [uid, uname, 0, 0, 0, 10000, 1, ""],
      [],
      [20, 0, 0, 0, 0],
      [],
      0,
      0,
      null,
      { ts: Math.floor(tsMs / 1000), ct: ct || `ct_${tsMs}_${uid}` },
    ],
  };
}

function makeSendGiftV2Payload({ sec, uid = 2002, uname = "Gifter", pbToken = "pb_unique_gift_1" }) {
  const pbMsg = PROTOBUF_PARSERS.SendGiftV2.fromJSON({
    uid,
    uname,
    gift_item: [
      {
        gift_id: 32001,
        gift_name: "棉花糖",
        num: 1,
        total_coin: 1000,
        coin_type: "gold",
        timestamp: sec,
        action: "投喂",
      },
    ],
  });
  const encoded = Buffer.from(PROTOBUF_PARSERS.SendGiftV2.encode(pbMsg).finish()).toString("base64");
  return { cmd: "SEND_GIFT_V2", data: { pb: `${encoded}` }, _testMarker: pbToken };
}

test("HostSelector avoids lastAddress across shuffled lists, cools short-lived/zero-push hosts, recovers after 5m, and respects soft preferences", () => {
  let now = 1_700_000_000_000;
  const selector = new HostSelector({
    preferredHosts: ["hw-sg-live-comet-03", "broadcastlv"],
    avoidHosts: ["hw-sg-live-comet-01"],
    nowFn: () => now,
  });

  const c1 = "wss://hw-sg-live-comet-01.chat.bilibili.com:443/sub";
  const c2 = "wss://hw-sg-live-comet-02.chat.bilibili.com:443/sub";
  const c3 = "wss://hw-sg-live-comet-03.chat.bilibili.com:443/sub";
  const bcast = "wss://broadcastlv.chat.bilibili.com:443/sub";

  assert.equal(getHostCluster(c2), "hw-sg-live-comet");
  assert.equal(getHostCluster(bcast), "broadcastlv");

  // 1) Preferred host c3 comes first when healthy, and dual cluster exclusion skips c1..c3
  const initialRanked = selector.rankCandidates([c1, c2, c3, bcast]);
  assert.equal(initialRanked[0], c3);
  const dualRanked = selector.rankCandidates([c1, c2, c3, bcast], {
    excludeAddresses: [c3],
    preferDifferentClusterFrom: c3,
    strictExclude: true,
  });
  assert.equal(dualRanked[0], bcast);

  // 2) Short-lived 30s + 0 pushes on preferred c3 triggers 5m cooldown despite preferredHosts config
  selector.recordAttempt(c3, now);
  selector.recordWelcome(c3, { welcomeRttMs: 185, nowMs: now + 185 });
  selector.recordDisconnect(c3, {
    connectedMs: 30_400,
    welcomeReceived: true,
    decodedMsgsReceived: 0,
    reason: "ws_error",
    nowMs: now + 30_585,
  });
  now += 31_000;

  // Even when Bilibili puts c3 first in shuffled list, preferred c3 is bypassed while cooled, and broadcastlv ranks top among healthy
  const afterBadC3 = selector.rankCandidates([c3, c1, c2, bcast], { lastAddress: c3, nowMs: now });
  assert.equal(afterBadC3[0], bcast);
  assert.equal(afterBadC3[afterBadC3.length - 1], c3);

  // 3) Avoid lastAddress even if host_list shuffles broadcastlv to index 0 after a healthy 120s run
  selector.recordDisconnect(bcast, {
    connectedMs: 120_000,
    welcomeReceived: true,
    decodedMsgsReceived: 50,
    reason: "ws_error",
    nowMs: now,
  });
  const afterBcastDisconnect = selector.rankCandidates([bcast, c2, c1, c3], {
    lastAddress: bcast,
    nowMs: now,
  });
  // bcast moved after healthy c2 & non-avoided before avoided c1, and cooled c3 still last
  assert.equal(afterBcastDisconnect[0], c2);
  assert.notEqual(afterBcastDisconnect[0], bcast);

  // 4) Repeated short-lived failure escalates cooldown: 5m -> 15m -> 30m
  now += 310_000; // past 5m
  selector.recordDisconnect(c3, {
    connectedMs: 25_000,
    welcomeReceived: true,
    decodedMsgsReceived: 1,
    reason: "ws_error",
    nowMs: now,
  });
  let snap = selector.getSnapshot(now).find((h) => h.address === c3);
  assert.equal(snap.consecutive_bad, 2);
  assert.equal(snap.cooldown_remaining_ms, 900_000); // 15m

  now += 910_000; // cooldown expired, connect stays healthy for 6m -> clears bad count
  selector.recordDisconnect(c3, {
    connectedMs: 360_000,
    welcomeReceived: true,
    decodedMsgsReceived: 100,
    reason: "ws_closed",
    nowMs: now,
  });
  snap = selector.getSnapshot(now).find((h) => h.address === c3);
  assert.equal(snap.consecutive_bad, 0);
  assert.equal(snap.in_cooldown, false);
});

test("connectOnce and hotSwapConnection fast-fail over across host_list reusing the same token", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-failover-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const hosts = [
    "hw-sg-live-comet-01.chat.bilibili.com",
    "hw-sg-live-comet-02.chat.bilibili.com",
    "broadcastlv.chat.bilibili.com",
  ];
  const mockFetch = createMockBilibiliFetch(hosts);
  const sockets = [];
  const cfg = makeTempConfig(tmpDir, { WS_PREFERRED_HOSTS: "hw-sg-live-comet-01" });

  const daemon = new LiveCollectorDaemon({
    config: cfg,
    fetchImpl: mockFetch.fetchImpl,
    createWebSocket: (addr) => new MockWebSocket(addr, sockets),
    logger: { info() {}, warn() {}, error() {} },
    handoffOverlapMs: 5,
    liveAckTimeoutMs: 5000,
  });
  t.after(() => daemon.stop());

  await daemon.credManager.init();

  // 1) connectOnce picks comet-01 first -> fails pre-welcome -> fast failover to comet-02 with SAME token (1 getDanmuInfo call!)
  await daemon.connectOnce();
  assert.equal(mockFetch.getDanmuCount(), 1);
  assert.match(sockets[0].address, /hw-sg-live-comet-01/);
  sockets[0].dispatchEvent(new Event("error"));
  await new Promise((r) => setTimeout(r, 260));

  assert.equal(mockFetch.getDanmuCount(), 1, "Same token must be reused without extra getDanmuInfo HTTP call");
  assert.equal(sockets.length, 2);
  assert.match(sockets[1].address, /hw-sg-live-comet-02/);
  sockets[1].simulateOpen();
  sockets[1].simulateWelcome(0);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(daemon.wsConnected, true);

  // 2) hotSwapConnection fetches 1 getDanmuInfo, tries first candidate -> fails -> succeeds on second with SAME token
  const swapPromise = daemon.hotSwapConnection({ reason: "test_swap" });
  while (sockets.length < 3) await new Promise((r) => setTimeout(r, 5));
  assert.equal(mockFetch.getDanmuCount(), 2);
  sockets[2].dispatchEvent(new Event("error"));
  while (sockets.length < 4) await new Promise((r) => setTimeout(r, 5));
  assert.equal(mockFetch.getDanmuCount(), 2, "hotSwapConnection must reuse token across candidates");
  sockets[3].simulateOpen();
  sockets[3].simulateWelcome(0);
  const swapRes = await swapPromise;
  assert.equal(swapRes.ok, true);
});

test("microtask disconnect unification captures Undici socket_error, close_code 1006, frame/heartbeat RTT, EventLoop, and Flush telemetry", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-tel-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const headerJoin = inspectBilibiliPacketHeader(Buffer.alloc(16));
  assert.equal(headerJoin.valid, true);
  assert.equal(inspectBilibiliPacketHeader(Buffer.alloc(4)).valid, false);

  const mockFetch = createMockBilibiliFetch(["hw-sg-live-comet-02.chat.bilibili.com"]);
  const sockets = [];
  const warns = [];
  let fakeNow = 1_796_375_000_000;

  const daemon = new LiveCollectorDaemon({
    config: makeTempConfig(tmpDir),
    fetchImpl: mockFetch.fetchImpl,
    createWebSocket: (addr) => new MockWebSocket(addr, sockets),
    nowFn: () => fakeNow,
    logger: {
      info() {},
      error() {},
      warn(msg, extra) {
        warns.push({ msg, extra });
      },
    },
  });
  t.after(() => daemon.stop());

  await daemon.start();
  const ws = sockets[0];
  ws.simulateOpen();
  // Publish synthetic Undici open event on rawWs to verify local_port tracking
  diagnosticsChannel.channel("undici:websocket:open").publish({
    websocket: ws,
    address: { address: "127.0.0.1", port: 54321, family: "IPv4" },
  });

  fakeNow += 180;
  ws.simulateWelcome(0);
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(daemon.getHealthSnapshot().ws.local_port, 54321);
  assert.equal(daemon.getHealthSnapshot().ws.welcome_rtt_ms, 180);

  // Inbound heartbeat reply (110ms RTT) + DANMU_MSG (triggers SessionRecorder flush telemetry)
  fakeNow += 110;
  ws.simulateHeartbeatReply(321);
  await new Promise((r) => setTimeout(r, 15));
  fakeNow += 1000;
  ws.simulateJsonCmd(makeDanmuPayload({ tsMs: fakeNow, text: "telemetry hello" }));
  await new Promise((r) => setTimeout(r, 15));

  // Simulate Node 24 Undici failure: diagnostics_channel socket_error -> error -> close(1006, wasClean:false)
  fakeNow += 30_000;
  diagnosticsChannel
    .channel("undici:websocket:socket_error")
    .publish(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", syscall: "read" }));
  ws.dispatchEvent(Object.assign(new Event("error"), { error: new TypeError("") }));
  const closeEv = new Event("close");
  closeEv.code = 1006;
  closeEv.reason = "";
  closeEv.wasClean = false;
  ws.dispatchEvent(closeEv);
  await new Promise(setImmediate);

  assert.equal(warns.length, 2); // 1 TEST/LOCAL mode warning + 1 WS reconnect warning
  const reconnectWarns = warns.filter((w) => w.extra?.delay_ms !== undefined);
  assert.equal(reconnectWarns.length, 1);
  const details = reconnectWarns[0].extra;
  assert.equal(details.reason, "ws_error");
  assert.equal(details.close_code, 1006);
  assert.equal(details.was_clean, false);
  assert.match(details.transport_error, /ECONNRESET/);
  assert.equal(details.undici_socket_error?.code, "ECONNRESET");
  assert.equal(details.local_port, 54321);
  assert.equal(details.welcome_rtt_ms, 180);
  assert.equal(details.last_heartbeat_rtt_ms, 110);
  assert.ok(details.raw_frames_received >= 3);
  assert.equal(details.decoded_msgs_received, 1);
  assert.equal(details.business_events_received, 1);
  assert.ok(daemon.recorder.getIoStats().flush_count >= 1);
});

test("WS_DUAL_ACTIVE=true picks disjoint clusters, deduplicates skewed messages, maintains zero gaps on single socket drop, and stops cleanly", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-dual-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const hosts = [
    "hw-sg-live-comet-01.chat.bilibili.com",
    "hw-sg-live-comet-02.chat.bilibili.com",
    "broadcastlv.chat.bilibili.com",
  ];
  const mockFetch = createMockBilibiliFetch(hosts);
  const sockets = [];
  let fakeNow = 1_796_376_000_000;

  const cfg = makeTempConfig(tmpDir, {
    WS_DUAL_ACTIVE: "true",
    WS_DUAL_DEDUP_WINDOW_MS: "30000",
  });
  const daemon = new LiveCollectorDaemon({
    config: cfg,
    fetchImpl: mockFetch.fetchImpl,
    createWebSocket: (addr) => new MockWebSocket(addr, sockets),
    nowFn: () => fakeNow,
    logger: { info() {}, warn() {}, error() {} },
  });
  t.after(() => daemon.stop());

  await daemon.start();
  await new Promise((r) => setTimeout(r, 20));

  // Primary + Secondary launched with ONLY 1 getDanmuInfo call, across disjoint clusters
  assert.equal(mockFetch.getDanmuCount(), 1);
  assert.equal(sockets.length, 2);
  assert.equal(getHostCluster(sockets[0].address), "hw-sg-live-comet");
  assert.equal(getHostCluster(sockets[1].address), "broadcastlv");

  sockets[0].simulateOpen();
  sockets[0].simulateWelcome(0);
  sockets[1].simulateOpen();
  sockets[1].simulateWelcome(0);
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(daemon.primaryConnected, true);
  assert.equal(daemon.secondaryConnected, true);
  assert.equal(daemon.wsConnected, true);

  // Send same DANMU_MSG & SEND_GIFT_V2 skewed by 12s across sockets -> emitted EXACTLY ONCE each
  const dm1 = makeDanmuPayload({ tsMs: fakeNow, text: "dual hello", ct: "ct_dual_1" });
  const gift1 = makeSendGiftV2Payload({ sec: Math.floor(fakeNow / 1000) });
  sockets[0].simulateJsonCmd(dm1);
  sockets[1].simulateJsonCmd(gift1);

  fakeNow += 12_000;
  sockets[1].simulateJsonCmd(dm1);
  sockets[0].simulateJsonCmd(gift1);

  // Heartbeat on BOTH sockets while primary connected -> only 1 _HEARTBEAT recorded
  sockets[0].simulateHeartbeatReply(400);
  sockets[1].simulateHeartbeatReply(400);
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(daemon.recorder.active.meta.counts.dm, 1);
  assert.equal(daemon.recorder.active.meta.counts.gift, 1);
  // 1 dm + 1 gift + 1 heartbeat = 3 raw_events
  assert.equal(daemon.recorder.active.meta.counts.raw_events, 3);

  // Drop PRIMARY while SECONDARY stays up -> 0 session gaps! And Secondary heartbeat now takes over
  fakeNow += 30_000;
  sockets[0].dispatchEvent(new Event("error"));
  await new Promise(setImmediate);

  assert.equal(daemon.primaryConnected, false);
  assert.equal(daemon.secondaryConnected, true);
  assert.equal(daemon.wsConnected, true);
  assert.equal(daemon.recorder.active.meta.gaps.length, 0);

  sockets[1].simulateHeartbeatReply(405);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(daemon.recorder.active.meta.counts.raw_events, 4);

  // Now ALSO drop SECONDARY -> gap opens
  fakeNow += 5_000;
  sockets[1].dispatchEvent(new Event("error"));
  await new Promise(setImmediate);
  assert.equal(daemon.wsConnected, false);
  assert.equal(daemon.recorder.activeGapStartMs, fakeNow);

  // Reconnect closes gap cleanly
  fakeNow += 2_000;
  await daemon.connectOnce();
  while (sockets.length < 3) await new Promise((r) => setTimeout(r, 5));
  sockets[2].simulateOpen();
  sockets[2].simulateWelcome(0);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(daemon.recorder.active.meta.gaps.length, 1);
  assert.equal(daemon.recorder.active.meta.gaps[0].duration_sec, 2);

  // Also test stop() tears down diagnostics channels without error
  await daemon.stop();
  assert.equal(daemon.undiciDiag.started, false);
  assert.equal(daemon.eventLoopObserver.started, false);
});

test("scripts/watch-ws-tcp.sh uses Unix LF line endings, passes bash -n, and parses health.json + ss output cleanly", (t) => {
  const scriptPath = path.join(COLLECTOR_DIR, "scripts", "watch-ws-tcp.sh");
  const raw = fs.readFileSync(scriptPath, "utf8");
  assert.equal(raw.includes("\r"), false, "watch-ws-tcp.sh must use LF only (no CRLF)");
  assert.match(raw, /\/proc\/\$pid\/comm/);
  assert.match(raw, /\/proc\/\$pid\/ns\/net/);
  assert.match(raw, /NSpid:/);
  assert.doesNotMatch(raw, /\[\[ -d "\/proc\/\$TARGET_PID" \]\]/);
  const pullPs1 = fs.readFileSync(path.join(COLLECTOR_DIR, "pull.ps1"), "utf8");
  assert.doesNotMatch(pullPs1, /\$\{RemoteDataDir\.TrimEnd\(/);
  assert.match(pullPs1, /\$cleanRemoteDataDir\s*=/);
  // Verify every match(...) call in awk blocks has <= 2 arguments (mawk & gawk compatible)
  const matchCalls = raw.match(/\bmatch\s*\([^;\n]+/g) || [];
  assert.ok(matchCalls.length >= 5);
  for (const call of matchCalls) {
    // Strip regex literals /.../ so commas inside regexes like /users:\(\("[^"]+",pid=/ are ignored
    const cleaned = call.replace(/\/(?:\\.|[^\/\n])*\//g, "/REGEX/");
    const parenDepth1 = cleaned.slice(cleaned.indexOf("(") + 1);
    const commaCount = (parenDepth1.match(/,/g) || []).length;
    assert.ok(commaCount <= 1, `Expected <=2 args in awk match(): ${call}`);
  }

  const bashBin =
    process.platform === "win32" && fs.existsSync("C:\\Program Files\\Git\\bin\\bash.exe")
      ? "C:\\Program Files\\Git\\bin\\bash.exe"
      : process.platform !== "win32"
        ? "bash"
        : null;
  let canRunMsysTools = true;
  if (bashBin) {
    const bashCheck = spawnSync(bashBin, ["-n", scriptPath], { encoding: "utf8" });
    if (
      process.platform === "win32" &&
      bashCheck.status === 3221225794 &&
      String(bashCheck.stderr || "").includes("msys-2.0.dll")
    ) {
      canRunMsysTools = false;
    } else {
      assert.equal(bashCheck.status, 0, `bash -n failed: ${bashCheck.stderr}`);
    }
  }

  const awkBin =
    canRunMsysTools &&
    (process.platform === "win32" && fs.existsSync("C:\\Program Files\\Git\\usr\\bin\\awk.exe")
      ? "C:\\Program Files\\Git\\usr\\bin\\awk.exe"
      : process.platform !== "win32"
        ? "awk"
        : null);
  if (awkBin) {
    const tmpAwkDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-awk-test-"));
    t.after(() => fs.rmSync(tmpAwkDir, { recursive: true, force: true }));

    const healthAwkMatch = /read_health_meta\(\)[\s\S]*?parsed=\$\(awk '([\s\S]*?)' "\$HEALTH_FILE"/.exec(raw);
    assert.ok(healthAwkMatch, "Could not locate health.json awk block");
    const healthAwkPath = path.join(tmpAwkDir, "health.awk");
    fs.writeFileSync(healthAwkPath, healthAwkMatch[1], "utf8");
    const sampleHealth = JSON.stringify(
      {
        status: "ok",
        pid: 4242,
        ws: {
          dual_active: true,
          local_port: 51111,
          secondary: { local_port: 52222 },
        },
        diagnostics: {},
      },
      null,
      2
    );
    const hRes = spawnSync(awkBin, ["-f", healthAwkPath], { input: sampleHealth, encoding: "utf8" });
    assert.equal(hRes.status, 0, `health awk failed: ${hRes.stderr}`);
    assert.equal(hRes.stdout.trim(), "4242|51111|52222");

    const ssAwkMatch = /-v p2="\$SECONDARY_PORT" '([\s\S]*?)' >> "\$OUT_FILE"/.exec(raw);
    assert.ok(ssAwkMatch, "Could not locate ss awk block");
    const ssAwkPath = path.join(tmpAwkDir, "ss.awk");
    fs.writeFileSync(ssAwkPath, ssAwkMatch[1], "utf8");
    const sampleSs = [
      'ESTAB 0 0 10.0.0.5:51111 94.74.83.107:443 users:(("node",pid=4242,fd=24))',
      "\t cubic wscale:7,7 rto:388 rtt:182.5/12.4 ato:40 mss:1460 cwnd:10 bytes_sent:500 bytes_acked:500 bytes_received:9000 lastsnd:100 lastrcv:32000 retrans:1/3",
      'ESTAB 128 0 10.0.0.5:52222 106.13.254.104:443 users:(("node",pid=4242,fd=25))',
      "\t cubic rto:312 rtt:109.1/5.2 cwnd:10 lastsnd:50 lastrcv:120 bytes_acked:200 bytes_received:1500",
      'ESTAB 0 0 10.0.0.5:59999 1.2.3.4:443 users:(("nginx",pid=999,fd=10))',
      "\t cubic rto:204 rtt:5.0/1.0 cwnd:10",
    ].join("\n");
    const sRes = spawnSync(
      awkBin,
      [
        "-v", "ts=2026-12-04T15:40:00Z",
        "-v", "mode=host",
        "-v", "target_pid=4242",
        "-v", "p1=51111",
        "-v", "p2=52222",
        "-f", ssAwkPath,
      ],
      { input: sampleSs, encoding: "utf8" }
    );
    assert.equal(sRes.status, 0, `ss awk failed: ${sRes.stderr}`);
    const rows = sRes.stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    assert.equal(rows.length, 2, "Must filter out unrelated nginx process");
    assert.equal(rows[0].role, "primary");
    assert.equal(rows[0].local_port, 51111);
    assert.equal(rows[0].rtt_ms, 182.5);
    assert.equal(rows[0].lastrcv_ms, 32000);
    assert.equal(rows[0].retrans, "1/3");
    assert.equal(rows[0].retrans_cur, 1);
    assert.equal(rows[0].retrans_total, 3);
    assert.equal(rows[1].role, "secondary");
    assert.equal(rows[1].recv_q, 128);
    assert.equal(rows[1].retrans_total, 0);
  }
});

test("EventLoopObserver & UndiciWsDiagnostics clean lifecycle and Channel pub/sub", () => {
  const el = new EventLoopObserver({ resolutionMs: 20 });
  el.start();
  const initialPeek = el.peek();
  assert.ok("peak_max_ms" in initialPeek);
  el.stop();
  assert.equal(el.started, false);

  let fakeNow = 1000;
  const diag = new UndiciWsDiagnostics({ nowFn: () => fakeNow });
  diag.start();
  const fakeSock = {};
  diagnosticsChannel.channel("undici:websocket:open").publish({
    websocket: fakeSock,
    address: { address: "10.0.0.2", port: 44112, family: "IPv4" },
  });
  assert.deepEqual(diag.getLocalEndpoint(fakeSock), {
    local_address: "10.0.0.2",
    local_port: 44112,
    family: "IPv4",
  });
  diagnosticsChannel
    .channel("undici:websocket:socket_error")
    .publish(Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT", syscall: "connect" }));
  const consumed = diag.consumeRecentError(1500, 2500);
  assert.equal(consumed.code, "ETIMEDOUT");
  assert.equal(diag.consumeRecentError(1500, 2500), null);
  diag.stop();
});
