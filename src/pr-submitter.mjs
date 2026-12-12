import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { loadCollectorConfig } from "./config.mjs";
import { writeGzipAtomic, writeJsonAtomic } from "./session.mjs";

export const MAX_UPLOAD_FILE_BYTES = 10 * 1024 * 1024; // 10 MB safety limit

export class PrForkConflictError extends Error {
  constructor(message) {
    super(message);
    this.name = "PrForkConflictError";
  }
}

export class PrBranchConflictError extends Error {
  constructor(message) {
    super(message);
    this.name = "PrBranchConflictError";
  }
}

const FORBIDDEN_META_KEYS = new Set([
  "DedeUserID",
  "DedeUserID__ckMd5",
  "SESSDATA",
  "bili_jct",
  "ac_time_value",
  "buvid3",
  "buvid4",
  "GITHUB_TOKEN",
  "HTTP_ADMIN_TOKEN",
  "http_admin_token",
  "pending_confirm",
]);

export function scanPayloadForLeaks(text, forbiddenValues = [], { minLiteralLength = 8 } = {}) {
  const s = String(text || "");
  const patterns = [
    /SESSDATA=/i,
    /bili_jct=/i,
    /ac_time_value/i,
    /DedeUserID/i,
    /HTTP_ADMIN_TOKEN/i,
    /\bgh[pousr]_[A-Za-z0-9]{12,}/,
    /\bgithub_pat_[A-Za-z0-9_]{16,}/,
    /Bearer\s+[A-Za-z0-9._-]{12,}/i,
  ];
  for (const re of patterns) {
    if (re.test(s)) {
      return { clean: false, reason: `Matched forbidden pattern ${re.toString()}` };
    }
  }
  for (const val of forbiddenValues) {
    if (val && typeof val === "string" && val.length >= minLiteralLength && s.includes(val)) {
      return { clean: false, reason: "Matched runtime forbidden secret value" };
    }
  }
  return { clean: true, reason: null };
}

export function preparePrBundle(sessionDir, { forbiddenValues = [] } = {}) {
  const absDir = path.resolve(sessionDir);
  const metaPath = path.join(absDir, "session_meta.json");
  if (!fs.existsSync(metaPath)) {
    throw new Error(`session_meta.json not found in ${absDir}`);
  }
  const metaText = fs.readFileSync(metaPath, "utf8");
  const meta = JSON.parse(metaText);
  if (!meta.sealed) {
    throw new Error(`Session ${meta.session_dir} is not sealed; seal before submitting PR.`);
  }
  for (const badKey of FORBIDDEN_META_KEYS) {
    if (Object.prototype.hasOwnProperty.call(meta, badKey)) {
      throw new Error(`Refusing PR upload: forbidden key '${badKey}' present in session_meta.json`);
    }
  }

  const ym = String(meta.year_month || meta.start_cst?.slice(0, 7) || "").trim();
  const sessName = String(meta.session_dir || path.basename(absDir)).trim();
  const recorderId = String(meta.recorder_id || "").trim();
  if (!/^\d{4}-\d{2}$/.test(ym) || !/^\d{8}-\d{4}(-\d+)?$/.test(sessName) || !recorderId) {
    throw new Error(`Invalid capture metadata path components: ym=${ym}, sess=${sessName}, recorder=${recorderId}`);
  }

  const lapGzPath = path.join(absDir, "laplace_events.jsonl.gz");
  const onlGzPath = path.join(absDir, "online_series.jsonl.gz");
  if (!fs.existsSync(lapGzPath)) {
    writeGzipAtomic(path.join(absDir, "laplace_events.jsonl"), lapGzPath);
  }
  if (!fs.existsSync(onlGzPath)) {
    writeGzipAtomic(path.join(absDir, "online_series.jsonl"), onlGzPath);
  }

  const uploadPrefix = `captures/${ym}/${sessName}/${recorderId}`;
  const files = [
    { name: "laplace_events.jsonl.gz", absPath: lapGzPath, isGzip: true },
    { name: "online_series.jsonl.gz", absPath: onlGzPath, isGzip: true },
    { name: "session_meta.json", absPath: metaPath, isGzip: false },
  ];

  const prepared = [];
  for (const item of files) {
    const contentBuf = fs.readFileSync(item.absPath);
    if (contentBuf.length > MAX_UPLOAD_FILE_BYTES) {
      throw new Error(`File ${item.name} exceeds ${MAX_UPLOAD_FILE_BYTES} bytes (${contentBuf.length})`);
    }
    const sha256 = crypto.createHash("sha256").update(contentBuf).digest("hex");
    if (item.isGzip && meta.seal_manifest?.files?.[item.name]?.sha256) {
      const expectedSha = meta.seal_manifest.files[item.name].sha256;
      if (sha256 !== expectedSha) {
        throw new Error(`SHA-256 mismatch for ${item.name}: expected ${expectedSha}, got ${sha256}`);
      }
    }
    const plainText = item.isGzip ? zlib.gunzipSync(contentBuf).toString("utf8") : contentBuf.toString("utf8");
    const leakRes = scanPayloadForLeaks(plainText, forbiddenValues, {
      minLiteralLength: item.name === "session_meta.json" ? 4 : 8,
    });
    if (!leakRes.clean) {
      throw new Error(`Refusing PR upload: secret leak check failed on ${item.name}: ${leakRes.reason}`);
    }
    // Precompute git blob SHA-1 for exact idempotency comparison against GitHub tree!
    const gitHeader = Buffer.from(`blob ${contentBuf.length}\0`, "utf8");
    const gitBlobSha = crypto.createHash("sha1").update(Buffer.concat([gitHeader, contentBuf])).digest("hex");
    prepared.push({
      name: item.name,
      repoPath: `${uploadPrefix}/${item.name}`,
      bytes: contentBuf.length,
      sha256,
      gitBlobSha,
      contentBase64: contentBuf.toString("base64"),
    });
  }

  return {
    meta,
    branchName: `capture/${sessName}-${recorderId}`,
    uploadPrefix,
    files: prepared,
  };
}

