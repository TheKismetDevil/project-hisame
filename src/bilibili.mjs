import crypto from "node:crypto";
import { DEFAULT_USER_AGENT } from "./config.mjs";
import { buildCookieHeader } from "./credentials.mjs";

export const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

export class BilibiliRiskControlError extends Error {
  constructor(message, { code = -352, retryAfterSec = 180 } = {}) {
    super(message);
    this.name = "BilibiliRiskControlError";
    this.code = code;
    this.retryAfterSec = retryAfterSec;
  }
}

export function extractWbiKeySegment(url) {
  const base = String(url || "").split("/").pop() || "";
  return base.split(".")[0] || "";
}

export function getMixinKey(imgUrl, subUrl) {
  const imgKey = extractWbiKeySegment(imgUrl);
  const subKey = extractWbiKeySegment(subUrl);
  const orig = `${imgKey}${subKey}`;
  if (orig.length < 64) {
    throw new Error(`Invalid WBI img/sub key length (${orig.length})`);
  }
  return MIXIN_KEY_ENC_TAB.map((n) => orig[n]).join("").slice(0, 32);
}

export function signWbiParams(params, mixinKey, wtsSec = Math.floor(Date.now() / 1000)) {
  const cleanParams = { ...params, wts: String(wtsSec) };
  const keys = Object.keys(cleanParams).sort();
  const query = keys
    .map((k) => {
      const cleanVal = String(cleanParams[k]).replace(/[!'()*]/g, "");
      return `${encodeURIComponent(k)}=${encodeURIComponent(cleanVal)}`;
    })
    .join("&");
  const wRid = crypto.createHash("md5").update(query + mixinKey).digest("hex");
  return `${query}&w_rid=${wRid}`;
}

export function parseLiveTimeCstToSec(liveTimeStr) {
  const s = String(liveTimeStr || "").trim();
  if (!s || s === "0000-00-00 00:00:00") return 0;
  const iso = `${s.replace(" ", "T")}+08:00`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
}

export async function fetchWbiKeys(
  creds = null,
  { fetchImpl = fetch, userAgent = DEFAULT_USER_AGENT } = {}
) {
  const headers = {
    "User-Agent": userAgent,
    Referer: "https://www.bilibili.com/",
  };
  const cookie = buildCookieHeader(creds);
  if (cookie) headers.Cookie = cookie;

  const resp = await fetchImpl("https://api.bilibili.com/x/web-interface/nav", {
    method: "GET",
    headers,
  });
  if (!resp.ok) {
    throw new Error(`/x/web-interface/nav returned HTTP ${resp.status}`);
  }
  const body = await resp.json();
  const imgUrl = body?.data?.wbi_img?.img_url;
  const subUrl = body?.data?.wbi_img?.sub_url;
  if (!imgUrl || !subUrl) {
    throw new Error("Missing wbi_img in /x/web-interface/nav response");
  }
  return {
    imgUrl,
    subUrl,
    mixinKey: getMixinKey(imgUrl, subUrl),
    fetchedAtMs: Date.now(),
  };
}

export async function fetchRoomInfo(
  roomId,
  { fetchImpl = fetch, userAgent = DEFAULT_USER_AGENT, creds = null } = {}
) {
  const headers = {
    "User-Agent": userAgent,
    Referer: `https://live.bilibili.com/${roomId}`,
  };
  const cookie = buildCookieHeader(creds);
  if (cookie) headers.Cookie = cookie;

  const resp = await fetchImpl(
    `https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${encodeURIComponent(String(roomId))}`,
    { method: "GET", headers }
  );
  if (!resp.ok) {
    throw new Error(`Room/get_info returned HTTP ${resp.status}`);
  }
  const body = await resp.json();
  if (body?.code !== 0 || !body?.data) {
    throw new Error(`Room/get_info error code=${body?.code}: ${body?.message || body?.msg || ""}`);
  }
  const d = body.data;
  const liveTimeStr = String(d.live_time || "");
  return {
    room_id: Number(d.room_id),
    short_id: Number(d.short_id || 0),
    uid: String(d.uid),
    live_status: Number(d.live_status ?? 0), // 0 offline, 1 live, 2 rebroadcast
    live_time: liveTimeStr,
    live_time_sec: parseLiveTimeCstToSec(liveTimeStr),
    title: String(d.title || "").trim(),
    area_name: String(d.area_name || ""),
    parent_area_name: String(d.parent_area_name || ""),
    online: Number(d.online || 0),
  };
}

export async function fetchDanmuInfo(
  realRoomId,
  creds,
  wbiKeys,
  { fetchImpl = fetch, userAgent = DEFAULT_USER_AGENT, nowSec = Math.floor(Date.now() / 1000) } = {}
) {
  if (!wbiKeys?.mixinKey) {
    throw new Error("WBI mixinKey is required for getDanmuInfo");
  }
  const signedQuery = signWbiParams({ id: Number(realRoomId), type: 0 }, wbiKeys.mixinKey, nowSec);
  const url = `https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo?${signedQuery}`;
  const headers = {
    "User-Agent": userAgent,
    Referer: `https://live.bilibili.com/${realRoomId}`,
    Origin: "https://live.bilibili.com",
  };
  const cookie = buildCookieHeader(creds);
  if (cookie) headers.Cookie = cookie;

  const resp = await fetchImpl(url, { method: "GET", headers });
  if (resp.status === 412 || resp.status === 429) {
    throw new BilibiliRiskControlError(`getDanmuInfo blocked with HTTP ${resp.status}`, {
      code: -resp.status,
      retryAfterSec: 180,
    });
  }
  if (!resp.ok) {
    throw new Error(`getDanmuInfo returned HTTP ${resp.status}`);
  }
  const body = await resp.json();
  if (body?.code === -352 || body?.code === -412) {
    throw new BilibiliRiskControlError(
      `getDanmuInfo risk-control triggered (code=${body.code}): ${body?.message || ""}`,
      { code: body.code, retryAfterSec: 240 }
    );
  }
  if (body?.code !== 0 || !body?.data) {
    throw new Error(`getDanmuInfo failed (code=${body?.code}): ${body?.message || ""}`);
  }
  const token = String(body.data.token || "");
  const hostList = Array.isArray(body.data.host_list) ? body.data.host_list : [];
  if (!token || hostList.length === 0) {
    throw new Error("getDanmuInfo returned empty token or host_list");
  }
  const addresses = hostList.map(
    (h) => `wss://${h.host}:${h.wss_port || 443}/sub`
  );
  return {
    token,
    hostList,
    addresses,
  };
}
