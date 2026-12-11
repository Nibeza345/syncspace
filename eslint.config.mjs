// ESLint flat config.
//
// Besides the typescript-eslint recommended set, this file enforces the module
// boundaries of docs/architecture/ARCHITECTURE.md §5:
//   - packages import only the packages their row in §5.1 allows;
//   - apps never import other apps, packages never import apps;
//   - infrastructure libraries have exactly one owner (§5.2 rule 4);
//   - browser code imports only @syncspace/contracts (§5.2 rule 3).
// packages/testing/test/lint-boundaries.unit.test.ts proves violations fail.
import path from "node:path";
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

const PACKAGES = {
  contracts: [],
  config: [],
  observability: ["config"],
  db: ["config", "observability"],
  authz: ["contracts", "db"],
  bus: ["contracts", "config", "observability"],
  jobs: ["contracts", "db", "config"],
  core: ["contracts", "db", "authz", "bus", "jobs", "observability"],
  // Test-only harness: may import any package.
  testing: ["contracts", "config", "observability", "db", "authz", "bus", "jobs", "core"],
};
const APPS = ["web", "realtime", "worker"];
const PACKAGE_NAMES = Object.keys(PACKAGES);

// Library -> the only workspace directories allowed to import it.
const EXCLUSIVE_LIBRARIES = {
  "drizzle-orm": ["packages/db"],
  pg: ["packages/db", "packages/testing"],
  ioredis: ["packages/bus"],
  "pg-boss": ["packages/jobs"],
  ws: ["apps/realtime", "packages/testing"],
  next: ["apps/web"],
  "better-auth": ["apps/web"],
};

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const moduleRegex = (name) => `^${escapeRegex(name)}(/|$)`;

/**
 * Builds the `no-restricted-imports` options for one workspace directory.
 * `allowed` lists the @syncspace packages the directory may import.
 */
function restrictions(directory, allowed, { isApp }) {
  const patterns = [];
  for (const name of PACKAGE_NAMES) {
    if (allowed.includes(name)) continue;
    patterns.push({
      regex: moduleRegex(`@syncspace/${name}`),
      message: `${directory} may not import @syncspace/${name} (ARCHITECTURE §5.1).`,
    });
  }
  for (const app of APPS) {
    if (directory === `apps/${app}`) continue;
    patterns.push({
      regex: moduleRegex(`@syncspace/${app}`),
      message: isApp ? "Apps never import other apps." : "Packages never import apps.",
    });
  }
  for (const [library, owners] of Object.entries(EXCLUSIVE_LIBRARIES)) {
    if (owners.includes(directory)) continue;
    patterns.push({
      regex: moduleRegex(library),
      message: `Only ${owners[0]} imports ${library} (ARCHITECTURE §5.2 rule 4).`,
    });
  }
  return ["error", { patterns }];
}

const boundaryConfigs = [];
for (const [name, allowed] of Object.entries(PACKAGES)) {
  const directory = `packages/${name}`;
  boundaryConfigs.push({
    files: [`${directory}/src/**/*.{ts,tsx}`, `${directory}/*.{ts,mjs}`],
    rules: {
      "no-restricted-imports": restrictions(directory, [...allowed, name], { isApp: false }),
    },
  });
  // Tests may use the harness and any package, never an app.
  boundaryConfigs.push({
    files: [`${directory}/test/**/*.{ts,tsx}`],
    rules: { "no-restricted-imports": restrictions(directory, PACKAGE_NAMES, { isApp: false }) },
  });
}
for (const app of APPS) {
  const directory = `apps/${app}`;
  const runtime = PACKAGE_NAMES.filter((name) => name !== "testing");
  boundaryConfigs.push({
    files: [
      `${directory}/src/**/*.{ts,tsx}`,
      `${directory}/server/**/*.ts`,
      `${directory}/*.{ts,mjs}`,
    ],
    rules: { "no-restricted-imports": restrictions(directory, runtime, { isApp: true }) },
  });
  boundaryConfigs.push({
    files: [`${directory}/test/**/*.{ts,tsx}`, `${directory}/e2e/**/*.ts`],
    rules: { "no-restricted-imports": restrictions(directory, PACKAGE_NAMES, { isApp: true }) },
  });
}

/** Calls `visit(node, specifier)` for every static, dynamic and CommonJS import. */
function importVisitors(visit) {
  const fromSource = (node) => {
    if (node.source && typeof node.source.value === "string") visit(node, node.source.value);
  };
  return {
    ImportDeclaration: fromSource,
    ExportNamedDeclaration: fromSource,
    ExportAllDeclaration: fromSource,
    ImportExpression: fromSource,
    CallExpression(node) {
      const [first] = node.arguments;
      if (
        node.callee.type === "Identifier" &&
        node.callee.name === "require" &&
        first?.type === "Literal" &&
        typeof first.value === "string"
      ) {
        visit(node, first.value);
      }
    },
  };
}

