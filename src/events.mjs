import {
  isAnonUid,
  parseDanmuMsg,
  parseLiveEnd,
  parseLiveStart,
  parseOnlineUpdate,
  parseRoomNameUpdate,
  parseSendGift,
  parseSendGiftV2,
  parseSuperChat,
  parseUserToastMsg,
  parseUserToastMsgV2,
  parseWatchedUpdate,
} from "@laplace.live/chat-sdk";
import { SendGiftV2, UInfoAnon } from "@laplace.live/chat-sdk/protobuf";
import { parseLiveTimeCstToSec } from "./bilibili.mjs";

export const SDK_VERSION = "1.0.1";
export const WS_VERSION = "8.2.0";
export const PROTOBUF_PARSERS = { SendGiftV2, UInfoAnon };

const THIRTY_DAYS_MS = 30 * 86400 * 1000;

export function normalizeTimestampMs(rawTsMs, recvTsMs) {
  const recv = Number.isFinite(recvTsMs) && recvTsMs > 0 ? Math.round(recvTsMs) : Date.now();
  const raw = Number(rawTsMs);
  if (!Number.isFinite(raw) || raw <= 0 || raw < 1e11 || raw >= 1e14) {
    return {
      ts_ms: recv,
      raw_ts_ms: Number.isFinite(raw) ? raw : null,
      time_quality: "recv_fallback",
    };
  }
  if (Math.abs(raw - recv) > THIRTY_DAYS_MS) {
    return {
      ts_ms: recv,
      raw_ts_ms: raw,
      time_quality: "recv_fallback",
    };
  }
  return {
    ts_ms: Math.round(raw),
    raw_ts_ms: Math.round(raw),
    time_quality: "source",
  };
}

function classifyIdentity(rawUid) {
  const uidNum = typeof rawUid === "number" && Number.isFinite(rawUid) ? rawUid : 0;
  const anon = uidNum <= 0 || isAnonUid(uidNum);
  return {
    uid: uidNum,
    is_anon: anon,
  };
}

function isEmptyGiftV2Placeholder(ev) {
  return (
    Number(ev.giftId || 0) === 0 &&
    Number(ev.giftAmount || 0) === 0 &&
    !ev.giftName &&
    ev.message === "unknown gift" &&
    Number(ev.price || 0) === 0
  );
}

