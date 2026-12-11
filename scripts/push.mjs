// The only way to push (CLAUDE.md, "Git rules"): `pnpm push`.
// Runs the gate (`scripts/verify.mjs`: typecheck → lint → check:docs →
// test:unit) and runs `git push` only when the gate itself exited 0. The
// push depends on nothing else: no pipe, no filter of the gate's output.
// Arguments are passed to `git push`, for example `pnpm push --dry-run`.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const verifyScript = fileURLToPath(new URL("./verify.mjs", import.meta.url));

const gate = spawnSync(process.execPath, [verifyScript], { cwd: root, stdio: "inherit" });
if (gate.status !== 0) {
  const code = gate.status ?? 1;
  console.error(`\n[push] verify failed (exit ${code}); nothing was pushed`);
  process.exit(code);
}

console.log("\n[push] verify exited 0; running git push");
const push = spawnSync("git", ["push", ...process.argv.slice(2)], { cwd: root, stdio: "inherit" });
if (push.status !== 0) {
  const code = push.status ?? 1;
  console.error(`\n[push] git push failed (exit ${code})`);
  process.exit(code);
}
console.log("[push] pushed");
