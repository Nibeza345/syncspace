import { defineConfig, devices } from "@playwright/test";
import { MAIN_URL } from "./e2e/support/server";

// Runs against the production build: `pnpm build` first. The global setup
// creates a migrated test database and starts the custom server on MAIN_URL.
export default defineConfig({
  testDir: "./e2e",
  testIgnore: ["**/support/**"],
  globalSetup: "./e2e/support/global-setup.ts",
  fullyParallel: true,
  forbidOnly: process.env.CI !== undefined,
  retries: 0,
  timeout: 60_000,
  // Password hashing is deliberately slow; several workers hash at once.
  expect: { timeout: 10_000 },
  // In CI the github reporter turns failures into public annotations, so a
  // failure can be read without signing in; the HTML report is uploaded as an
  // artifact only when the run fails.
  reporter:
    process.env.CI !== undefined
      ? [["github"], ["list"], ["html", { open: "never" }]]
      : "list",
  use: {
    baseURL: MAIN_URL,
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
