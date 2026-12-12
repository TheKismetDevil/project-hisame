import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadCollectorConfig, maskSecretValue } from "./config.mjs";
import {
  checkNavAuth,
  saveCredentialsAtomic,
  validateCredentialsShape,
} from "./credentials.mjs";

export function parseRawCookieHeader(cookieHeader) {
  const out = {};
  const raw = String(cookieHeader || "").replace(/^Cookie:\s*/i, "").trim();
  for (const part of raw.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (key && val) out[key] = val;
  }
  return out;
}

export function parseNetscapeCookiesTxt(content) {
  const out = {};
  for (const rawLine of String(content || "").split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    if (/^#HttpOnly_/i.test(line)) {
      line = line.replace(/^#HttpOnly_/i, "");
    } else if (line.startsWith("#")) {
      continue;
    }
    const cols = line.split("\t");
    if (cols.length < 7) continue;
    const [domain, , , , , name, value] = cols;
    if (!domain.toLowerCase().includes("bilibili.com")) continue;
    if (name && value !== undefined) {
      out[name.trim()] = value.trim();
    }
  }
  return out;
}

export function buildCredentialsFromInput({
  cookieHeader = "",
  cookiesTxt = "",
  acTimeValue = "",
  buvid3 = "",
} = {}) {
  const merged = cookiesTxt
    ? parseNetscapeCookiesTxt(cookiesTxt)
    : parseRawCookieHeader(cookieHeader);

  if (buvid3) merged.buvid3 = String(buvid3).trim();

  const doc = {
    SESSDATA: merged.SESSDATA || "",
    bili_jct: merged.bili_jct || "",
    DedeUserID: merged.DedeUserID || "",
    buvid3: merged.buvid3 || "",
    ...(merged.DedeUserID__ckMd5 ? { DedeUserID__ckMd5: merged.DedeUserID__ckMd5 } : {}),
    ...(merged.buvid4 ? { buvid4: merged.buvid4 } : {}),
    ...(acTimeValue ? { ac_time_value: String(acTimeValue).trim() } : {}),
    updated_at: new Date().toISOString(),
  };

  const shape = validateCredentialsShape(doc);
  if (!shape.valid) {
    throw new Error(`Missing or invalid required cookie field(s): ${shape.missing.join(", ")}`);
  }
  return doc;
}

function readStdinUtf8() {
  return fs.readFileSync(0, "utf8");
}

export function parseCliArgs(argv) {
  const args = {
    cookie: "",
    cookiesTxt: "",
    stdin: false,
    acTimeValue: "",
    buvid3: "",
    out: "",
    verify: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === "--cookie" && i + 1 < argv.length) {
      args.cookie = argv[++i];
    } else if (tok === "--cookies-txt" && i + 1 < argv.length) {
      args.cookiesTxt = argv[++i];
    } else if (tok === "--ac-time-value" && i + 1 < argv.length) {
      args.acTimeValue = argv[++i];
    } else if (tok === "--buvid3" && i + 1 < argv.length) {
      args.buvid3 = argv[++i];
    } else if (tok === "--out" && i + 1 < argv.length) {
      args.out = argv[++i];
    } else if (tok === "--stdin") {
      args.stdin = true;
    } else if (tok === "--verify") {
      args.verify = true;
    } else if (tok === "--help" || tok === "-h") {
      args.help = true;
    }
  }
  return args;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      [
        "Usage: node src/import-credentials.mjs [options]",
        "  --cookie <header>         Raw Cookie header string containing SESSDATA, bili_jct, DedeUserID, buvid3",
        "  --cookies-txt <path>      Netscape cookies.txt file path",
        "  --stdin                   Read Cookie header or Netscape cookies.txt content from stdin",
        "  --ac-time-value <token>   Optional localStorage ac_time_value for automatic cookie renewal",
        "  --buvid3 <val>            Optional buvid3 override if missing in input",
        "  --out <path>              Destination credentials.json (defaults to config CREDENTIALS_FILE)",
        "  --verify                  Call /x/web-interface/nav to verify cookies after saving",
        "",
      ].join("\n")
    );
    return 0;
  }

  let cfg = null;
  try {
    cfg = loadCollectorConfig();
  } catch {
    cfg = { credentialsFile: path.resolve(process.cwd(), "./credentials/credentials.json"), userAgent: undefined };
  }
  const outPath = args.out ? path.resolve(process.cwd(), args.out) : cfg.credentialsFile;

  let cookieHeader = args.cookie;
  let cookiesTxt = "";
  if (args.cookiesTxt) {
    cookiesTxt = fs.readFileSync(path.resolve(process.cwd(), args.cookiesTxt), "utf8");
  } else if (args.stdin) {
    const rawStdin = readStdinUtf8();
    if (rawStdin.includes("\t")) {
      cookiesTxt = rawStdin;
    } else {
      cookieHeader = rawStdin;
    }
  }

  const doc = buildCredentialsFromInput({
    cookieHeader,
    cookiesTxt,
    acTimeValue: args.acTimeValue,
    buvid3: args.buvid3,
  });

  const savedPath = saveCredentialsAtomic(outPath, doc);
  const safeReport = {
    saved_to: savedPath,
    account_hint: maskSecretValue(doc.DedeUserID),
    has_sessdata: Boolean(doc.SESSDATA),
    has_bili_jct: Boolean(doc.bili_jct),
    has_buvid3: Boolean(doc.buvid3),
    has_ac_time_value: Boolean(doc.ac_time_value),
  };

  if (args.verify) {
    const nav = await checkNavAuth(doc, { userAgent: cfg.userAgent });
    safeReport.nav_verified = nav.ok;
    safeReport.nav_reason = nav.reason;
    if (!nav.ok) {
      process.stderr.write(`${JSON.stringify(safeReport)}\n`);
      return 1;
    }
  }

  process.stdout.write(`${JSON.stringify(safeReport)}\n`);
  return 0;
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`import-credentials error: ${err.message}\n`);
      process.exit(1);
    }
  );
}
