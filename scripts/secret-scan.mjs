// Scans every file git would commit (tracked + untracked, not ignored) for
// credential-shaped strings. Exits 1 and prints file:line for each finding;
// never prints the matched value.
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

// Values containing one of these markers are documented fakes.
const FAKE_MARKERS =
  /local-dev-only|ci-only|fake|example|placeholder|changeme|not-a-real|redacted|\$\{|<[a-z-]+>|\*{3}/i;

const RULES = [
  { name: "private key block", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "AWS access key id", regex: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "GitHub token", regex: /\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  { name: "Slack token", regex: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { name: "Stripe-style live key", regex: /\b[sr]k_live_[A-Za-z0-9]{16,}/ },
  {
    name: "JSON Web Token",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  },
  {
    name: "connection string with password",
    regex:
      /\b(?:postgres(?:ql)?|rediss?|mysql|mongodb(?:\+srv)?|amqps?):\/\/[^\s:@/"'`]*:([^\s@/"'`]+)@/,
    fakeable: true,
  },
  {
    name: "hard-coded credential assignment",
    regex:
      /\b(?:password|passwd|secret|token|api[_-]?key|private[_-]?key)\b["']?\s*[:=]\s*["']([^"'\s]{12,})["']/i,
    fakeable: true,
  },
];

const files = execFileSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  },
)
  .split("\0")
  .filter(Boolean);

const findings = [];
let scanned = 0;
for (const file of files) {
  const absolute = join(root, file);
  let stats;
  try {
    stats = statSync(absolute);
  } catch {
    continue; // deleted in the working tree
  }
  if (!stats.isFile() || stats.size > 5 * 1024 * 1024) continue;
  const buffer = readFileSync(absolute);
  if (buffer.includes(0)) continue; // binary
  scanned += 1;
  const lines = buffer.toString("utf8").split(/\r?\n/);
  lines.forEach((line, index) => {
    for (const rule of RULES) {
      const match = rule.regex.exec(line);
      if (!match) continue;
      if (rule.fakeable && FAKE_MARKERS.test(match[1] ?? match[0])) continue;
      findings.push(`${file}:${index + 1}: ${rule.name}`);
    }
  });
}

if (findings.length > 0) {
  console.error(`secret-scan: ${findings.length} finding(s) in ${scanned} files`);
  for (const finding of findings) console.error(`  ${finding}`);
  process.exit(1);
}
console.log(`secret-scan: no findings in ${scanned} files`);
