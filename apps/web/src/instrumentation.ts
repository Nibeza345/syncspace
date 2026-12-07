/**
 * Runs once when the Next.js server starts. Validates configuration so that
 * a misconfigured server refuses to start instead of failing on first use.
 */
export async function register(): Promise<void> {
  if (
    process.env.NEXT_RUNTIME !== "nodejs" ||
    process.env.NEXT_PHASE === "phase-production-build"
  ) {
    return;
  }
  const { loadDotEnvIfPresent, loadEnvOrExit, webEnvSchema } = await import("@syncspace/config");
  loadDotEnvIfPresent();
  loadEnvOrExit(webEnvSchema, { service: "web" });
}
