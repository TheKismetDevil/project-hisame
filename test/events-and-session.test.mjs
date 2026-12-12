import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { PROTOBUF_PARSERS, parseRawCommand } from "../src/events.mjs";
import { SessionRecorder, isSameOfficialLiveStream, replaySessionRawFile } from "../src/session.mjs";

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

test("SessionRecorder backfills missing derived laplace and online rows from raw_events.jsonl on recovery and seal (P1-1)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-p1-1-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const baseMs = Date.parse("2026-12-03T20:00:00+08:00");
  const liveSec = Math.floor(baseMs / 1000);

  // Case A: crash between raw_events.jsonl write and laplace_events.jsonl write -> recoverStaleUnsealedSessions
  const dataDirA = path.join(tmpDir, "dataA");
  const recA = new SessionRecorder({
    dataDir: dataDirA,
    roomId: 1907445415,
    streamerUid: "3707022289668908",
    recorderId: "vps-main",
    endGraceSec: 0,
    nowFn: () => baseMs,
  });
  await recA.handleRoomInfo({ live_status: 1, live_time_sec: liveSec, title: "CrashP1" }, baseMs);
  const pbMsg = PROTOBUF_PARSERS.SendGiftV2.fromJSON({
    uid: 2002,
    uname: "GiftSender",
    gift_item: [
      { gift_id: 32001, gift_name: "棉花糖", num: 1, total_coin: 10000, coin_type: "gold", timestamp: liveSec + 5 },
      { gift_id: 32002, gift_name: "小花", num: 1, total_coin: 1000, coin_type: "gold", timestamp: liveSec + 5 },
    ],
  });
  const pbB64 = Buffer.from(PROTOBUF_PARSERS.SendGiftV2.encode(pbMsg).finish()).toString("base64");
  recA.handleRawCommand("SEND_GIFT_V2", { cmd: "SEND_GIFT_V2", data: { pb: pbB64 } }, baseMs + 5000);
  recA.handleRawCommand(
    "DANMU_MSG",
    makeDanmuPayload({ tsMs: baseMs + 6000, text: "missing derived dm", uid: 4242, uname: "Viewer42" }),
    baseMs + 6000
  );
  recA.handleRawCommand("WATCHED_CHANGE", { cmd: "WATCHED_CHANGE", data: { num: 555 } }, baseMs + 7000);
  const sessDirA = recA.active.sessionDir;
  await recA.shutdown({ sealOnExit: false });

  // Simulate partial derived loss: keep ONLY sub_idx=0 of seq=1 in laplace_events.jsonl, and clear online_series.jsonl
  const lapPathA = path.join(sessDirA, "laplace_events.jsonl");
  const firstLapLine = fs.readFileSync(lapPathA, "utf8").split(/\r?\n/).filter(Boolean)[0];
  fs.writeFileSync(lapPathA, `${firstLapLine}\n`, "utf8");
  fs.writeFileSync(path.join(sessDirA, "online_series.jsonl"), "", "utf8");

  const recA2 = new SessionRecorder({
    dataDir: dataDirA,
    roomId: 1907445415,
    streamerUid: "3707022289668908",
    recorderId: "vps-main",
    endGraceSec: 0,
    nowFn: () => baseMs + 3600_000,
  });
  const sealedA = await recA2.recoverStaleUnsealedSessions({ live_status: 0 }, baseMs + 3600_000);
  assert.equal(sealedA.length, 1);
  assert.equal(sealedA[0].meta.counts.laplace_events, 3);
  assert.equal(sealedA[0].meta.counts.gift, 2);
  assert.equal(sealedA[0].meta.counts.dm, 1);
  const gzLapA = zlib
    .gunzipSync(fs.readFileSync(path.join(sessDirA, "laplace_events.jsonl.gz")))
    .toString("utf8")
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    gzLapA.map((e) => [e.raw_seq, e.sub_idx]),
    [
      [1, 0],
      [1, 1],
      [2, 0],
    ]
  );
  const replayedA = replaySessionRawFile(sessDirA, { writeFiles: false });
  assert.deepEqual(
    gzLapA,
    replayedA.laplaceEvents.map((e) => JSON.parse(JSON.stringify(e)))
  );
  const gzOnlA = zlib
    .gunzipSync(fs.readFileSync(path.join(sessDirA, "online_series.jsonl.gz")))
    .toString("utf8")
    .trim();
  assert.equal(gzOnlA, replayedA.onlineSeries.map((e) => JSON.stringify(e)).join("\n"));

  // Case B: crash with 1 raw danmu and 0 laplace rows, then resume same stream and seal
  const dataDirB = path.join(tmpDir, "dataB");
  const recB = new SessionRecorder({
    dataDir: dataDirB,
    roomId: 1907445415,
    streamerUid: "3707022289668908",
    recorderId: "vps-main",
    endGraceSec: 0,
    nowFn: () => baseMs,
  });
  await recB.handleRoomInfo({ live_status: 1, live_time_sec: liveSec, title: "ResumeBackfill" }, baseMs);
  recB.handleRawCommand(
    "DANMU_MSG",
    makeDanmuPayload({ tsMs: baseMs + 5000, text: "lost before laplace", uid: 7777, uname: "FanB" }),
    baseMs + 5000
  );
  const sessDirB = recB.active.sessionDir;
  await recB.shutdown({ sealOnExit: false });
  fs.writeFileSync(path.join(sessDirB, "laplace_events.jsonl"), "", "utf8");

  const recB2 = new SessionRecorder({
    dataDir: dataDirB,
    roomId: 1907445415,
    streamerUid: "3707022289668908",
    recorderId: "vps-main",
    endGraceSec: 0,
    nowFn: () => baseMs + 20_000,
  });
  await recB2.handleRoomInfo({ live_status: 1, live_time_sec: liveSec, title: "ResumeBackfill" }, baseMs + 20_000);
  assert.equal(recB2.active.meta.counts.dm, 1);
  const sealedB = await recB2.sealSession({ endMs: baseMs + 60_000, reason: "room_offline" });
  assert.equal(sealedB.meta.counts.dm, 1);
  const gzLapB = zlib
    .gunzipSync(fs.readFileSync(path.join(sessDirB, "laplace_events.jsonl.gz")))
    .toString("utf8")
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.equal(gzLapB.length, 1);
  assert.equal(gzLapB[0].message, "lost before laplace");
});