function buildPrBody(bundle) {
  const { meta, uploadPrefix, files } = bundle;
  const counts = meta.counts || {};
  const ident = meta.identity_stats || {};
  const fileRows = files
    .map((f) => `| \`${f.repoPath}\` | ${f.bytes} | \`${f.sha256.slice(0, 16)}...\` |`)
    .join("\n");

  return [
    `## Automated Live Capture Submission: \`${meta.session_dir}\` (\`${meta.recorder_id}\`)`,
    "",
    `- **Room ID**: \`${meta.room_id}\` | **Streamer UID**: \`${meta.streamer_uid}\``,
    `- **Window**: \`${meta.start_cst}\` -> \`${meta.end_cst}\` (${meta.duration_seconds}s)`,
    `- **Title**: ${meta.title}`,
    `- **Counts**: dm=${counts.dm ?? 0}, sticker=${counts.sticker ?? 0}, sc=${counts.sc ?? 0}, guard=${counts.guard ?? 0}, gift=${counts.gift ?? 0}, raw=${counts.raw_events ?? 0}`,
    `- **Identity**: identified=${ident.identified ?? 0}, anon=${ident.anon ?? 0} (anon_ratio=${ident.anon_ratio ?? 0}, auth_mode=\`${meta.auth_mode}\`)`,
    `- **Gaps**: ${(meta.gaps || []).length}`,
    "",
    `Directory: \`${uploadPrefix}/\``,
    "",
    "| File | Bytes | SHA-256 prefix |",
    "| --- | ---: | --- |",
    fileRows,
    "",
    "_Generated by hisame-live-collector (no raw_events.jsonl or credentials uploaded)._",
  ].join("\n");
}

async function githubJson(url, token, { fetchImpl = fetch, method = "GET", body = null } = {}) {
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "hisame-live-collector/1.0",
  };
  const init = { method, headers };
  if (body !== null) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const resp = await fetchImpl(url, init);
  const text = await resp.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  return { ok: resp.ok, status: resp.status, json };
}

function formatGithubApiError(res) {
  const parts = [];
  if (res?.json?.message) parts.push(String(res.json.message));
  if (Array.isArray(res?.json?.errors) && res.json.errors.length > 0) {
    const first = res.json.errors[0];
    const detail = typeof first === "string" ? first : first?.message || first?.code;
    if (detail && !parts.includes(String(detail))) parts.push(String(detail));
  }
  return parts.length > 0 ? ` (${parts.join("; ")})` : "";
}

