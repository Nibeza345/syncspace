import { loadDotEnvIfPresent, loadEnvOrExit, migrateEnvSchema } from "@syncspace/config";
import { APP_ROLE } from "@syncspace/db/migrate";
import { installJobsSchema } from "../index.js";

loadDotEnvIfPresent();
const env = loadEnvOrExit(migrateEnvSchema, { service: "migrate-jobs" });

const line = (level: string, msg: string, extra: Record<string, unknown> = {}): void => {
  process.stdout.write(
    JSON.stringify({
      level,
      time: new Date().toISOString(),
      service: "migrate-jobs",
      ...extra,
      msg,
    }) + "\n",
  );
};

try {
  const result = await installJobsSchema(env.DATABASE_OWNER_URL, APP_ROLE);
  line("info", "job queue schema installed", result);
} catch (error) {
  line("error", "job queue schema installation failed", {
    errorType: error instanceof Error ? error.name : "unknown",
    errorMessage: error instanceof Error ? error.message : "unknown",
  });
  process.exit(1);
}