test("SessionRecorder stages events during PREPARING confirmation and attributes by stop time or flushes on false alarm (P1-2)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-p1-2-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const baseMs = Date.parse("2026-12-03T21:00:00+08:00");
  let clock = baseMs;

  const rec = new SessionRecorder({
    dataDir: path.join(tmpDir, "data"),
    roomId: 1907445415,
    streamerUid: "3707022289668908",
    recorderId: "vps-main",
    preparingGraceMs: 30_000,
    endGraceSec: 600,
    nowFn: () => clock,
  });
  t.after(() => rec.shutdown());

  const s1Sec = Math.floor(baseMs / 1000);
  await rec.handleRoomInfo({ live_status: 1, live_time_sec: s1Sec, title: "PrepTest" }, clock);

  clock = baseMs + 60_000;
  const prepMs = clock;
  rec.handleRawCommand("PREPARING", { cmd: "PREPARING", round: 1 }, prepMs, {
    onRequestRoomCheck: () => {},
  });

  // 10s after PREPARING while awaiting Room/get_info confirmation:
  // - delayed chat from 500ms BEFORE PREPARING
  // - 138 CNY guard AFTER PREPARING
  // - post-PREPARING chat AFTER PREPARING
  clock = prepMs + 10_000;
  rec.handleRawCommand(
    "DANMU_MSG",
    makeDanmuPayload({ tsMs: prepMs - 500, text: "delayed pre-preparing chat", uid: 1111, uname: "Fan1" }),
    clock
  );
  rec.handleRawCommand(
    "USER_TOAST_MSG_V2",
    {
      cmd: "USER_TOAST_MSG_V2",
      data: {
        sender_uinfo: { uid: 3003, base: { name: "CaptainFan", face: "" } },
        guard_info: { guard_level: 3, role_name: "舰长", start_time: Math.floor(clock / 1000), room_guard_count: 15 },
        gift_info: { gift_id: 10003 },
        pay_info: { price: 138000, num: 1, unit: "月" },
        option: { color: "#00D1F1", is_group: 0 },
        toast_msg: "开通了舰长",
        effect_info: { room_effect_id: 1 },
      },
    },
    clock
  );
  rec.handleRawCommand(
    "DANMU_MSG",
    makeDanmuPayload({ tsMs: prepMs + 11_000, text: "post-preparing chat", uid: 2222, uname: "Fan2" }),
    prepMs + 11_000
  );
  assert.equal(rec.getPendingOfflinePaidCount(), 1);

  // Room/get_info confirms offline
  clock = prepMs + 15_000;
  await rec.handleRoomInfo({ live_status: 0 }, clock);
  assert.equal(rec.state, "ENDING_GRACE");
  assert.equal(rec.active.meta.end_time_quality, "exact_preparing");

  const s1Res = await rec.sealSession({ endMs: prepMs, reason: "grace_expired_room_offline" });
  const s1Events = zlib
    .gunzipSync(fs.readFileSync(path.join(s1Res.sessionDir, "laplace_events.jsonl.gz")))
    .toString("utf8")
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));

  assert.equal(s1Events.some((e) => e.message === "delayed pre-preparing chat" && e.offline_margin === null), true);
  assert.equal(s1Events.some((e) => e.message === "post-preparing chat" && e.offline_margin === "post_stream"), true);
  assert.equal(s1Events.some((e) => e.kind === "guard"), false, "138 CNY guard after PREPARING must NOT belong to S1");
  assert.equal(rec.getPendingOfflinePaidCount(), 1);

  // Next stream claims the 138 CNY guard as offline_paid
  clock = prepMs + 900_000;
  await rec.handleRoomInfo({ live_status: 1, live_time_sec: Math.floor(clock / 1000), title: "NextStream" }, clock);
  const s2Res = await rec.sealSession({ endMs: clock + 120_000, reason: "room_offline" });
  const s2Events = zlib
    .gunzipSync(fs.readFileSync(path.join(s2Res.sessionDir, "laplace_events.jsonl.gz")))
    .toString("utf8")
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.equal(
    s2Events.some((e) => e.kind === "guard" && e.paid_cny === 138 && e.offline_margin === "offline_paid"),
    true
  );

  // False-alarm PREPARING -> Room/get_info confirms same live stream -> staged events flushed as live!
  const recFalse = new SessionRecorder({
    dataDir: path.join(tmpDir, "dataFalse"),
    roomId: 1907445415,
    streamerUid: "3707022289668908",
    recorderId: "vps-main",
    preparingGraceMs: 30_000,
    endGraceSec: 0,
    nowFn: () => clock,
  });
  t.after(() => recFalse.shutdown());
  const fSec = Math.floor(clock / 1000);
  await recFalse.handleRoomInfo({ live_status: 1, live_time_sec: fSec, title: "Initial" }, clock);
  clock += 30_000;
  recFalse.handleRawCommand("PREPARING", { cmd: "PREPARING", round: 1 }, clock, {
    onRequestRoomCheck: () => {},
  });
  clock += 5_000;
  recFalse.handleRawCommand("ROOM_CHANGE", { cmd: "ROOM_CHANGE", data: { title: "Flushed Title" } }, clock);
  recFalse.handleRawCommand(
    "DANMU_MSG",
    makeDanmuPayload({ tsMs: clock, text: "staged live dm", uid: 3333, uname: "Fan3" }),
    clock
  );
  recFalse.recordHeartbeat(99, clock);
  clock += 5_000;
  await recFalse.handleRoomInfo({ live_status: 1, live_time_sec: fSec, title: "Flushed Title" }, clock);
  assert.equal(recFalse.active.meta.title, "Flushed Title");
  assert.equal(recFalse.active.meta.counts.dm, 1);
  const fSealed = await recFalse.sealSession({ endMs: clock + 60_000, reason: "room_offline" });
  const fEvents = zlib
    .gunzipSync(fs.readFileSync(path.join(fSealed.sessionDir, "laplace_events.jsonl.gz")))
    .toString("utf8")
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.equal(fEvents.length, 1);
  assert.equal(fEvents[0].offline_margin, null);
  const fReplayed = replaySessionRawFile(fSealed.sessionDir, { writeFiles: false });
  assert.equal(fReplayed.onlineSeries.some((b) => b.heartbeat_max === 99), true);
});

