// The local gate before every push (cross-platform):
//   typecheck → lint → check:docs → test:unit
// Each step runs as its own pnpm script. The first failure stops the run and
// becomes this script's exit code, so `pnpm verify` exits 0 only when every
// step passed. `pnpm push` (scripts/push.mjs) runs this and pushes only on 0.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const STEPS = ["typecheck", "lint", "check:docs", "test:unit"];

// Under `pnpm verify`, npm_execpath is pnpm's own entry point; run it with
// this Node. Otherwise fall back to `pnpm` on the PATH.
const pnpmEntry = process.env.npm_execpath;
const viaNode = pnpmEntry !== undefined && /\.(c?js|mjs)$/.test(pnpmEntry);

for (const step of STEPS) {
  console.log(`\n[verify] ${step}`);
  const started = Date.now();
  const result = viaNode
    ? spawnSync(process.execPath, [pnpmEntry, "run", step], { cwd: root, stdio: "inherit" })
    : spawnSync("pnpm", ["run", step], {
        cwd: root,
        stdio: "inherit",
        shell: process.platform === "win32",
      });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (result.status !== 0) {
    const code = result.status ?? 1;
    console.error(`\n[verify] FAILED at ${step} (exit ${code}, ${seconds}s)`);
    process.exit(code);
  }
  console.log(`[verify] ${step} passed (${seconds}s)`);
}
console.log(`\n[verify] all ${STEPS.length} steps passed`);
