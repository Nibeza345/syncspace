import { createTestDatabase } from "@syncspace/testing";
import { MAIN_PORT, startRealtimeGateway, startWebServer } from "./server";

/**
 * One migrated database for the whole E2E run, a realtime gateway, and the
 * main server on a fixed port, which hands out tickets for that gateway.
 * Both trust X-Forwarded-For so each test can act from its own client IP
 * (see `support/clients.ts`); tests that need other settings start their
 * own server against the same database.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const database = await createTestDatabase();
  process.env.E2E_DATABASE_URL = database.appUrl;
  process.env.E2E_DATABASE_OWNER_URL = database.ownerUrl;
  let gateway;
  let server;
  try {
    gateway = await startRealtimeGateway(database.appUrl);
    process.env.E2E_REALTIME_URL = gateway.wsUrl;
    server = await startWebServer({
      databaseUrl: database.appUrl,
      trustProxy: true,
      port: MAIN_PORT,
      logFile: "main.log",
      realtimeUrl: gateway.wsUrl,
    });
  } catch (error) {
    await gateway?.stop();
    await database.drop();
    throw error;
  }
  // Warm up: the first request creates the Better Auth instance and the
  // database and Redis connections, and the first page load reads the build
  // from disk. Without this, the first tests of a parallel run pay for it.
  for (const path of ["/api/auth/get-session", "/sign-in", "/showcase"]) {
    await fetch(`${server.url}${path}`);
  }
  return async () => {
    await server.stop();
    await gateway.stop();
    await database.drop();
  };
}
