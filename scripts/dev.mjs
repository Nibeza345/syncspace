// Starts the three processes for local development (cross-platform):
//   tsc -b --watch   rebuilds the packages, realtime and worker
//   next dev         web
//   node --watch     realtime and worker, restarted when their output changes
// Requires the Compose stack and `pnpm db:migrate` (see README).
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(join(root, "package.json"));
const webRequire = createRequire(join(root, "apps", "web", "package.json"));
const tsc = require.resolve("typescript/bin/tsc");
const next = webRequire.resolve("next/dist/bin/next");

const first = spawnSync(process.execPath, [tsc, "-b", "tsconfig.json"], {
  cwd: root,
  stdio: "inherit",
});
if (first.status !== 0) process.exit(first.status ?? 1);

const children = [
  ["tsc", [tsc, "-b", "tsconfig.json", "--watch", "--preserveWatchOutput"], root],
  ["web", [next, "dev"], join(root, "apps", "web")],
  ["realtime", ["--watch", "dist/index.js"], join(root, "apps", "realtime")],
  ["worker", ["--watch", "dist/index.js"], join(root, "apps", "worker")],
].map(([name, args, cwd]) => {
  const child = spawn(process.execPath, args, { cwd, stdio: "inherit" });
  child.on("exit", (code) => {
    console.error(`[dev] ${name} exited with code ${code}`);
    stop(code ?? 1);
  });
  return child;
});

let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill();
  process.exitCode = code;
}
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