export async function submitSessionPr(
  sessionDir,
  config,
  { fetchImpl = fetch, forbiddenValues = [], logger = null } = {}
) {
  const gh = config?.githubPr || {};
  if (!gh.enabled) {
    logger?.info("GitHub PR submission disabled (GITHUB_PR_ENABLED=false); capture kept locally.", {
      session_dir: path.basename(sessionDir),
    });
    return { skipped: true, reason: "disabled" };
  }

  const allForbidden = [...forbiddenValues, gh.token].filter(Boolean);
  const bundle = preparePrBundle(sessionDir, { forbiddenValues: allForbidden });
  const apiBase = gh.apiBase || "https://api.github.com";
  const upstream = gh.upstreamRepo;
  const fork = gh.forkRepo;
  const baseBranch = gh.baseBranch || "main";
  const forkOwner = fork.split("/")[0];

  // 1. Sync fork base branch cleanly when fork !== upstream (distinguishing 409 conflicts!)
  if (fork !== upstream) {
    const mergeUpRes = await githubJson(`${apiBase}/repos/${fork}/merge-upstream`, gh.token, {
      fetchImpl,
      method: "POST",
      body: { branch: baseBranch },
    });
    if (mergeUpRes.status === 409) {
      throw new PrForkConflictError(
        `Fork ${fork}@${baseBranch} has merge conflict with ${upstream}@${baseBranch}; resolve manually before submitting.`
      );
    }
    if (!mergeUpRes.ok && mergeUpRes.status !== 422) {
      logger?.warn(`merge-upstream on ${fork}@${baseBranch} returned HTTP ${mergeUpRes.status}; proceeding from upstream base ref.`);
    }
  }

  // 2. Resolve upstream base branch commit SHA & tree SHA
  const refRes = await githubJson(
    `${apiBase}/repos/${upstream}/git/ref/heads/${encodeURIComponent(baseBranch)}`,
    gh.token,
    { fetchImpl }
  );
  if (!refRes.ok || !refRes.json?.object?.sha) {
    throw new Error(
      `Failed to fetch upstream ref ${upstream}@${baseBranch}: HTTP ${refRes.status}${formatGithubApiError(refRes)}`
    );
  }
  const baseSha = refRes.json.object.sha;

  const baseCommitRes = await githubJson(`${apiBase}/repos/${upstream}/git/commits/${baseSha}`, gh.token, {
    fetchImpl,
  });
  if (!baseCommitRes.ok || !baseCommitRes.json?.tree?.sha) {
    throw new Error(
      `Failed to fetch upstream base commit tree for ${baseSha}: HTTP ${baseCommitRes.status}${formatGithubApiError(baseCommitRes)}`
    );
  }
  const baseTreeSha = baseCommitRes.json.tree.sha;

  // 3. Check fork branch explicitly via GET (never infer existence blindly from POST 422!)
  const encodedBranch = encodeURIComponent(bundle.branchName);
  const existingBranchRes = await githubJson(
    `${apiBase}/repos/${fork}/git/ref/heads/${encodedBranch}`,
    gh.token,
    { fetchImpl }
  );

  let parentSha = baseSha;
  let parentTreeSha = baseTreeSha;
  let branchExists = false;
  let skipCommit = false;

  if (existingBranchRes.ok && existingBranchRes.json?.object?.sha) {
    branchExists = true;
    parentSha = existingBranchRes.json.object.sha;

    const headCommitRes = await githubJson(`${apiBase}/repos/${fork}/git/commits/${parentSha}`, gh.token, {
      fetchImpl,
    });
    if (!headCommitRes.ok || !headCommitRes.json?.tree?.sha) {
      throw new Error(
        `Failed fetching existing fork branch commit ${parentSha}: HTTP ${headCommitRes.status}${formatGithubApiError(headCommitRes)}`
      );
    }
    parentTreeSha = headCommitRes.json.tree.sha;

    // Check commit diff relative to upstream baseSha to detect foreign concurrent edits OUTSIDE our capture prefix
    const cmpRes = await githubJson(
      `${apiBase}/repos/${fork}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(parentSha)}`,
      gh.token,
      { fetchImpl }
    );
    if (!cmpRes.ok || !Array.isArray(cmpRes.json?.files)) {
      throw new Error(
        `Failed comparing fork branch ${bundle.branchName} (${parentSha}) against upstream ${baseSha}: HTTP ${cmpRes.status}${formatGithubApiError(cmpRes)}`
      );
    }

    const changedFiles = cmpRes.json.files;
    if (changedFiles.length >= 300) {
      throw new PrBranchConflictError(
        `Existing fork branch ${bundle.branchName} (${parentSha}) compare diff exceeds 300 files against ${baseSha}; refusing force push.`
      );
    }
    const foreignFiles = changedFiles.filter(
      (f) => !String(f.filename || "").startsWith(`${bundle.uploadPrefix}/`)
    );
    if (foreignFiles.length > 0) {
      throw new PrBranchConflictError(
        `Existing fork branch ${bundle.branchName} modified files outside ${bundle.uploadPrefix}/ (${foreignFiles.map((f) => f.filename).join(", ")}); refusing overwrite.`
      );
    }

    // Check exact git blob SHAs on existing branch to verify content identity and skip redundant commit on retry
    const treeRes = await githubJson(
      `${apiBase}/repos/${fork}/git/trees/${parentTreeSha}?recursive=1`,
      gh.token,
      { fetchImpl }
    );
    if (!treeRes.ok || !Array.isArray(treeRes.json?.tree)) {
      throw new Error(
        `Failed fetching git tree ${parentTreeSha} for fork branch ${bundle.branchName}: HTTP ${treeRes.status}${formatGithubApiError(treeRes)}`
      );
    }

    const existingByPath = new Map(treeRes.json.tree.map((item) => [item.path, item.sha]));
    const allIdentical =
      !treeRes.json.truncated &&
      bundle.files.every((f) => existingByPath.get(f.repoPath) === f.gitBlobSha);

    const cmpStatus = cmpRes.json?.status;
    if (cmpStatus === "behind") {
      throw new PrBranchConflictError(
        `Existing fork branch ${bundle.branchName} (${parentSha}) fell behind ${baseSha}; refusing force push.`
      );
    }
    if (cmpStatus === "diverged") {
      if (allIdentical && changedFiles.length > 0) {
        skipCommit = true;
        logger?.info(
          "Existing diverged fork branch contains identical capture blobs with no foreign edits; reusing branch for PR submission.",
          {
            branch: bundle.branchName,
            head_sha: parentSha,
          }
        );
      } else {
        throw new PrBranchConflictError(
          `Existing fork branch ${bundle.branchName} (${parentSha}) diverged from ${baseSha} with non-matching contents; refusing force push.`
        );
      }
    } else if (allIdentical) {
      skipCommit = true;
      logger?.info("Existing fork branch already contains identical capture blobs; skipping commit creation.", {
        branch: bundle.branchName,
        head_sha: parentSha,
      });
    }
  } else if (existingBranchRes.status !== 404) {
    throw new Error(
      `Failed checking fork branch ${bundle.branchName}: HTTP ${existingBranchRes.status}${formatGithubApiError(existingBranchRes)}`
    );
  }

  // 4. Atomic Git Data API single commit (blobs -> tree -> commit -> fast-forward ref)
  if (!skipCommit) {
    const treeEntries = [];
    for (const file of bundle.files) {
      const blobRes = await githubJson(`${apiBase}/repos/${fork}/git/blobs`, gh.token, {
        fetchImpl,
        method: "POST",
        body: {
          content: file.contentBase64,
          encoding: "base64",
        },
      });
      if (!blobRes.ok || !blobRes.json?.sha) {
        throw new Error(
          `Failed creating git blob for ${file.repoPath}: HTTP ${blobRes.status}${formatGithubApiError(blobRes)}`
        );
      }
      treeEntries.push({
        path: file.repoPath,
        mode: "100644",
        type: "blob",
        sha: blobRes.json.sha,
      });
    }

    const newTreeRes = await githubJson(`${apiBase}/repos/${fork}/git/trees`, gh.token, {
      fetchImpl,
      method: "POST",
      body: {
        base_tree: parentTreeSha,
        tree: treeEntries,
      },
    });
    if (!newTreeRes.ok || !newTreeRes.json?.sha) {
      throw new Error(
        `Failed creating git tree on ${fork}: HTTP ${newTreeRes.status}${formatGithubApiError(newTreeRes)}`
      );
    }

    const newCommitRes = await githubJson(`${apiBase}/repos/${fork}/git/commits`, gh.token, {
      fetchImpl,
      method: "POST",
      body: {
        message: `capture(${bundle.meta.session_dir}/${bundle.meta.recorder_id}): add sealed bundle`,
        tree: newTreeRes.json.sha,
        parents: [parentSha],
      },
    });
    if (!newCommitRes.ok || !newCommitRes.json?.sha) {
      throw new Error(
        `Failed creating git commit on ${fork}: HTTP ${newCommitRes.status}${formatGithubApiError(newCommitRes)}`
      );
    }
    const newCommitSha = newCommitRes.json.sha;

    if (!branchExists) {
      const createRefRes = await githubJson(`${apiBase}/repos/${fork}/git/refs`, gh.token, {
        fetchImpl,
        method: "POST",
        body: {
          ref: `refs/heads/${bundle.branchName}`,
          sha: newCommitSha,
        },
      });
      if (!createRefRes.ok) {
        throw new Error(
          `Failed creating fork branch ${bundle.branchName}: HTTP ${createRefRes.status}${formatGithubApiError(createRefRes)}`
        );
      }
    } else {
      // Strictly non-force fast-forward update onto parentSha!
      const updRes = await githubJson(
        `${apiBase}/repos/${fork}/git/refs/heads/${encodedBranch}`,
        gh.token,
        {
          fetchImpl,
          method: "PATCH",
          body: { sha: newCommitSha, force: false },
        }
      );
      if (!updRes.ok) {
        throw new Error(
          `Failed fast-forwarding fork branch ${bundle.branchName}: HTTP ${updRes.status}${formatGithubApiError(updRes)}`
        );
      }
    }
  }

  // 5. Open PR (or reuse existing open PR from same fork branch)
  const headFilter = encodeURIComponent(`${forkOwner}:${bundle.branchName}`);
  const existingPrRes = await githubJson(
    `${apiBase}/repos/${upstream}/pulls?state=open&head=${headFilter}&base=${encodeURIComponent(baseBranch)}`,
    gh.token,
    { fetchImpl }
  );
  let prNumber = null;
  let prUrl = null;
  if (existingPrRes.ok && Array.isArray(existingPrRes.json) && existingPrRes.json.length > 0) {
    prNumber = existingPrRes.json[0].number;
    prUrl = existingPrRes.json[0].html_url;
  } else {
    const createPrRes = await githubJson(`${apiBase}/repos/${upstream}/pulls`, gh.token, {
      fetchImpl,
      method: "POST",
      body: {
        title: `capture: ${bundle.meta.session_dir} (${bundle.meta.recorder_id})`,
        head: `${forkOwner}:${bundle.branchName}`,
        base: baseBranch,
        body: buildPrBody(bundle),
      },
    });
    if (!createPrRes.ok) {
      const hint =
        createPrRes.status === 403 && fork !== upstream
          ? " — GitHub Fine-grained PATs cannot open cross-fork PRs on another account's public repo; use a Classic PAT with 'public_repo' scope."
          : "";
      throw new Error(
        `Failed creating upstream PR on ${upstream}: HTTP ${createPrRes.status}${formatGithubApiError(createPrRes)}${hint}`
      );
    }
    prNumber = createPrRes.json?.number ?? null;
    prUrl = createPrRes.json?.html_url ?? null;
  }

  const prStatus = {
    submitted_at: new Date().toISOString(),
    branch: bundle.branchName,
    upload_prefix: bundle.uploadPrefix,
    pr_number: prNumber,
    pr_url: prUrl,
  };
  writeJsonAtomic(path.join(sessionDir, "pr_status.json"), prStatus);
  logger?.info("Submitted capture Pull Request.", prStatus);
  return { skipped: false, ...prStatus };
}

async function main() {
  const args = process.argv.slice(2);
  let sessionDir = "";
  let envFile = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--session" && i + 1 < args.length) sessionDir = args[++i];
    else if (args[i] === "--env" && i + 1 < args.length) envFile = args[++i];
  }
  if (!sessionDir) {
    process.stderr.write("Usage: node src/pr-submitter.mjs --session <session_dir> [--env .env]\n");
    return 1;
  }
  const cfg = loadCollectorConfig({ envFile });
  const res = await submitSessionPr(path.resolve(process.cwd(), sessionDir), cfg);
  process.stdout.write(`${JSON.stringify(res)}\n`);
  return 0;
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`pr-submitter error: ${err.message}\n`);
      process.exit(1);
    }
  );
}
