// Documentation consistency check (CLAUDE.md quality gate 7).
//
//   - every table named in API.md and REALTIME_PROTOCOL.md exists in SCHEMA.md
//   - every permission in API.md's Permission column is in PERMISSIONS.md
//   - every error code API.md uses is defined in API.md §1.3, and that table
//     matches ERROR_STATUS in @syncspace/contracts
//   - every FR maps to a milestone that exists in ROADMAP.md; every NFR names
//     a milestone that verifies it
//   - no requirement ID is referenced that the PRD does not define
//   - no relative link in a Markdown file points at a missing file
//   - no unfinished-marker text
//
// Prints one line per check and exits 1 when any check finds a problem.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");
const lines = (text) => text.split(/\r?\n/);

let failures = 0;
function report(name, problems, summary) {
  if (problems.length === 0) {
    console.log(`ok    ${name}: ${summary}`);
    return;
  }
  failures += 1;
  console.log(`FAIL  ${name}: ${summary}`);
  for (const problem of problems) console.log(`        ${problem}`);
}

/** Splits a Markdown table row into trimmed cells, ignoring the outer pipes. */
function cells(line) {
  return line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((cell) => cell.trim());
}

function markdownFiles(dir) {
  const out = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...markdownFiles(path));
    else if (entry.name.endsWith(".md")) out.push(path.replaceAll("\\", "/"));
  }
  return out;
}

const schema = read("docs/database/SCHEMA.md");
const api = read("docs/api/API.md");
const realtime = read("docs/api/REALTIME_PROTOCOL.md");
const permissions = read("docs/security/PERMISSIONS.md");
const prd = read("docs/product/PRD.md");
const roadmap = read("docs/ROADMAP.md");

