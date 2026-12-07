import { defineConfig } from "drizzle-kit";

// Used only by `drizzle-kit generate`, which reads the TypeScript schema and
// writes SQL files. It never connects to a database.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema/index.ts",
  out: "./migrations",
});
