import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import {
  MAX_DECOMPRESSED_BYTES,
  listGitChangedEntries,
  validateCaptureBundle,
} from "./fixtures/data-repo/scripts/validate-pr.mjs";
import { loadCollectorConfig } from "../src/config.mjs";
import {
  PrBranchConflictError,
  PrForkConflictError,
  preparePrBundle,
  scanPayloadForLeaks,
  submitSessionPr,
} from "../src/pr-submitter.mjs";
import { SessionRecorder } from "../src/session.mjs";

async function createSampleSealedSession(tmpDir) {
  const dataDir = path.join(tmpDir, "data");
  const baseMs = Date.parse("2026-12-03T21:00:00+08:00");
  const rec = new SessionRecorder({
    dataDir,
    roomId: 1907445415,
    streamerUid: "3707022289668908",
    recorderId: "vps-main",
    authMode: "cookie",
    preparingGraceMs: 0,
    nowFn: () => baseMs,
  });
  await rec.handleRoomInfo(
    {
      room_id: 1907445415,
      uid: "3707022289668908",
      live_status: 1,
      live_time_sec: Math.floor(baseMs / 1000),
      title: "Sample PR Stream",
    },
    baseMs
  );
  rec.handleRawCommand(
    "DANMU_MSG",
    {
      cmd: "DANMU_MSG",
      info: [
        [0, 1, 25, 16777215, baseMs + 5000, 0, 0, "", 0, 0, 0, "", 0, "{}"],
        "first message",
        [91001, "ViewerOne", 0, 0, 0, 10000, 1, ""],
        [],
        [10, 0, 0, 0, 0],
      ],
    },
    baseMs + 5000
  );
  rec.handleRawCommand("WATCHED_CHANGE", { cmd: "WATCHED_CHANGE", data: { num: 210 } }, baseMs + 6000);
  const res = await rec.sealSession({ endMs: baseMs + 60_000, reason: "room_offline" });
  return res.sessionDir;
}