// 1. Tables ------------------------------------------------------------------
const tables = new Set([...schema.matchAll(/^### 4\.\d+ `([a-z_]+)`/gm)].map((m) => m[1]));
{
  const problems = [];
  let used = 0;
  for (const [file, text] of [
    ["docs/api/API.md", api],
    ["docs/api/REALTIME_PROTOCOL.md", realtime],
  ]) {
    // A "table list" cell is a comma-separated list of backticked snake_case
    // names, which is how both documents name the tables an endpoint touches.
    for (const line of lines(text)) {
      if (!line.startsWith("|")) continue;
      for (const cell of cells(line)) {
        const parts = cell.split(",").map((part) => part.trim());
        const isList =
          parts.length > 1 && parts.every((part) => /^`[a-z_]+`(?: \(.*\))?$/.test(part));
        if (!isList) continue;
        for (const [, name] of cell.matchAll(/`([a-z_]+)`/g)) {
          used += 1;
          if (!tables.has(name)) problems.push(`${file}: table \`${name}\` is not in SCHEMA.md`);
        }
      }
    }
  }
  report(
    "tables",
    [...new Set(problems)],
    `${tables.size} defined in SCHEMA.md, ${used} references checked`,
  );
}

// 2. Permissions -------------------------------------------------------------
{
  const named = new Set([...permissions.matchAll(/`([a-z_]+(?:\.[a-z_]+)+)`/g)].map((m) => m[1]));
  const problems = [];
  const used = new Set();
  let header = null;
  for (const line of lines(api)) {
    if (!line.startsWith("|")) {
      header = null;
      continue;
    }
    const row = cells(line);
    if (row.includes("Permission") && row.includes("Method")) {
      header = row;
      continue;
    }
    if (header === null || /^-+$/.test(row[0] ?? "")) continue;
    const cell = row[header.indexOf("Permission")] ?? "";
    for (const [, name] of cell.matchAll(/`([a-z_]+(?:\.[a-z_]+)+)`/g)) {
      used.add(name);
      if (!named.has(name))
        problems.push(`API.md: permission \`${name}\` is not in PERMISSIONS.md`);
    }
  }
  report("permissions", problems, `${used.size} used in API.md, all must be in PERMISSIONS.md`);
}

// 3. Error codes -------------------------------------------------------------
{
  const defined = new Map(
    [...api.matchAll(/^\| (\d{3}) \| `([A-Z_]+)` \|/gm)].map((m) => [m[2], Number(m[1])]),
  );
  const problems = [];
  const used = new Set();
  // Codes appear in an endpoint's "Errors" column, or written as `409 CODE`.
  let header = null;
  for (const line of lines(api)) {
    if (!line.startsWith("|")) {
      header = null;
      continue;
    }
    const row = cells(line);
    if (row.includes("Errors")) {
      header = row;
      continue;
    }
    if (header === null) continue;
    for (const [, code] of (row[header.indexOf("Errors")] ?? "").matchAll(/`([A-Z][A-Z_]+)`/g)) {
      used.add(code);
    }
  }
  for (const [, code] of api.matchAll(/`\d{3} ([A-Z][A-Z_]+)`/g)) used.add(code);
  for (const [, code] of realtime.matchAll(/`\d{3} ([A-Z][A-Z_]+)`/g)) used.add(code);
  for (const code of used) {
    if (!defined.has(code)) problems.push(`API.md uses \`${code}\` but §1.3 does not define it`);
  }
  // The contracts package must carry exactly the same table.
  const source = read("packages/contracts/src/errors.ts");
  const block = /ERROR_STATUS = \{([\s\S]*?)\}/.exec(source)?.[1] ?? "";
  const contract = new Map(
    [...block.matchAll(/([A-Z_]+): (\d{3})/g)].map((m) => [m[1], Number(m[2])]),
  );
  for (const [code, status] of defined) {
    if (contract.get(code) !== status) {
      problems.push(
        `contracts ERROR_STATUS.${code} is ${contract.get(code)}, API.md says ${status}`,
      );
    }
  }
  for (const code of contract.keys()) {
    if (!defined.has(code)) problems.push(`contracts defines ${code}, API.md §1.3 does not`);
  }
  report("error codes", problems, `${defined.size} defined, ${used.size} used, contracts in step`);
}

// 3b. Endpoint catalogue ------------------------------------------------------
// packages/contracts/src/endpoints.ts lists the implemented /api/v1 endpoints
// (generated tests use it). API.md §4.1–§4.6 and §4.9, the implemented
// sections, must list exactly those, with the same permission and rate-limit
// class.
{
  const problems = [];
  const source = read("packages/contracts/src/endpoints.ts");
  const catalogue = new Map(
    [
      ...source.matchAll(
        /method: "([A-Z]+)",\s*path: "([^"]+)",\s*permission: "([^"]+)",\s*rateLimit: "([^"]+)"/g,
      ),
    ].map((m) => [`${m[1]} ${m[2]}`, { permission: m[3], rateLimit: m[4] }]),
  );
  const section = (from, to) => api.slice(api.indexOf(from), api.indexOf(to));
  const implemented =
    section("### 4.1 Account", "### 4.7 ") + section("### 4.9 Realtime tickets", "### 4.10 ");
  const documented = new Map();
  for (const line of implemented.split("\n")) {
    if (!/^\| (GET|POST|PATCH|DELETE) \| `/.test(line)) continue;
    const row = cells(line);
    const first = (cell) => /`([^`]+)`/.exec(cell ?? "")?.[1];
    documented.set(`${row[0]} ${first(row[1])}`, {
      permission: first(row[3]),
      rateLimit: first(row.at(-1)),
    });
  }
  for (const [endpoint, spec] of catalogue) {
    const doc = documented.get(endpoint);
    if (doc === undefined) {
      problems.push(`ENDPOINTS has ${endpoint}, API.md §4.1–§4.6 and §4.9 do not`);
      continue;
    }
    for (const key of ["permission", "rateLimit"]) {
      if (doc[key] !== spec[key]) {
        problems.push(`${endpoint}: ENDPOINTS says ${key} ${spec[key]}, API.md says ${doc[key]}`);
      }
    }
  }
  for (const endpoint of documented.keys()) {
    if (!catalogue.has(endpoint)) problems.push(`API.md lists ${endpoint}, ENDPOINTS does not`);
  }
  report(
    "endpoint catalogue",
    problems,
    `${catalogue.size} endpoints, API.md §4.1–§4.6 and §4.9 in step (permission and rate-limit class)`,
  );
}

// 4. Requirements ------------------------------------------------------------
const milestones = new Set([...roadmap.matchAll(/^## (M\d+|MR) /gm)].map((m) => m[1]));
const frRows = [...prd.matchAll(/^\| (FR-\d{3}) \|.*\| ([^|]+) \|$/gm)];
const nfrRows = [...prd.matchAll(/^\| (NFR-\d{3}) \|.*\| ([^|]+) \|$/gm)];
{
  const problems = [];
  for (const [, id, last] of frRows) {
    const named = last.match(/M\d+|MR/g) ?? [];
    if (named.length === 0) problems.push(`${id} names no milestone`);
    for (const m of named) if (!milestones.has(m)) problems.push(`${id} names unknown ${m}`);
  }
  report("functional requirements", problems, `${frRows.length} FRs, each mapped to a milestone`);
}
{
  const problems = [];
  for (const [, id, last] of nfrRows) {
    const named = last.match(/M\d+|MR/g) ?? [];
    if (named.length === 0 && !/Every milestone/.test(last)) {
      problems.push(`${id} names no verifying milestone`);
    }
    for (const m of named) if (!milestones.has(m)) problems.push(`${id} names unknown ${m}`);
  }
  report("non-functional requirements", problems, `${nfrRows.length} NFRs, each verified`);
}

const files = ["README.md", "CLAUDE.md", ...markdownFiles("docs")];
{
  const frs = new Set(frRows.map((m) => m[1]));
  const nfrs = new Set(nfrRows.map((m) => m[1]));
  const problems = [];
  for (const file of files) {
    const text = read(file);
    for (const [id] of text.matchAll(/(?<![A-Z])N?FR-\d{3}/g)) {
      const known = id.startsWith("N") ? nfrs.has(id) : frs.has(id);
      if (!known) problems.push(`${file}: ${id} is not defined in the PRD`);
    }
  }
  report("requirement IDs", [...new Set(problems)], `references in ${files.length} files`);
}

// 5. Links -------------------------------------------------------------------
{
  const problems = [];
  let count = 0;
  for (const file of files) {
    // Code blocks and inline code are not links, even when they look like one.
    const text = read(file)
      .replace(/```[\s\S]*?```/g, "")
      .replace(/`[^`\n]*`/g, "");
    for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^(https?:|mailto:|#)/.test(target)) continue;
      count += 1;
      const path = decodeURIComponent(target.split("#")[0] ?? "");
      const resolved = normalize(join(root, dirname(file), path));
      if (!existsSync(resolved)) {
        problems.push(`${file}: link to ${relative(root, resolved).replaceAll("\\", "/")}`);
      }
    }
  }
  report("links", problems, `${count} relative links in ${files.length} files`);
}

// 6. Unfinished markers ------------------------------------------------------
{
  const problems = [];
  for (const file of files) {
    lines(read(file)).forEach((line, index) => {
      if (/\b(TODO|TBD|FIXME|XXX)\b/.test(line) || /lorem ipsum/i.test(line)) {
        problems.push(`${file}:${index + 1}`);
      }
    });
  }
  report("unfinished markers", problems, `${files.length} files scanned`);
}

if (failures > 0) {
  console.log(`\ncheck-docs: ${failures} check(s) failed`);
  process.exit(1);
}
console.log("\ncheck-docs: all checks passed");
