// Removes build output. Cross-platform replacement for `rm -rf`.
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const targets = [];
for (const group of ["apps", "packages"]) {
  for (const entry of readdirSync(join(root, group), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const name of [
      "dist",
      ".next",
      "tsconfig.tsbuildinfo",
      "test-results",
      "playwright-report",
    ]) {
      targets.push(join(root, group, entry.name, name));
    }
  }
}
for (const target of targets) rmSync(target, { recursive: true, force: true });
console.log(`cleaned ${targets.length} paths`);