function decorateEvent(
  sdkEvent,
  { rawCmd, rawSeq, subIdx, recvTsMs, kind, offlineMargin = null, offlineEventId = null }
) {
  const tsNorm = normalizeTimestampMs(sdkEvent.timestampNormalized, recvTsMs);
  const ident = classifyIdentity(sdkEvent.uid);
  const safeSeq = Math.max(0, Math.trunc(Number(rawSeq || 0)));
  const safeSubIdx = Math.max(0, Math.trunc(Number(subIdx || 0)));
  const out = {
    schema_version: "1.0",
    sdk_version: SDK_VERSION,
    raw_cmd: rawCmd,
    raw_seq: safeSeq,
    sub_idx: safeSubIdx,
    recv_ts_ms: recvTsMs,
    ts_ms: tsNorm.ts_ms,
    raw_ts_ms: tsNorm.raw_ts_ms,
    time_quality: tsNorm.time_quality,
    kind,
    type: sdkEvent.type,
    id: sdkEvent.id,
    origin: sdkEvent.origin,
    uid: ident.uid,
    is_anon: ident.is_anon,
    username: sdkEvent.username || "",
    message: sdkEvent.message || "",
    offline_margin: offlineMargin || null,
    ...(offlineEventId ? { offline_event_id: String(offlineEventId) } : {}),
  };

  if (kind === "dm" || kind === "sticker") {
    out.guardType = sdkEvent.guardType ?? 0;
    out.userType = sdkEvent.userType ?? 0;
    out.medal = sdkEvent.medal || null;
    out.emote = sdkEvent.emote || null;
    out.bmotes = sdkEvent.bmotes || null;
    out.isMirror = Boolean(sdkEvent.isMirror);
    out.idStr = sdkEvent.idStr || "";
  } else if (kind === "sc") {
    out.scId = sdkEvent.scId ?? null;
    out.price = sdkEvent.price ?? 0;
    out.priceNormalized = Number(sdkEvent.priceNormalized ?? sdkEvent.price ?? 0);
    out.paid_cny = out.priceNormalized;
    out.duration = sdkEvent.duration ?? 0;
    out.messageTrans = sdkEvent.messageTrans || "";
    out.guardType = sdkEvent.guardType ?? 0;
    out.medal = sdkEvent.medal || null;
  } else if (kind === "gift") {
    const priceNorm = Number(sdkEvent.priceNormalized ?? 0);
    const coinType = sdkEvent.coinType || "gold";
    out.price = Number(sdkEvent.price ?? 0);
    out.priceNormalized = priceNorm;
    out.coinType = coinType;
    out.paid_cny = coinType === "gold" ? priceNorm : 0;
    out.giftId = sdkEvent.giftId ?? 0;
    out.giftName = sdkEvent.giftName || "";
    out.giftAmount = Number(sdkEvent.giftAmount ?? 1);
    out.giftAction = sdkEvent.giftAction || "";
    out.blindGift = sdkEvent.blindGift || null;
    out.guardType = sdkEvent.guardType ?? 0;
    out.medal = sdkEvent.medal || null;
  } else if (kind === "guard") {
    const priceNorm = Number(sdkEvent.priceNormalized ?? 0);
    out.price = Number(sdkEvent.price ?? 0);
    out.priceNormalized = priceNorm;
    out.paid_cny = priceNorm > 0 ? priceNorm : 0;
    out.is_bonus_or_free = priceNorm <= 0;
    out.toastType = sdkEvent.toastType ?? 0;
    out.toastName = sdkEvent.toastName || "";
    out.toastAmount = Number(sdkEvent.toastAmount ?? 1);
    out.toastAmountUnit = sdkEvent.toastAmountUnit || "";
    out.toastTotalCount = Number(sdkEvent.toastTotalCount ?? 0);
    out.toastId = sdkEvent.toastId ?? 0;
  }

  return out;
}

