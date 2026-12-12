import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createLogger, redactSecrets } from "../src/config.mjs";
import {
  CredentialManager,
  checkCookieInfo,
  checkNavAuth,
  computeCorrespondPath,
  loadCredentials,
  saveCredentialsAtomic,
} from "../src/credentials.mjs";
import {
  buildCredentialsFromInput,
  parseNetscapeCookiesTxt,
  parseRawCookieHeader,
} from "../src/import-credentials.mjs";

test("computeCorrespondPath encrypts refresh timestamp cleanly with both embedded Bilibili key and RSA test keypair", () => {
  const embeddedHex = computeCorrespondPath(1700000000000);
  assert.match(embeddedHex, /^[0-9a-f]{256}$/);

  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const testHex = computeCorrespondPath(1796299200123, publicKey);
  const decrypted = crypto
    .privateDecrypt(
      {
        key: privateKey,
        padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha256",
      },
      Buffer.from(testHex, "hex")
    )
    .toString("utf8");
  assert.equal(decrypted, "refresh_1796299200123");
});

test("checkNavAuth detects UID mismatch and checkCookieInfo classifies all states", async () => {
  const creds = {
    SESSDATA: "sess_abc_12345",
    bili_jct: "csrf_xyz_67890",
    DedeUserID: "10001",
    buvid3: "buvid_1",
  };

  const mismatchRes = await checkNavAuth(creds, {
    fetchImpl: async () =>
      new Response(JSON.stringify({ code: 0, data: { isLogin: true, mid: 99999, uname: "wrong" } })),
  });
  assert.equal(mismatchRes.ok, false);
  assert.match(mismatchRes.reason, /uid_mismatch/);

  const okInfo = await checkCookieInfo(creds, {
    fetchImpl: async () => new Response(JSON.stringify({ code: 0, data: { refresh: false } })),
  });
  assert.equal(okInfo.status, "ok");

  const needInfo = await checkCookieInfo(creds, {
    fetchImpl: async () =>
      new Response(JSON.stringify({ code: 0, data: { refresh: true, timestamp: 1796299200000 } })),
  });
  assert.equal(needInfo.status, "needs_refresh");

  const invInfo = await checkCookieInfo(creds, {
    fetchImpl: async () => new Response(JSON.stringify({ code: -101, message: "账号未登录" })),
  });
  assert.equal(invInfo.status, "invalid");
});