function makeGitHubDataMock({
  branchExists = false,
  existingTree = [],
  compareFiles = [],
  compareStatus = "ahead",
  compareStatusCode = 200,
  mergeUpstreamStatus = 200,
  failOnBlobIdx = -1,
  createPrStatus = 201,
  createPrJson = null,
} = {}) {
  const apiCalls = [];
  let blobCounter = 0;
  let treeCounter = 0;
  let commitCounter = 0;

  const mockFetch = async (url, init = {}) => {
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(init.body) : null;
    apiCalls.push({ url, method, body });

    if (url.endsWith("/merge-upstream") && method === "POST") {
      if (mergeUpstreamStatus === 409) {
        return new Response(JSON.stringify({ message: "Merge conflict" }), { status: 409 });
      }
      return new Response(JSON.stringify({ message: "Merged" }), { status: mergeUpstreamStatus });
    }
    if (url.includes("/repos/hisame-org/") && url.includes("/git/ref/heads/main") && method === "GET") {
      return new Response(JSON.stringify({ object: { sha: "base_sha_123" } }), { status: 200 });
    }
    if (url.includes("/repos/hisame-org/") && url.includes("/git/commits/base_sha_123") && method === "GET") {
      return new Response(JSON.stringify({ sha: "base_sha_123", tree: { sha: "base_tree_123" } }), { status: 200 });
    }
    if (url.includes("/repos/my-fork/") && url.includes("/git/ref/heads/capture") && method === "GET") {
      if (!branchExists) {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }
      return new Response(JSON.stringify({ object: { sha: "fork_head_sha_1" } }), { status: 200 });
    }
    if (url.includes("/repos/my-fork/") && url.includes("/git/commits/fork_head_sha_1") && method === "GET") {
      return new Response(JSON.stringify({ sha: "fork_head_sha_1", tree: { sha: "fork_tree_sha_1" } }), { status: 200 });
    }
    if (url.includes("/compare/")) {
      if (compareStatusCode !== 200) {
        return new Response(JSON.stringify({ message: "Compare API unavailable" }), {
          status: compareStatusCode,
        });
      }
      return new Response(JSON.stringify({ status: compareStatus, files: compareFiles }), { status: 200 });
    }
    if (url.includes("/git/trees/fork_tree_sha_1")) {
      return new Response(JSON.stringify({ sha: "fork_tree_sha_1", tree: existingTree }), { status: 200 });
    }
    if (url.endsWith("/git/blobs") && method === "POST") {
      blobCounter += 1;
      if (failOnBlobIdx === blobCounter) {
        return new Response(JSON.stringify({ message: "Simulated blob failure" }), { status: 500 });
      }
      return new Response(JSON.stringify({ sha: `blob_sha_${blobCounter}` }), { status: 201 });
    }
    if (url.endsWith("/git/trees") && method === "POST") {
      treeCounter += 1;
      return new Response(JSON.stringify({ sha: `tree_sha_${treeCounter}` }), { status: 201 });
    }
    if (url.endsWith("/git/commits") && method === "POST") {
      commitCounter += 1;
      return new Response(JSON.stringify({ sha: `commit_sha_${commitCounter}` }), { status: 201 });
    }
    if (url.endsWith("/git/refs") && method === "POST") {
      return new Response(JSON.stringify({ ref: "refs/heads/capture/20261203-2100-vps-main" }), { status: 201 });
    }
    if (url.includes("/git/refs/heads/") && method === "PATCH") {
      return new Response(JSON.stringify({ ref: "refs/heads/capture/20261203-2100-vps-main" }), { status: 200 });
    }
    if (url.includes("/pulls") && method === "GET") {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (url.endsWith("/pulls") && method === "POST") {
      if (createPrStatus !== 201) {
        return new Response(JSON.stringify(createPrJson || { message: "Forbidden" }), {
          status: createPrStatus,
        });
      }
      return new Response(JSON.stringify({ number: 42, html_url: "https://github.com/org/repo/pull/42" }), { status: 201 });
    }
    return new Response("{}", { status: 404 });
  };

  return { mockFetch, apiCalls };
}

test("preparePrBundle & submitSessionPr use Git Data API atomic single commit, skip identical retries, fast-forward existing branches, and reject foreign conflicts", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-pr-test-"));
  try {
    const sessDir = await createSampleSealedSession(tmpDir);
    assert.equal(fs.existsSync(path.join(sessDir, "raw_events.jsonl")), true);

    const bundle = preparePrBundle(sessDir, { forbiddenValues: ["super_secret_sessdata_xyz"] });
    assert.equal(bundle.files.length, 3);
    assert.deepEqual(
      bundle.files.map((f) => f.name).sort(),
      ["laplace_events.jsonl.gz", "online_series.jsonl.gz", "session_meta.json"]
    );
    assert.equal(bundle.uploadPrefix, "captures/2026-12/20261203-2100/vps-main");

    // Leak scanner rejects credentials in text
    assert.equal(scanPayloadForLeaks("hello SESSDATA=secret").clean, false);
    assert.equal(scanPayloadForLeaks("token ghp_1234567890abcdef1234").clean, false);
    assert.equal(scanPayloadForLeaks("HTTP_ADMIN_TOKEN=topsecret").clean, false);
    assert.equal(scanPayloadForLeaks("normal chat 12345").clean, true);

    const cfg = loadCollectorConfig({
      baseDir: tmpDir,
      env: {
        ROOM_ID: "1907445415",
        STREAMER_UID: "3707022289668908",
        RECORDER_ID: "vps-main",
        GITHUB_PR_ENABLED: "true",
        GITHUB_UPSTREAM_REPO: "hisame-org/hisame-live-captures",
        GITHUB_FORK_REPO: "my-fork/hisame-live-captures",
        GITHUB_TOKEN: "ghp_mock_test_token_1234567890",
      },
    });

    // 1. Fresh branch -> single atomic commit (3 blobs, 1 tree, 1 commit, POST ref)
    const m1 = makeGitHubDataMock({ branchExists: false });
    const prRes = await submitSessionPr(sessDir, cfg, {
      fetchImpl: m1.mockFetch,
      logger: { info() {}, warn() {}, error() {} },
    });
    assert.equal(prRes.skipped, false);
    assert.equal(prRes.pr_number, 42);
    assert.equal(m1.apiCalls.filter((c) => c.url.endsWith("/git/blobs")).length, 3);
    assert.equal(m1.apiCalls.filter((c) => c.url.endsWith("/git/commits")).length, 1);
    assert.equal(m1.apiCalls.some((c) => c.url.includes("raw_events")), false);

    // 2. Retry with identical blobs on existing branch -> skips commit creation entirely!
    const mIdent = makeGitHubDataMock({
      branchExists: true,
      compareFiles: [{ filename: `${bundle.uploadPrefix}/session_meta.json` }],
      existingTree: bundle.files.map((f) => ({ path: f.repoPath, sha: f.gitBlobSha })),
    });
    await submitSessionPr(sessDir, cfg, {
      fetchImpl: mIdent.mockFetch,
      logger: { info() {}, warn() {}, error() {} },
    });
    assert.equal(mIdent.apiCalls.filter((c) => c.url.endsWith("/git/commits")).length, 0);

    // 3. Updated capture on existing branch -> fast-forward PATCH with parents:[fork_head_sha_1] & force:false!
    const mFf = makeGitHubDataMock({
      branchExists: true,
      compareFiles: [{ filename: `${bundle.uploadPrefix}/session_meta.json` }],
      existingTree: bundle.files.map((f) => ({ path: f.repoPath, sha: "outdated_blob_sha" })),
    });
    await submitSessionPr(sessDir, cfg, {
      fetchImpl: mFf.mockFetch,
      logger: { info() {}, warn() {}, error() {} },
    });
    const commitCall = mFf.apiCalls.find((c) => c.url.endsWith("/git/commits") && c.method === "POST");
    assert.deepEqual(commitCall.body.parents, ["fork_head_sha_1"]);
    const patchCall = mFf.apiCalls.find((c) => c.method === "PATCH");
    assert.equal(patchCall.body.force, false);

    // 4. Mid-upload blob failure -> NEVER creates commit or wipes existing PR branch ref!
    const mFail = makeGitHubDataMock({ branchExists: true, failOnBlobIdx: 2 });
    await assert.rejects(
      () => submitSessionPr(sessDir, cfg, { fetchImpl: mFail.mockFetch, logger: { info() {}, warn() {}, error() {} } }),
      /Simulated blob failure/
    );
    assert.equal(mFail.apiCalls.some((c) => c.method === "PATCH"), false);
    assert.equal(mFail.apiCalls.some((c) => c.url.endsWith("/git/commits") && c.method === "POST"), false);

    // 5. Foreign concurrent file modification outside capture prefix -> PrBranchConflictError
    const mForeign = makeGitHubDataMock({
      branchExists: true,
      compareFiles: [{ filename: ".github/workflows/evil.yml" }],
    });
    await assert.rejects(
      () => submitSessionPr(sessDir, cfg, { fetchImpl: mForeign.mockFetch, logger: { info() {}, warn() {}, error() {} } }),
      PrBranchConflictError
    );

    // 6. Fork merge-upstream 409 conflict -> PrForkConflictError
    const mForkConflict = makeGitHubDataMock({ mergeUpstreamStatus: 409 });
    await assert.rejects(
      () => submitSessionPr(sessDir, cfg, { fetchImpl: mForkConflict.mockFetch, logger: { info() {}, warn() {}, error() {} } }),
      PrForkConflictError
    );

    // 7. Cross-fork PR 403 surfaces GitHub message + Classic public_repo PAT hint
    const mPr403 = makeGitHubDataMock({
      createPrStatus: 403,
      createPrJson: { message: "Resource not accessible by personal access token" },
    });
    await assert.rejects(
      () => submitSessionPr(sessDir, cfg, { fetchImpl: mPr403.mockFetch, logger: { info() {}, warn() {}, error() {} } }),
      /HTTP 403.*Resource not accessible by personal access token.*public_repo/
    );

    // 8. P2-4: Diverged branch with ONLY capture-prefix files and identical blob SHAs reuses branch & opens PR
    const mDivergedIdent = makeGitHubDataMock({
      branchExists: true,
      compareStatus: "diverged",
      compareFiles: [{ filename: `${bundle.uploadPrefix}/session_meta.json` }],
      existingTree: bundle.files.map((f) => ({ path: f.repoPath, sha: f.gitBlobSha })),
    });
    const divPrRes = await submitSessionPr(sessDir, cfg, {
      fetchImpl: mDivergedIdent.mockFetch,
      logger: { info() {}, warn() {}, error() {} },
    });
    assert.equal(divPrRes.pr_number, 42);
    assert.equal(mDivergedIdent.apiCalls.filter((c) => c.url.endsWith("/git/commits")).length, 0);

    // 9. P2-4: Diverged branch with non-matching blob SHAs rejects with PrBranchConflictError
    const mDivergedDiff = makeGitHubDataMock({
      branchExists: true,
      compareStatus: "diverged",
      compareFiles: [{ filename: `${bundle.uploadPrefix}/session_meta.json` }],
      existingTree: bundle.files.map((f) => ({ path: f.repoPath, sha: "stale_sha_000" })),
    });
    await assert.rejects(
      () => submitSessionPr(sessDir, cfg, { fetchImpl: mDivergedDiff.mockFetch, logger: { info() {}, warn() {}, error() {} } }),
      PrBranchConflictError
    );

    // 10. P2-4: Diverged branch with foreign file outside capture prefix rejects with PrBranchConflictError
    const mDivergedForeign = makeGitHubDataMock({
      branchExists: true,
      compareStatus: "diverged",
      compareFiles: [{ filename: "README.md" }],
      existingTree: bundle.files.map((f) => ({ path: f.repoPath, sha: f.gitBlobSha })),
    });
    await assert.rejects(
      () => submitSessionPr(sessDir, cfg, { fetchImpl: mDivergedForeign.mockFetch, logger: { info() {}, warn() {}, error() {} } }),
      PrBranchConflictError
    );

    // 11. P2-5: Compare endpoint failure fails closed with retryable Error (no blobs/commits/PRs)
    const mCompareErr = makeGitHubDataMock({
      branchExists: true,
      compareStatusCode: 500,
    });
    await assert.rejects(
      () => submitSessionPr(sessDir, cfg, { fetchImpl: mCompareErr.mockFetch, logger: { info() {}, warn() {}, error() {} } }),
      (err) => !(err instanceof PrBranchConflictError) && /Failed comparing fork branch.*HTTP 500/.test(err.message)
    );
    assert.equal(mCompareErr.apiCalls.some((c) => c.url.endsWith("/git/blobs")), false);
    assert.equal(mCompareErr.apiCalls.some((c) => c.url.endsWith("/pulls") && c.method === "POST"), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("validate-pr.yml enforces hardened pull_request_target CI and validate-pr.mjs enforces merge-base, 100644, bounded gunzip, and strict row schemas", async () => {
  const wfText = fs.readFileSync(
    new URL("./fixtures/data-repo/.github/workflows/validate-pr.yml", import.meta.url),
    "utf8"
  );
  assert.match(wfText, /pull_request_target:/);
  assert.match(wfText, /contents:\s*read/);
  assert.doesNotMatch(wfText, /pull-requests:\s*write/);
  assert.match(wfText, /_trusted_base/);
  assert.doesNotMatch(wfText, /steps\.changed\.outputs\.files/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hisame-val-test-"));
  try {
    const sessDir = await createSampleSealedSession(tmpDir);
    const repoRoot = path.join(tmpDir, "data-repo");
    const targetPrefix = "captures/2026-12/20261203-2100/vps-main";
    const absTarget = path.join(repoRoot, targetPrefix);
    fs.mkdirSync(absTarget, { recursive: true });

    for (const f of ["laplace_events.jsonl.gz", "online_series.jsonl.gz", "session_meta.json"]) {
      fs.copyFileSync(path.join(sessDir, f), path.join(absTarget, f));
    }
    const changed = [
      `${targetPrefix}/laplace_events.jsonl.gz`,
      `${targetPrefix}/online_series.jsonl.gz`,
      `${targetPrefix}/session_meta.json`,
    ];

    const validRes = validateCaptureBundle(repoRoot, changed);
    assert.equal(validRes.ok, true, `Unexpected errors: ${validRes.errors.join("; ")}`);

    // 1. Disallowed raw_events.jsonl or workflow path
    const rawRes = validateCaptureBundle(repoRoot, [...changed, `${targetPrefix}/raw_events.jsonl`]);
    assert.equal(rawRes.ok, false);
    assert.match(rawRes.errors.join("\n"), /Disallowed changed path/);

    // 2. Rejects non-100644 executable/symlink mode & deletion status
    const execModeRes = validateCaptureBundle(repoRoot, [
      { path: changed[0], newMode: "100755", status: "A" },
      { path: changed[1], newMode: "100644", status: "A" },
      { path: changed[2], newMode: "100644", status: "A" },
    ]);
    assert.equal(execModeRes.ok, false);
    assert.match(execModeRes.errors.join("\n"), /Disallowed git mode/);

    const delStatusRes = validateCaptureBundle(repoRoot, [
      { path: changed[0], newMode: "100644", status: "D" },
    ]);
    assert.equal(delStatusRes.ok, false);
    assert.match(delStatusRes.errors.join("\n"), /Disallowed git status/);

    // 3. Rejects non-object JSON line & invalid giftId string in laplace_events.jsonl.gz
    const origLapGz = fs.readFileSync(path.join(absTarget, "laplace_events.jsonl.gz"));
    const origMetaText = fs.readFileSync(path.join(absTarget, "session_meta.json"), "utf8");
    const badEventLine = JSON.stringify({
      raw_cmd: "SEND_GIFT_V2",
      raw_seq: 1,
      sub_idx: 0,
      ts_ms: 1796299205000,
      recv_ts_ms: 1796299205000,
      kind: "gift",
      giftId: "not_an_int",
      giftAmount: 1,
    });
    const badGz = zlib.gzipSync(Buffer.from(`${badEventLine}\n`, "utf8"));
    const badMeta = JSON.parse(origMetaText);
    const { createHash } = await import("node:crypto");
    badMeta.seal_manifest.files["laplace_events.jsonl.gz"] = {
      bytes: badGz.length,
      sha256: createHash("sha256").update(badGz).digest("hex"),
      lines: 1,
    };
    fs.writeFileSync(path.join(absTarget, "laplace_events.jsonl.gz"), badGz);
    fs.writeFileSync(path.join(absTarget, "session_meta.json"), JSON.stringify(badMeta, null, 2));
    const badSchemaRes = validateCaptureBundle(repoRoot, changed);
    assert.equal(badSchemaRes.ok, false);
    assert.match(badSchemaRes.errors.join("\n"), /gift\.giftId must be a non-negative integer/);

    // Restore valid files & verify gzip bomb decompressed byte cap
    fs.writeFileSync(path.join(absTarget, "laplace_events.jsonl.gz"), origLapGz);
    fs.writeFileSync(path.join(absTarget, "session_meta.json"), origMetaText);
    const capRes = validateCaptureBundle(repoRoot, changed, { maxDecompressedBytes: 32 });
    assert.equal(capRes.ok, false);
    assert.match(capRes.errors.join("\n"), /gunzip failed/);

    // 4. Wrong room_id + leaked DedeUserID in session_meta.json
    const metaPath = path.join(absTarget, "session_meta.json");
    const badMeta2 = JSON.parse(origMetaText);
    badMeta2.room_id = 999999;
    badMeta2.DedeUserID = "123456";
    fs.writeFileSync(metaPath, JSON.stringify(badMeta2, null, 2));
    const metaRes = validateCaptureBundle(repoRoot, changed);
    assert.equal(metaRes.ok, false);
    assert.match(metaRes.errors.join("\n"), /DedeUserID|room_id/);
    fs.writeFileSync(metaPath, origMetaText);

    // 5. Real git repo with advancing upstream main + three-dot merge-base diff + shell metacharacters
    const gitRepo = path.join(tmpDir, "real-git");
    fs.mkdirSync(path.join(gitRepo, "captures"), { recursive: true });
    execFileSync("git", ["init", "-b", "main", gitRepo]);
    execFileSync("git", ["-C", gitRepo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", gitRepo, "config", "user.email", "test@example.com"]);
    fs.writeFileSync(path.join(gitRepo, "README.md"), "base\n");
    execFileSync("git", ["-C", gitRepo, "add", "README.md"]);
    execFileSync("git", ["-C", gitRepo, "commit", "-m", "init"]);
    const forkPoint = execFileSync("git", ["-C", gitRepo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

    // Advance main AFTER PR branched off (upstream touches .github/workflows which MUST NOT blame the PR!)
    fs.mkdirSync(path.join(gitRepo, ".github"), { recursive: true });
    fs.writeFileSync(path.join(gitRepo, ".github", "other.txt"), "upstream change\n");
    execFileSync("git", ["-C", gitRepo, "add", ".github/other.txt"]);
    execFileSync("git", ["-C", gitRepo, "commit", "-m", "upstream advance"]);
    const baseHeadSha = execFileSync("git", ["-C", gitRepo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

    // Create PR branch from forkPoint containing only the valid capture bundle
    execFileSync("git", ["-C", gitRepo, "checkout", "-b", "pr-branch", forkPoint]);
    const gitBundleDir = path.join(gitRepo, targetPrefix);
    fs.mkdirSync(gitBundleDir, { recursive: true });
    for (const f of ["laplace_events.jsonl.gz", "online_series.jsonl.gz", "session_meta.json"]) {
      fs.copyFileSync(path.join(absTarget, f), path.join(gitBundleDir, f));
    }
    execFileSync("git", ["-C", gitRepo, "add", "captures"]);
    execFileSync("git", ["-C", gitRepo, "commit", "-m", "pr capture"]);
    const prHeadSha = execFileSync("git", ["-C", gitRepo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

    const gitEntries = listGitChangedEntries(gitRepo, baseHeadSha, prHeadSha);
    const gitValRes = validateCaptureBundle(gitRepo, gitEntries);
    assert.equal(gitValRes.ok, true, `Three-dot PR diff failed: ${gitValRes.errors.join("; ")}`);

    // Also verify shell metacharacter filenames are parsed safely without shell execution and rejected!
    fs.writeFileSync(path.join(gitRepo, "evil;touch_pwned$(id).txt"), "x");
    execFileSync("git", ["-C", gitRepo, "add", "evil;touch_pwned$(id).txt"]);
    execFileSync("git", ["-C", gitRepo, "commit", "-m", "evil filename"]);
    const evilHeadSha = execFileSync("git", ["-C", gitRepo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const evilEntries = listGitChangedEntries(gitRepo, baseHeadSha, evilHeadSha);
    assert.ok(evilEntries.some((e) => e.path.includes("$(id)")));
    const evilVal = validateCaptureBundle(gitRepo, evilEntries);
    assert.equal(evilVal.ok, false);
    assert.match(evilVal.errors.join("\n"), /Disallowed changed path/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