test("SessionRecorder strictly splits streams with distinct official live_time_sec <= 180s apart across all entrypoints (P1-3)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-p1-3-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const baseMs = Date.parse("2026-12-03T22:00:00+08:00");
  const s1Sec = Math.floor(baseMs / 1000);
  const s2Sec = s1Sec + 120; // 60s stream + 60s offline = 120s apart (<= 180s!)
  const s3Sec = s2Sec + 150;

  assert.equal(isSameOfficialLiveStream(s1Sec, s1Sec), true);
  assert.equal(isSameOfficialLiveStream(s1Sec, s2Sec), false);
  assert.equal(isSameOfficialLiveStream(s1Sec, null), null);

  let clock = baseMs;
  const rec = new SessionRecorder({
    dataDir: path.join(tmpDir, "data1"),
    roomId: 1907445415,
    streamerUid: "3707022289668908",
    recorderId: "vps-main",
    preparingGraceMs: 0,
    endGraceSec: 600,
    nowFn: () => clock,
  });
  t.after(() => rec.shutdown());

  // 1) handleRoomInfo split during ENDING_GRACE
  await rec.handleRoomInfo({ live_status: 1, live_time_sec: s1Sec, title: "S1" }, clock);
  const dir1 = rec.active.sessionDir;
  clock = baseMs + 60_000;
  await rec.handleRoomInfo({ live_status: 0 }, clock);
  assert.equal(rec.state, "ENDING_GRACE");
  clock = baseMs + 125_000;
  await rec.handleRoomInfo({ live_status: 1, live_time_sec: s2Sec, title: "S2" }, clock);
  assert.equal(rec.state, "LIVE");
  assert.notEqual(rec.active.sessionDir, dir1);
  assert.equal(rec.active.meta.live_time_sec, s2Sec);

  // 2) handleRoomInfo split directly while LIVE
  clock = baseMs + 275_000;
  await rec.handleRoomInfo({ live_status: 1, live_time_sec: s3Sec, title: "S3" }, clock);
  assert.equal(rec.active.meta.live_time_sec, s3Sec);

  // 3) WS LIVE command split while LIVE (no onRequestRoomCheck)
  const s4Sec = s3Sec + 90;
  clock = baseMs + 370_000;
  rec.handleRawCommand("LIVE", { cmd: "LIVE", live_time: s4Sec }, clock);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(rec.active.meta.live_time_sec, s4Sec);
  await rec.shutdown({ sealOnExit: false });

  // 4) _findResumableSession & recoverStaleUnsealedSessions never merge 120s-apart official streams
  const s5Sec = s4Sec + 120;
  assert.equal(rec._findResumableSession(s5Sec, s5Sec * 1000), null);
  const rec2 = new SessionRecorder({
    dataDir: path.join(tmpDir, "data1"),
    roomId: 1907445415,
    streamerUid: "3707022289668908",
    recorderId: "vps-main",
    endGraceSec: 0,
    nowFn: () => s5Sec * 1000 + 5000,
  });
  const recovered = await rec2.recoverStaleUnsealedSessions(
    { live_status: 1, live_time_sec: s5Sec, title: "S5" },
    s5Sec * 1000 + 5000
  );
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].meta.live_time_sec, s4Sec);
  assert.equal(recovered[0].meta.sealed, true);
});
