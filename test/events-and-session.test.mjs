import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { PROTOBUF_PARSERS, parseRawCommand } from "../src/events.mjs";
import { SessionRecorder, replaySessionRawFile } from "../src/session.mjs";

const BASE_TS_MS = Date.parse("2026-12-03T23:55:00+08:00");

function makeDanmuPayload({ tsMs, text, uid = 1001, uname = "UserA", anonUid = "", emote = "{}" }) {
  const uinfo = anonUid
    ? { base: { face: "http://i0.hdslb.com/a.jpg" }, anon: { type: 1, anon_uid: anonUid, masked: true } }
    : { base: { face: "http://i0.hdslb.com/a.jpg" } };
  return {
    cmd: "DANMU_MSG",
    info: [
      [0, 1, 25, 16777215, tsMs, 0, 0, "", 0, 0, 0, "", 0, emote, "", { user: uinfo, extra: "{}" }, [1]],
      text,
      [uid, uname, 0, 0, 0, 10000, 1, ""],
      [10, "水母", "主播", 1907445415],
      [20, 0, 0, 0, 0],
      [],
      0,
      0,
      null,
      { ts: Math.floor(tsMs / 1000), ct: `ct_${tsMs}` },
    ],
  };
}

test("parseRawCommand handles SEND_GIFT_V2 multi-item blindbox, empty placeholder, abnormal Date.now()*1000 timestamp, and V1/V2 toast", () => {
  const recvMs = BASE_TS_MS + 10_000;
  const recvSec = Math.floor(recvMs / 1000);

  // 1) Multi-item blindbox protobuf + item with falsy timestamp (triggers SDK Date.now()*1000 overflow!)
  const pbMsg = PROTOBUF_PARSERS.SendGiftV2.fromJSON({
    uid: 2002,
    uname: "GiftSender",
    blind_gift: {
      blind_gift_config_id: 99,
      from: 0,
      gift_action: "爆出",
      original_gift_id: 31001,
      original_gift_name: "心动盲盒",
      original_gift_price: 15000,
    },
    gift_item: [
      {
        gift_id: 32001,
        gift_name: "棉花糖",
        num: 2,
        total_coin: 18000, // 18.0 CNY total for 2 items (NEVER multiply by num!)
        coin_type: "gold",
        timestamp: recvSec,
        action: "投喂",
        gift_tip_price: 20000,
      },
      {
        gift_id: 32002,
        gift_name: "应援棒",
        num: 1,
        total_coin: 500,
        coin_type: "silver",
        timestamp: 0, // falsy timestamp causes SDK parseSendGiftV2 to emit Date.now() * 1000!
        action: "投喂",
      },
    ],
    sender_uinfo: {
      uid: 2002,
      base: { name: "GiftSender", face: "https://i0.hdslb.com/g.jpg" },
    },
  });
  const pbBase64 = Buffer.from(PROTOBUF_PARSERS.SendGiftV2.encode(pbMsg).finish()).toString("base64");
  const giftRes = parseRawCommand(
    { cmd: "SEND_GIFT_V2", data: { pb: pbBase64 } },
    { roomId: 1907445415, streamerUid: "3707022289668908", rawSeq: 1, recvTsMs: recvMs }
  );
  assert.equal(giftRes.events.length, 2);
  assert.equal(giftRes.events[0].sub_idx, 0);
  assert.equal(giftRes.events[0].giftAmount, 2);
  assert.equal(giftRes.events[0].paid_cny, 18); // NOT 36!
  assert.equal(giftRes.events[0].time_quality, "source");

  assert.equal(giftRes.events[1].sub_idx, 1);
  assert.equal(giftRes.events[1].coinType, "silver");
  assert.equal(giftRes.events[1].paid_cny, 0);
  assert.equal(giftRes.events[1].time_quality, "recv_fallback");
  assert.equal(giftRes.events[1].ts_ms, recvMs);

  // 2) Empty SEND_GIFT_V2 placeholder filtered out completely
  const emptyPb = Buffer.from(
    PROTOBUF_PARSERS.SendGiftV2.encode(
      PROTOBUF_PARSERS.SendGiftV2.fromJSON({ uid: 2002, uname: "GiftSender", gift_item: [] })
    ).finish()
  ).toString("base64");
  const emptyRes = parseRawCommand(
    { cmd: "SEND_GIFT_V2", data: { pb: emptyPb } },
    { roomId: 1907445415, rawSeq: 2, recvTsMs: recvMs }
  );
  assert.equal(emptyRes.events.length, 0);

  // 3) USER_TOAST_MSG_V2 paid guard vs bonus free toast
  const guardPaid = parseRawCommand(
    {
      cmd: "USER_TOAST_MSG_V2",
      data: {
        sender_uinfo: { uid: 3003, base: { name: "CaptainFan", face: "" } },
        guard_info: { guard_level: 3, role_name: "舰长", start_time: recvSec, room_guard_count: 15 },
        gift_info: { gift_id: 10003 },
        pay_info: { price: 138000, num: 1, unit: "月" },
        option: { color: "#00D1F1", is_group: 0 },
        toast_msg: "开通了舰长",
        effect_info: { room_effect_id: 1 },
      },
    },
    { roomId: 1907445415, rawSeq: 3, recvTsMs: recvMs }
  );
  assert.equal(guardPaid.events[0].paid_cny, 138);
  assert.equal(guardPaid.events[0].is_bonus_or_free, false);

  const guardBonus = parseRawCommand(
    {
      cmd: "USER_TOAST_MSG",
      data: {
        uid: 3004,
        username: "BonusFan",
        start_time: recvSec,
        toast_msg: "获赠了8天舰长",
        price: 0,
        gift_id: 10003,
        color: "#00D1F1",
        guard_level: 3,
        num: 1,
        unit: "*8天",
        role_name: "舰长",
        target_guard_count: 16,
        room_effect_id: 0,
      },
    },
    { roomId: 1907445415, rawSeq: 4, recvTsMs: recvMs }
  );
  assert.equal(guardBonus.events[0].paid_cny, 0);
  assert.equal(guardBonus.events[0].is_bonus_or_free, true);
  assert.equal(guardBonus.events[0].toastAmountUnit, "*8天");
});

