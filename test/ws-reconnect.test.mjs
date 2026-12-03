import assert from "node:assert/strict";
import test from "node:test";
import { loadCollectorConfig } from "../src/config.mjs";
import { saveCredentialsAtomic } from "../src/credentials.mjs";
import { LiveCollectorDaemon, ManagedKeepLiveWS } from "../src/main.mjs";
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