export function parseRawCommand(
  rawPayload,
  {
    roomId,
    streamerUid = null,
    rawSeq = 0,
    recvTsMs = Date.now(),
    offlineMargin = null,
    offlineEventId = null,
  } = {}
) {
  const result = {
    cmd: String(rawPayload?.cmd || rawPayload?.msg?.cmd || "UNKNOWN"),
    events: [],
    onlineSamples: [],
    control: null,
    parseError: null,
  };

  const cmd = result.cmd;
  const uidNum = streamerUid && /^\d+$/.test(String(streamerUid)) ? Number(streamerUid) : undefined;

  try {
    if (cmd === "DANMU_MSG" || cmd === "DANMU_MSG_MIRROR") {
      const ev = parseDanmuMsg(rawPayload, roomId, rawSeq, uidNum);
      const isSticker = Boolean(ev.emote && ev.emote.url);
      result.events.push(
        decorateEvent(ev, {
          rawCmd: cmd,
          rawSeq,
          subIdx: 0,
          recvTsMs,
          kind: isSticker ? "sticker" : "dm",
          offlineMargin,
          offlineEventId,
        })
      );
      return result;
    }

    if (cmd === "SUPER_CHAT_MESSAGE" || cmd === "SUPER_CHAT_MESSAGE_JPN") {
      const safePayload =
        rawPayload?.data && typeof rawPayload.data === "object" && !rawPayload.data.uinfo
          ? { ...rawPayload, data: { uinfo: {}, ...rawPayload.data } }
          : rawPayload;
      const ev = parseSuperChat(safePayload, roomId, rawSeq);
      result.events.push(
        decorateEvent(ev, {
          rawCmd: cmd,
          rawSeq,
          subIdx: 0,
          recvTsMs,
          kind: "sc",
          offlineMargin,
          offlineEventId,
        })
      );
      return result;
    }

    if (cmd === "SEND_GIFT") {
      const ev = parseSendGift(rawPayload, roomId, rawSeq);
      result.events.push(
        decorateEvent(ev, {
          rawCmd: cmd,
          rawSeq,
          subIdx: 0,
          recvTsMs,
          kind: "gift",
          offlineMargin,
          offlineEventId,
        })
      );
      return result;
    }

    if (cmd === "SEND_GIFT_V2") {
      const list = parseSendGiftV2(rawPayload, roomId, rawSeq);
      let subIdx = 0;
      for (const ev of list) {
        if (isEmptyGiftV2Placeholder(ev)) continue;
        result.events.push(
          decorateEvent(ev, {
            rawCmd: cmd,
            rawSeq,
            subIdx,
            recvTsMs,
            kind: "gift",
            offlineMargin,
            offlineEventId,
          })
        );
        subIdx += 1;
      }
      return result;
    }

    if (cmd === "USER_TOAST_MSG") {
      const ev = parseUserToastMsg(rawPayload, roomId, rawSeq);
      result.events.push(
        decorateEvent(ev, {
          rawCmd: cmd,
          rawSeq,
          subIdx: 0,
          recvTsMs,
          kind: "guard",
          offlineMargin,
          offlineEventId,
        })
      );
      return result;
    }

    if (cmd === "USER_TOAST_MSG_V2") {
      const ev = parseUserToastMsgV2(rawPayload, roomId, rawSeq);
      result.events.push(
        decorateEvent(ev, {
          rawCmd: cmd,
          rawSeq,
          subIdx: 0,
          recvTsMs,
          kind: "guard",
          offlineMargin,
          offlineEventId,
        })
      );
      return result;
    }

    if (cmd === "ONLINE_RANK_COUNT") {
      const ev = parseOnlineUpdate(rawPayload, roomId, rawSeq);
      result.onlineSamples.push({
        kind: "online_rank_count",
        ts_ms: recvTsMs,
        count: Number(ev.count ?? rawPayload?.data?.count ?? 0),
        online_count: Number(ev.online ?? rawPayload?.data?.online_count ?? 0),
      });
      return result;
    }

    if (cmd === "WATCHED_CHANGE") {
      const ev = parseWatchedUpdate(rawPayload, roomId, rawSeq);
      result.onlineSamples.push({
        kind: "watched_change",
        ts_ms: recvTsMs,
        watched: Number(ev.watched ?? rawPayload?.data?.num ?? 0),
      });
      return result;
    }

    if (cmd === "LIVE") {
      const ev = parseLiveStart(rawPayload, roomId, rawSeq);
      const rawLiveTime = rawPayload?.live_time ?? rawPayload?.data?.live_time;
      let liveTimeSec = 0;
      if (typeof rawLiveTime === "number" && rawLiveTime > 0) {
        liveTimeSec = Math.floor(rawLiveTime);
      } else if (typeof rawLiveTime === "string") {
        liveTimeSec = /^\d+$/.test(rawLiveTime)
          ? Number.parseInt(rawLiveTime, 10)
          : parseLiveTimeCstToSec(rawLiveTime);
      }
      result.control = {
        type: "live_start",
        initial: Boolean(ev.initial),
        live_time_sec: liveTimeSec || null,
        ts_ms: liveTimeSec > 0 ? liveTimeSec * 1000 : recvTsMs,
      };
      return result;
    }

    if (cmd === "PREPARING") {
      parseLiveEnd(rawPayload, roomId, rawSeq);
      result.control = {
        type: "live_end",
        ts_ms: recvTsMs,
        round: Number(rawPayload?.round ?? 0),
      };
      return result;
    }

    if (cmd === "ROOM_CHANGE") {
      const ev = parseRoomNameUpdate(rawPayload, roomId, rawSeq);
      result.control = {
        type: "room_change",
        title: String(ev.message || rawPayload?.data?.title || "").trim(),
        area: String(ev.area || rawPayload?.data?.area_name || ""),
        parent_area: String(ev.parentArea || rawPayload?.data?.parent_area_name || ""),
        ts_ms: recvTsMs,
      };
      return result;
    }

    return result;
  } catch (err) {
    result.parseError = `${cmd}: ${err.message}`;
    return result;
  }
}