test("SessionRecorder handles already-live startup, midnight rollover, duplicate LIVE, ROOM_CHANGE, rebroadcast ignore, crash tail recovery, and replay determinism", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-sess-test-"));
  try {
    let clockMs = BASE_TS_MS;
    const nowFn = () => clockMs;
    const dataDir = path.join(tmpDir, "data");

    const rec = new SessionRecorder({
      dataDir,
      roomId: 1907445415,
      streamerUid: "3707022289668908",
      recorderId: "vps-main",
      authMode: "cookie",
      preparingGraceMs: 0,
      nowFn,
    });

    // Rebroadcast (live_status === 2) must never create a session
    await rec.handleRoomInfo({ room_id: 1907445415, uid: "3707022289668908", live_status: 2, title: "轮播" });
    assert.equal(rec.state, "IDLE");

    // Already-live startup at 23:55 CST
    const liveTimeSec = Math.floor(BASE_TS_MS / 1000);
    await rec.handleRoomInfo({
      room_id: 1907445415,
      uid: "3707022289668908",
      live_status: 1,
      live_time_sec: liveTimeSec,
      title: "Midnight Talk",
      area_name: "虚拟主播",
    });
    assert.equal(rec.state, "LIVE");
    const firstSessionDir = rec.active.sessionDir;
    assert.equal(path.basename(firstSessionDir), "20261203-2355");

    // Duplicate LIVE frame must NOT split session
    rec.handleRawCommand("LIVE", { cmd: "LIVE", live_time: liveTimeSec }, BASE_TS_MS + 1000);
    rec.handleRawCommand("LIVE", { cmd: "LIVE" }, BASE_TS_MS + 2000);
    assert.equal(rec.active.sessionDir, firstSessionDir);

    // Advance past midnight CST (00:05 next day) + title change + messages + metrics
    clockMs = BASE_TS_MS + 10 * 60 * 1000;
    rec.handleRawCommand("ROOM_CHANGE", { cmd: "ROOM_CHANGE", data: { title: "Midnight Singing", area_name: "唱见" } }, clockMs);
    rec.handleRawCommand(
      "DANMU_MSG",
      makeDanmuPayload({ tsMs: clockMs + 500, text: "hello", uid: 44444, uname: "IdentifiedFan" }),
      clockMs + 500
    );
    rec.handleRawCommand(
      "DANMU_MSG",
      makeDanmuPayload({ tsMs: clockMs + 1000, text: "anon hi", uid: 0, uname: "An***n", anonUid: "RA_xyz" }),
      clockMs + 1000
    );
    rec.handleRawCommand("WATCHED_CHANGE", { cmd: "WATCHED_CHANGE", data: { num: 320 } }, clockMs + 1500);
    rec.handleRawCommand(
      "ONLINE_RANK_COUNT",
      { cmd: "ONLINE_RANK_COUNT", data: { count: 12, online_count: 85 } },
      clockMs + 1600
    );
    rec.recordHeartbeat(88, clockMs + 1700);
    // Still inside the same stream session despite crossing midnight!
    assert.equal(rec.active.sessionDir, firstSessionDir);
    assert.deepEqual(rec.active.meta.title_history, ["Midnight Talk", "Midnight Singing"]);
    assert.equal(rec.active.meta.identity_stats.identified, 1);
    assert.equal(rec.active.meta.identity_stats.anon, 1);
    assert.equal(rec.active.meta.identity_stats.DedeUserID, undefined);

    // Shutdown WITHOUT sealing, then append a corrupt partial trailing line to simulate crash
    await rec.shutdown({ sealOnExit: false });
    const rawPath = path.join(firstSessionDir, "raw_events.jsonl");
    const preCrashBytes = fs.statSync(rawPath).size;
    fs.appendFileSync(rawPath, '{"seq":99,"truncated":');

    // Restart SessionRecorder -> recovers corrupt tail, resumes exact session dir!
    const rec2 = new SessionRecorder({
      dataDir,
      roomId: 1907445415,
      streamerUid: "3707022289668908",
      recorderId: "vps-main",
      authMode: "cookie",
      preparingGraceMs: 0,
      nowFn,
    });
    await rec2.handleRoomInfo({
      room_id: 1907445415,
      uid: "3707022289668908",
      live_status: 1,
      live_time_sec: liveTimeSec,
      title: "Midnight Singing",
    });
    assert.equal(rec2.active.sessionDir, firstSessionDir);
    assert.equal(fs.statSync(rawPath).size, preCrashBytes);
    assert.equal(fs.existsSync(`${rawPath}.corrupt-tail.bin`), true);

    // Move to next minute and seal
    clockMs += 65_000;
    const sealedRes = await rec2.sealSession({ endMs: clockMs, reason: "room_offline" });
    assert.equal(sealedRes.meta.sealed, true);
    assert.equal(fs.existsSync(path.join(firstSessionDir, "laplace_events.jsonl.gz")), true);
    assert.equal(fs.existsSync(path.join(firstSessionDir, "online_series.jsonl.gz")), true);

    const gzLapText = zlib
      .gunzipSync(fs.readFileSync(path.join(firstSessionDir, "laplace_events.jsonl.gz")))
      .toString("utf8");
    const gzOnlText = zlib
      .gunzipSync(fs.readFileSync(path.join(firstSessionDir, "online_series.jsonl.gz")))
      .toString("utf8");
    const replayed = replaySessionRawFile(firstSessionDir, { writeFiles: false });
    assert.equal(
      gzLapText.trim(),
      replayed.laplaceEvents.map((e) => JSON.stringify(e)).join("\n")
    );
    assert.equal(
      gzOnlText.trim(),
      replayed.onlineSeries.map((e) => JSON.stringify(e)).join("\n")
    );
    assert.equal(replayed.onlineSeries[0].heartbeat_max, 88);

    // Same-minute collision for a new separate session yields YYYYMMDD-HHMM-2
    clockMs = BASE_TS_MS + 20_000;
    await rec2.handleRoomInfo({
      room_id: 1907445415,
      uid: "3707022289668908",
      live_status: 1,
      live_time_sec: Math.floor((BASE_TS_MS + 20_000) / 1000),
      title: "Second Short Stream",
    });
    assert.equal(path.basename(rec2.active.sessionDir), "20261203-2355-2");
    await rec2.sealSession({ endMs: clockMs + 5000, reason: "end" });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SessionRecorder replaces Live_<roomId> placeholder when first real room title arrives", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-title-fix-"));
  try {
    let clockMs = BASE_TS_MS;
    const rec = new SessionRecorder({
      dataDir: tmpDir,
      roomId: 1907445415,
      streamerUid: "3707022289668908",
      recorderId: "vps-main",
      endGraceSec: 0,
      nowFn: () => clockMs,
    });

    // WS LIVE event arrives first with no title -> seeds Live_1907445415 placeholder
    rec.handleRawCommand("LIVE", { cmd: "LIVE", live_time: Math.floor(BASE_TS_MS / 1000) }, clockMs);
    assert.deepEqual(rec.active.meta.title_history, ["Live_1907445415"]);

    // 12s later Room/get_info delivers actual stream title -> replaces placeholder in-place
    clockMs += 12_000;
    await rec.handleRoomInfo(
      {
        room_id: 1907445415,
        uid: "3707022289668908",
        live_status: 1,
        live_time_sec: Math.floor(BASE_TS_MS / 1000),
        title: "Real First Title",
        area_name: "虚拟日常",
      },
      clockMs
    );
    assert.equal(rec.active.meta.title, "Real First Title");
    assert.deepEqual(rec.active.meta.title_history, ["Real First Title"]);
    assert.equal(rec.active.meta.title_timeline.length, 1);
    assert.equal(rec.active.meta.title_timeline[0].title, "Real First Title");

    // Genuine mid-stream ROOM_CHANGE appends normally
    clockMs += 60_000;
    rec.handleRawCommand("ROOM_CHANGE", { cmd: "ROOM_CHANGE", data: { title: "Second Real Title", area_name: "唱见" } }, clockMs);
    const sealed = await rec.sealSession({ endMs: clockMs + 5000, reason: "room_offline" });
    assert.deepEqual(sealed.meta.title_history, ["Real First Title", "Second Real Title"]);
    assert.equal(sealed.meta.title_timeline.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