test("CredentialManager executes crash-safe 2-phase cookie refresh and resumes interrupted pending_confirm on restart", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-cred-test-"));
  try {
    const credFile = path.join(tmpDir, "credentials", "credentials.json");
    saveCredentialsAtomic(credFile, {
      SESSDATA: "old_sessdata_secret_111",
      bili_jct: "old_jct_secret_222",
      DedeUserID: "555666",
      buvid3: "buvid3_fixed",
      ac_time_value: "old_refresh_token_333",
    });

    const logLines = [];
    let simulateConfirmDown = true;
    let confirmCalls = 0;

    const mockFetch = async (url, init) => {
      if (url.includes("/x/web-interface/nav")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { isLogin: true, mid: 555666, uname: "alt", wbi_img: { img_url: "", sub_url: "" } },
          }),
          { status: 200 }
        );
      }
      if (url.includes("/cookie/info")) {
        return new Response(
          JSON.stringify({ code: 0, data: { refresh: true, timestamp: 1796299200000 } }),
          { status: 200 }
        );
      }
      if (url.includes("/correspond/1/")) {
        return new Response('<html><body><div id="1-name">csrf_page_token_777</div></body></html>', {
          status: 200,
        });
      }
      if (url.includes("/cookie/refresh")) {
        const headers = new Headers();
        headers.append("Set-Cookie", "SESSDATA=new_sessdata_secret_444; Path=/; HttpOnly");
        headers.append("Set-Cookie", "bili_jct=new_jct_secret_555; Path=/");
        return new Response(
          JSON.stringify({ code: 0, data: { refresh_token: "new_refresh_token_666" } }),
          { status: 200, headers }
        );
      }
      if (url.includes("/confirm/refresh")) {
        confirmCalls += 1;
        assert.match(String(init.body), /refresh_token=old_refresh_token_333/);
        if (simulateConfirmDown) {
          return new Response("503 down", { status: 503 });
        }
        return new Response(JSON.stringify({ code: 0 }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    const mgr1 = new CredentialManager({
      credentialsFile: credFile,
      fetchImpl: mockFetch,
      logger: createLogger({
        secretProvider: () => mgr1.getSecretsForRedaction(),
        writeLine: (line) => logLines.push(line),
      }),
    });
    await mgr1.init();
    const res1 = await mgr1.runDailyCheckAndRefresh();
    assert.equal(res1.refreshed, true);
    assert.equal(res1.confirmed, false);

    // Phase 1 persisted new secrets + pending_confirm BEFORE confirm failed!
    const midCrashDisk = loadCredentials(credFile);
    assert.equal(midCrashDisk.SESSDATA, "new_sessdata_secret_444");
    assert.equal(midCrashDisk.bili_jct, "new_jct_secret_555");
    assert.equal(midCrashDisk.ac_time_value, "new_refresh_token_666");
    assert.equal(midCrashDisk.pending_confirm.old_refresh_token, "old_refresh_token_333");

    // Simulate process restart once confirm endpoint recovers
    simulateConfirmDown = false;
    const mgr2 = new CredentialManager({
      credentialsFile: credFile,
      fetchImpl: mockFetch,
      logger: createLogger({
        secretProvider: () => mgr2.getSecretsForRedaction(),
        writeLine: (line) => logLines.push(line),
      }),
    });
    await mgr2.init();

    const finalDisk = loadCredentials(credFile);
    assert.equal(confirmCalls, 2);
    assert.equal(finalDisk.pending_confirm, undefined, "pending_confirm must clear after confirm succeeds");

    const joinedLogs = logLines.join("\n");
    for (const secret of [
      "old_sessdata_secret_111",
      "new_sessdata_secret_444",
      "old_jct_secret_222",
      "new_jct_secret_555",
      "old_refresh_token_333",
      "new_refresh_token_666",
      "555666",
    ]) {
      assert.equal(joinedLogs.includes(secret), false, `Secret leaked into logs: ${secret}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("import-credentials parses browser Cookie headers & Netscape cookies.txt and redactSecrets masks tokens", () => {
  const raw = parseRawCookieHeader(
    "Cookie: SESSDATA=abc%2C123; bili_jct=csrf_999; DedeUserID=424242; buvid3=BV-UUID-01"
  );
  assert.equal(raw.SESSDATA, "abc%2C123");
  assert.equal(raw.DedeUserID, "424242");

  const netscape = [
    "# Netscape HTTP Cookie File",
    ".bilibili.com\tTRUE\t/\tTRUE\t1900000000\tSESSDATA\tnet_sess_777",
    ".bilibili.com\tTRUE\t/\tFALSE\t1900000000\tbili_jct\tnet_jct_888",
    ".bilibili.com\tTRUE\t/\tFALSE\t1900000000\tDedeUserID\t717171",
    ".bilibili.com\tTRUE\t/\tFALSE\t1900000000\tbuvid3\tnet_buvid_999",
  ].join("\n");
  const fromTxt = buildCredentialsFromInput({
    cookiesTxt: netscape,
    acTimeValue: "ac_val_1234",
  });
  assert.equal(fromTxt.SESSDATA, "net_sess_777");
  assert.equal(fromTxt.ac_time_value, "ac_val_1234");
  assert.equal(parseNetscapeCookiesTxt(netscape).buvid3, "net_buvid_999");

  const redacted = redactSecrets(
    "GET ?csrf=my_csrf&key=ws_key Cookie: SESSDATA=secret_s; Bearer ghp_1234567890abcdef1234",
    ["secret_s"]
  );
  assert.equal(redacted.includes("secret_s"), false);
  assert.equal(redacted.includes("my_csrf"), false);
  assert.equal(redacted.includes("ws_key"), false);
  assert.equal(redacted.includes("ghp_1234567890abcdef1234"), false);

  // P2-7: #HttpOnly_ records in Netscape cookies.txt must be parsed, while plain # comments stay skipped
  const netscapeHttpOnly = [
    "# Netscape HTTP Cookie File",
    "# .bilibili.com\tTRUE\t/\tTRUE\t1900000000\tSESSDATA\tignored_comment_value",
    "#HttpOnly_.bilibili.com\tTRUE\t/\tTRUE\t1900000000\tSESSDATA\thttp_only_sess_123",
    ".bilibili.com\tTRUE\t/\tFALSE\t1900000000\tbili_jct\thttp_only_jct_456",
    ".bilibili.com\tTRUE\t/\tFALSE\t1900000000\tDedeUserID\t818181",
    "#HttpOnly_.bilibili.com\tTRUE\t/\tFALSE\t1900000000\tbuvid3\thttp_only_buvid_789",
  ].join("\n");
  const parsedHttpOnly = parseNetscapeCookiesTxt(netscapeHttpOnly);
  assert.equal(parsedHttpOnly.SESSDATA, "http_only_sess_123");
  assert.equal(parsedHttpOnly.buvid3, "http_only_buvid_789");
  const credsHttpOnly = buildCredentialsFromInput({ cookiesTxt: netscapeHttpOnly });
  assert.equal(credsHttpOnly.SESSDATA, "http_only_sess_123");
  assert.equal(credsHttpOnly.DedeUserID, "818181");
});
