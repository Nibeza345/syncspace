import { loadDotEnvIfPresent, loadEnvOrExit, migrateEnvSchema } from "@syncspace/config";
import { createLogger } from "@syncspace/observability";
import { runMigrations } from "../migrate.js";

loadDotEnvIfPresent();
const env = loadEnvOrExit(migrateEnvSchema, { service: "migrate" });
const logger = createLogger({ service: "migrate", level: env.LOG_LEVEL });

try {
  const result = await runMigrations(env.DATABASE_OWNER_URL);
  logger.info(result, "database migrations applied");
} catch (error) {
  logger.error({ err: error }, "database migration failed");
  process.exit(1);
}
