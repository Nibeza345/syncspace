import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * ROADMAP M1 criteria 13 and 14 (DESIGN_SYSTEM.md §2, §9): colours are
 * defined once, in tokens.css, and every text and boundary pair meets WCAG
 * 2.2 AA in both themes.
 */

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const TOKENS_FILE = join(SRC, "styles", "tokens.css");
const tokensCss = readFileSync(TOKENS_FILE, "utf8");

function block(selectorPattern: RegExp): Record<string, string> {
  const match = selectorPattern.exec(tokensCss);
  if (match === null) throw new Error(`token block not found: ${selectorPattern}`);
  const start = tokensCss.indexOf("{", match.index) + 1;
  const body = tokensCss.slice(start, tokensCss.indexOf("}", start));
  const tokens: Record<string, string> = {};
  for (const [, name, value] of body.matchAll(/--ss-([\w-]+):\s*([^;]+);/g)) {
    if (name !== undefined && value !== undefined) tokens[name] = value.trim();
  }
  return tokens;
}

const THEMES = {
  light: block(/:root,\s*:root\[data-theme="light"\]\s*\{/),
  dark: block(/:root\[data-theme="dark"\]\s*\{/),
};
const systemDark = block(/:root:not\(\[data-theme\]\)\s*\{/);

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r, g, b] = channels.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
}

export function contrast(a: string, b: string): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((high ?? 0) + 0.05) / ((low ?? 0) + 0.05);
}

const BACKGROUNDS = ["canvas", "surface", "sunken", "hover"];
/** Text pairs: 4.5:1 (WCAG 1.4.3). */
const TEXT_PAIRS: [string, string][] = [
  ...["ink", "ink-muted", "ink-subtle", "danger", "warning", "live"].flatMap((fg) =>
    BACKGROUNDS.map((bg): [string, string] => [fg, bg]),
  ),
  ["ink-inverse", "ink"],
  ["on-danger", "danger"],
  ["live", "live-soft"],
  ["danger", "danger-soft"],
  ["warning", "warning-soft"],
  ["ink-muted", "danger-soft"],
];
/** Boundaries of interactive components and state indicators: 3:1 (WCAG 1.4.11). */
const BOUNDARY_PAIRS: [string, string][] = [
  ...["border-strong", "focus", "live", "danger"].flatMap((fg) =>
    BACKGROUNDS.map((bg): [string, string] => [fg, bg]),
  ),
];

describe("design tokens", () => {
  it("defines the same tokens in both themes, and the system dark theme equals the dark theme", () => {
    expect(Object.keys(THEMES.dark).sort()).toEqual(Object.keys(THEMES.light).sort());
    expect(systemDark).toEqual(THEMES.dark);
  });

  for (const [theme, tokens] of Object.entries(THEMES)) {
    it.each(TEXT_PAIRS)(`${theme}: %s text on %s is at least 4.5:1`, (fg, bg) => {
      expect(contrast(tokens[fg] ?? "", tokens[bg] ?? "")).toBeGreaterThanOrEqual(4.5);
    });
    it.each(BOUNDARY_PAIRS)(`${theme}: %s against %s is at least 3:1`, (fg, bg) => {
      expect(contrast(tokens[fg] ?? "", tokens[bg] ?? "")).toBeGreaterThanOrEqual(3);
    });
  }
});

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(tsx?|css)$/.test(entry) ? [path] : [];
  });
}

/** Colour literals and utilities outside the token system. */
const FORBIDDEN: [string, RegExp][] = [
  ["hex colour", /(?<![\w&/])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/],
  ["colour function", /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color-mix)\(/],
  [
    "Tailwind default palette",
    /\b(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}\b/,
  ],
  [
    "named colour utility",
    /\b(?:bg|text|border|fill|stroke|ring|outline|from|to|via)-(?:white|black)\b/,
  ],
  ["arbitrary colour value", /-\[(?:#|rgb|hsl|oklch|color)/],
];

describe("no hard-coded colours (M1 criterion 13)", () => {
  const files = sourceFiles(SRC).filter((file) => file !== TOKENS_FILE);

  it("scans the app's components, features and pages", () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it("uses colours only through the tokens", () => {
    const violations: string[] = [];
    for (const file of files) {
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, index) => {
          for (const [label, pattern] of FORBIDDEN) {
            if (pattern.test(line)) {
              violations.push(`${relative(SRC, file)}:${index + 1} ${label}: ${line.trim()}`);
            }
          }
        });
    }
    expect(violations).toEqual([]);
  });

  it("detects a hard-coded colour (the check is not vacuous)", () => {
    const samples = [
      'className="bg-slate-900"',
      'style={{ color: "#ff0000" }}',
      "color: rgb(0 0 0)",
      'className="text-white"',
      'className="bg-[#123456]"',
    ];
    for (const sample of samples) {
      expect(
        FORBIDDEN.some(([, pattern]) => pattern.test(sample)),
        sample,
      ).toBe(true);
    }
    expect(FORBIDDEN.some(([, pattern]) => pattern.test('href="#main"'))).toBe(false);
  });
});