const syncspacePlugin = {
  rules: {
    // Browser code = a file with the "use client" directive, or anything under
    // apps/web/src/features or apps/web/src/components.
    "client-imports": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          forbidden:
            "Browser code may import only @syncspace/contracts from the shared packages and no server module, not '{{source}}'.",
        },
      },
      create(context) {
        const filename = context.filename.replaceAll("\\", "/");
        let isBrowser = /\/apps\/web\/src\/(features|components)\//.test(filename);
        const forbidden = (source) =>
          /^@syncspace\/(?!contracts(\/|$))/.test(source) || /(^|\/)lib\/server(\/|$)/.test(source);
        return {
          Program(node) {
            if (isBrowser) return;
            isBrowser = node.body.some(
              (statement) =>
                statement.type === "ExpressionStatement" &&
                statement.expression.type === "Literal" &&
                statement.expression.value === "use client",
            );
          },
          ...importVisitors((node, source) => {
            if (isBrowser && forbidden(source)) {
              context.report({ node, messageId: "forbidden", data: { source } });
            }
          }),
        };
      },
    },
    // Only @syncspace/authz turns roles into decisions (ADR 0005,
    // PERMISSIONS §1). Elsewhere, comparing a role to a role name, or a
    // `.role` value to anything but null, is reported. Data access may still
    // filter by role through query builders (they are calls, not comparisons).
    "no-role-comparison": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          forbidden:
            "Do not compare roles outside @syncspace/authz; ask the policy (can/check*, permissions, actions).",
        },
      },
      create(context) {
        const ROLE_NAMES = new Set(["owner", "admin", "member", "guest"]);
        const ROLE_PROPERTIES = new Set(["role", "actorRole", "workspaceRole", "orgRole"]);
        const isRoleName = (node) =>
          (node.type === "Literal" && ROLE_NAMES.has(node.value)) ||
          (node.type === "TemplateLiteral" &&
            node.expressions.length === 0 &&
            ROLE_NAMES.has(node.quasis[0]?.value.cooked));
        const isRoleProperty = (node) =>
          node.type === "MemberExpression" &&
          !node.computed &&
          node.property.type === "Identifier" &&
          ROLE_PROPERTIES.has(node.property.name);
        const isNullish = (node) =>
          (node.type === "Literal" && node.value === null) ||
          (node.type === "Identifier" && node.name === "undefined");
        return {
          BinaryExpression(node) {
            if (!["===", "!==", "==", "!="].includes(node.operator)) return;
            const sides = [node.left, node.right];
            const roleName = sides.some(isRoleName);
            const roleProperty = sides.some(isRoleProperty) && !sides.some(isNullish);
            if (roleName || roleProperty) context.report({ node, messageId: "forbidden" });
          },
          SwitchStatement(node) {
            if (isRoleProperty(node.discriminant)) {
              context.report({ node, messageId: "forbidden" });
            }
          },
        };
      },
    },
    // No HTML string ever becomes markup in the web app (THREAT_MODEL: stored
    // XSS). User content is rendered as React text children only. The rule
    // forbids every way to hand a string to the HTML parser:
    // `dangerouslySetInnerHTML` (as a JSX attribute or a props key),
    // `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write(ln)`,
    // `createContextualFragment`, `DOMParser#parseFromString` and
    // `setHTMLUnsafe`. The only exception is a `<script nonce=…>` whose
    // content is a constant of our own, in the files listed in `allow`.
    "no-inner-html": {
      meta: {
        type: "problem",
        schema: [
          {
            type: "object",
            properties: { allow: { type: "array", items: { type: "string" } } },
            additionalProperties: false,
          },
        ],
        messages: {
          forbidden:
            "'{{name}}' turns a string into markup. Render text as React children; HTML is never parsed or injected in apps/web/src.",
          notNonceScript:
            "In this file dangerouslySetInnerHTML is allowed only on a <script nonce={…}> with an identifier (a constant) as its content.",
        },
      },
      create(context) {
        const filename = context.filename.replaceAll("\\", "/");
        const allow = context.options[0]?.allow ?? [];
        const allowedFile = allow.some((suffix) => filename.endsWith(`/${suffix}`));
        const SINK_PROPERTIES = new Set(["innerHTML", "outerHTML"]);
        const SINK_METHODS = new Set([
          "insertAdjacentHTML",
          "write",
          "writeln",
          "createContextualFragment",
          "parseFromString",
          "setHTMLUnsafe",
          "parseHTMLUnsafe",
        ]);
        const nameOfKey = (node) =>
          node.type === "Identifier"
            ? node.name
            : node.type === "Literal" && typeof node.value === "string"
              ? node.value
              : null;
        const isNonceScript = (attribute) => {
          const element = attribute.parent;
          if (element?.type !== "JSXOpeningElement") return false;
          if (element.name.type !== "JSXIdentifier" || element.name.name !== "script") return false;
          const hasNonce = element.attributes.some(
            (other) => other.type === "JSXAttribute" && other.name.name === "nonce",
          );
          // The content must be `{{ __html: SOME_CONSTANT }}`: never an expression built here.
          const value = attribute.value;
          const object = value?.type === "JSXExpressionContainer" ? value.expression : undefined;
          const html =
            object?.type === "ObjectExpression" && object.properties.length === 1
              ? object.properties[0]
              : undefined;
          const constant =
            html?.type === "Property" &&
            nameOfKey(html.key) === "__html" &&
            html.value.type === "Identifier";
          return hasNonce && constant;
        };
        return {
          JSXAttribute(node) {
            if (node.name.name !== "dangerouslySetInnerHTML") return;
            if (allowedFile) {
              if (!isNonceScript(node)) context.report({ node, messageId: "notNonceScript" });
              return;
            }
            context.report({
              node,
              messageId: "forbidden",
              data: { name: "dangerouslySetInnerHTML" },
            });
          },
          Property(node) {
            const name = node.computed ? null : nameOfKey(node.key);
            if (
              name === "dangerouslySetInnerHTML" ||
              name === "innerHTML" ||
              name === "outerHTML"
            ) {
              context.report({ node, messageId: "forbidden", data: { name } });
            }
          },
          MemberExpression(node) {
            const name = node.computed
              ? node.property.type === "Literal"
                ? node.property.value
                : null
              : node.property.name;
            if (typeof name !== "string") return;
            if (SINK_PROPERTIES.has(name) || name === "dangerouslySetInnerHTML") {
              context.report({ node, messageId: "forbidden", data: { name } });
              return;
            }
            const called = node.parent?.type === "CallExpression" && node.parent.callee === node;
            if (!called || !SINK_METHODS.has(name)) return;
            // `write` is a common method name: only `document.write(ln)` is the sink.
            if (
              (name === "write" || name === "writeln") &&
              !(node.object.type === "Identifier" && node.object.name === "document")
            ) {
              return;
            }
            context.report({ node, messageId: "forbidden", data: { name } });
          },
        };
      },
    },
    // A relative import may not leave its own workspace package, which would
    // bypass the name-based rules above.
    "workspace-relative-imports": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          forbidden:
            "Relative import '{{source}}' leaves {{root}}. Import other packages by name; apps never import other apps.",
        },
      },
      create(context) {
        const filename = context.filename.replaceAll("\\", "/");
        const match = /^(.*\/((?:apps|packages)\/[^/]+))\//.exec(filename);
        if (!match) return {};
        const [, absoluteRoot, root] = match;
        return importVisitors((node, source) => {
          if (!source.startsWith(".")) return;
          const target = path.posix.normalize(
            path.posix.join(path.posix.dirname(filename), source),
          );
          if (target !== absoluteRoot && !target.startsWith(`${absoluteRoot}/`)) {
            context.report({ node, messageId: "forbidden", data: { source, root } });
          }
        });
      },
    },
  },
};

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.next/**",
      "**/next-env.d.ts",
      "**/test-results/**",
      "**/playwright-report/**",
      "packages/db/migrations/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    plugins: { syncspace: syncspacePlugin },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports" }],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "syncspace/workspace-relative-imports": "error",
    },
  },
  {
    files: ["apps/web/src/**/*.{ts,tsx}"],
    languageOptions: { globals: { ...globals.browser, ...globals.node } },
    rules: {
      "syncspace/client-imports": "error",
      // The two files whose nonce scripts must run before React does: the
      // theme script and the invitation-fragment script. Nothing else.
      "syncspace/no-inner-html": [
        "error",
        { allow: ["apps/web/src/app/layout.tsx", "apps/web/src/app/(auth)/invite/page.tsx"] },
      ],
    },
  },
  // Role comparisons belong to the policy module (ROADMAP M2 risk table).
  {
    files: ["apps/*/src/**/*.{ts,tsx}", "apps/*/server/**/*.ts", "packages/*/src/**/*.{ts,tsx}"],
    ignores: ["packages/authz/**"],
    rules: { "syncspace/no-role-comparison": "error" },
  },
  // Authenticated pages are rendered per request and never cached
  // (ARCHITECTURE §10): no "use cache" directive of any kind under (app)/.
  {
    files: ["apps/web/src/app/\\(app\\)/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "ExpressionStatement[directive=/^use cache/]",
          message: "Authenticated pages are never cached (ARCHITECTURE §10).",
        },
      ],
    },
  },
  // apps/web/server runs through Node's type stripping (ARCHITECTURE §15.5):
  // only erasable TypeScript syntax works there. apps/web/tsconfig.json also
  // sets erasableSyntaxOnly; this rule keeps the guarantee if it changes.
  {
    files: ["apps/web/server/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "TSEnumDeclaration",
          message: "Enums are not erasable; Node's type stripping cannot run them.",
        },
        {
          selector: "TSModuleDeclaration[kind!='global']",
          message: "Namespaces are not erasable; Node's type stripping cannot run them.",
        },
        {
          selector: "TSParameterProperty",
          message: "Parameter properties are not erasable; assign the field in the constructor.",
        },
      ],
    },
  },
  ...boundaryConfigs,
);
