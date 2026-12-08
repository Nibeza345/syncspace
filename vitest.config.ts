import { defineConfig } from "vitest/config";

// Two projects:
//   unit         pure logic, no services needed.
//   integration  real PostgreSQL and Redis (infra/docker/compose.yaml), never mocks.
// Both import workspace packages through their built output, so the `test`
// scripts build the packages first.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          environment: "node",
          include: [
            "packages/*/test/**/*.unit.test.ts",
            "apps/*/test/**/*.unit.test.ts",
            // The policy matrix keeps the name PERMISSIONS.md §7 gives it.
            "packages/authz/test/matrix.test.ts",
          ],
        },
      },
      {
        test: {
          name: "integration",
          environment: "node",
          include: ["packages/*/test/**/*.int.test.ts", "apps/*/test/**/*.int.test.ts"],
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
