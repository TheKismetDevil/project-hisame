import path from "node:path";
import { fileURLToPath } from "node:url";
import { replaySessionRawFile } from "./session.mjs";

function main() {
  const args = process.argv.slice(2);
  let sessionDir = "";
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === "--session" || args[i] === "-s") && i + 1 < args.length) {
      sessionDir = args[++i];
    }
  }
  if (!sessionDir) {
    process.stderr.write("Usage: node src/replay.mjs --session <session_dir>\n");
    return 1;
  }
  const res = replaySessionRawFile(path.resolve(process.cwd(), sessionDir), { writeFiles: true });
  process.stdout.write(
    `${JSON.stringify({
      session_dir: path.resolve(process.cwd(), sessionDir),
      raw_count: res.rawCount,
      laplace_events: res.laplaceEvents.length,
      online_buckets: res.onlineSeries.length,
    })}\n`
  );
  return 0;
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  process.exit(main());
}
