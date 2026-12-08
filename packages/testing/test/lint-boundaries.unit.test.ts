import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { beforeAll, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

let eslint: ESLint;

beforeAll(() => {
  eslint = new ESLint({ cwd: ROOT });
});

/** Lints `code` as if it were the file at `path` (nothing is written to disk). */
async function violations(path: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: join(ROOT, path) });
  return (result?.messages ?? [])
    .filter((m) => m.severity === 2)
    .map((m) => `${m.ruleId}: ${m.message}`);
}

// The first lintText call loads the parser and the whole config.
describe("import boundaries (ARCHITECTURE §5)", { timeout: 60_000 }, () => {
  it("apps never import other apps", async () => {
    const byName = await violations(
      "apps/web/src/lib/server/bad.ts",
      'import "@syncspace/realtime";\n',
    );
    expect(byName.join("\n")).toMatch(/no-restricted-imports.*Apps never import other apps/);

    const byPath = await violations(
      "apps/worker/src/bad.ts",
      'import "../../realtime/src/index.js";\n',
    );
    expect(byPath.join("\n")).toMatch(/syncspace\/workspace-relative-imports/);
  });

  it("browser code imports only @syncspace/contracts", async () => {
    const useClient = await violations(
      "apps/web/src/app/widget.tsx",
      '"use client";\nimport { createPool } from "@syncspace/db";\nexport const x = createPool;\n',
    );
    expect(useClient.join("\n")).toMatch(/syncspace\/client-imports.*@syncspace\/db/);

    const feature = await violations(
      "apps/web/src/features/messaging/list.tsx",
      'import { createLogger } from "@syncspace/observability";\nexport const x = createLogger;\n',
    );
    expect(feature.join("\n")).toMatch(/syncspace\/client-imports/);

    const dynamic = await violations(
      "apps/web/src/features/messaging/lazy.ts",
      'export const load = () => import("@syncspace/bus");\n',
    );
    expect(dynamic.join("\n")).toMatch(/syncspace\/client-imports/);
  });

  it("authenticated pages may not opt into caching (ARCHITECTURE §10)", async () => {
    const cached = await violations(
      "apps/web/src/app/(app)/home/cached.tsx",
      '"use cache";\nexport default function Page() {\n  return null;\n}\n',
    );
    expect(cached.join("\n")).toMatch(/no-restricted-syntax.*never cached/);

    const inFunction = await violations(
      "apps/web/src/app/(app)/settings/data.ts",
      'export async function load() {\n  "use cache: private";\n  return 1;\n}\n',
    );
    expect(inFunction.join("\n")).toMatch(/no-restricted-syntax/);

    // Public pages are not covered by the rule.
    expect(
      await violations(
        "apps/web/src/app/(auth)/public.tsx",
        '"use cache";\nexport default function Page() {\n  return null;\n}\n',
      ),
    ).toEqual([]);
  });

  it("only @syncspace/authz compares roles", async () => {
    const bad = [
      [
        "apps/web/src/features/members/row.tsx",
        'export const x = (m: { role: string }) => m.role === "owner";\n',
      ],
      ["packages/core/src/tenancy/x.ts", 'export const x = (role: string) => "admin" !== role;\n'],
      [
        "apps/web/src/app/(app)/w/page.tsx",
        "export const x = (a: { role: string }, b: { role: string }) => a.role === b.role;\n",
      ],
      [
        "packages/core/src/y.ts",
        "export function f(m: { role: string }) {\n  switch (m.role) {\n    default:\n      return 1;\n  }\n}\n",
      ],
    ] as const;
    for (const [path, code] of bad) {
      expect((await violations(path, code)).join("\n"), path).toMatch(
        /syncspace\/no-role-comparison/,
      );
    }
    // Inside the policy module, and null checks elsewhere, are fine.
    expect(
      await violations(
        "packages/authz/src/rules.ts",
        'export const x = (role: string) => role === "owner";\n',
      ),
    ).toEqual([]);
    expect(
      await violations(
        "packages/core/src/z.ts",
        "export const x = (m: { role: string | null }) => m.role !== null;\n",
      ),
    ).toEqual([]);
  });

  it("the type-stripped web server uses only erasable syntax", async () => {
    const cases = [
      "export enum Mode {\n  A,\n}\n",
      "export namespace Edge {\n  export const x = 1;\n}\n",
      "export class Gate {\n  constructor(private readonly limit: number) {}\n}\n",
    ];
    for (const code of cases) {
      const found = await violations("apps/web/server/bad.ts", code);
      expect(found.join("\n"), code).toMatch(/no-restricted-syntax.*not erasable/);
    }
    expect(await violations("apps/web/server/ok.ts", 'export type Mode = "a" | "b";\n')).toEqual(
      [],
    );
  });

  it("browser code may import @syncspace/contracts", async () => {
    expect(
      await violations(
        "apps/web/src/features/messaging/ok.tsx",
        '"use client";\nimport { ERROR_CODES } from "@syncspace/contracts";\nexport const x = ERROR_CODES;\n',
      ),
    ).toEqual([]);
  });

  it("packages import only the packages the dependency table allows", async () => {
    const contracts = await violations(
      "packages/contracts/src/bad.ts",
      'import { newId } from "@syncspace/db";\nexport const x = newId;\n',
    );
    expect(contracts.join("\n")).toMatch(/no-restricted-imports/);

    const dbToCore = await violations("packages/db/src/bad.ts", 'import "@syncspace/core";\n');
    expect(dbToCore.join("\n")).toMatch(/no-restricted-imports/);

    const packageToApp = await violations("packages/core/src/bad.ts", 'import "@syncspace/web";\n');
    expect(packageToApp.join("\n")).toMatch(/no-restricted-imports/);

    expect(
      await violations(
        "packages/core/src/ok.ts",
        'import { newId } from "@syncspace/db";\nexport const x = newId;\n',
      ),
    ).toEqual([]);
  });

  it("infrastructure libraries are imported only by their owning package", async () => {
    const cases: [string, string][] = [
      ["packages/core/src/bad.ts", 'import pg from "pg";\nexport const x = pg;\n'],
      ["apps/worker/src/bad.ts", 'import { sql } from "drizzle-orm";\nexport const x = sql;\n'],
      ["apps/realtime/src/bad.ts", 'import { Redis } from "ioredis";\nexport const x = Redis;\n'],
      [
        "apps/web/src/lib/server/bad.ts",
        'import { PgBoss } from "pg-boss";\nexport const x = PgBoss;\n',
      ],
      [
        "packages/core/src/bad2.ts",
        'import { NextResponse } from "next/server";\nexport const x = NextResponse;\n',
      ],
    ];
    for (const [path, code] of cases) {
      expect((await violations(path, code)).join("\n"), path).toMatch(/no-restricted-imports/);
    }
    expect(
      await violations("packages/db/src/ok.ts", 'import pg from "pg";\nexport const x = pg;\n'),
    ).toEqual([]);
  });
});
