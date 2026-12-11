import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema/index.js";

export type Pool = pg.Pool;
export type Database = NodePgDatabase<typeof schema>;

/** A transaction opened with `db.transaction(...)`. */
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Anything queries can run on: the pool-backed database or a transaction. */
export type Executor = Database | Transaction;

export interface PoolOptions {
  connectionString: string;
  /** Shown in `pg_stat_activity`; use the process name. */
  applicationName: string;
  max?: number;
  connectionTimeoutMs?: number;
}

/**
 * Creates a connection pool. The pool never throws on idle-client errors:
 * they are passed to `onError` so the owning process can log them.
 */
export function createPool(options: PoolOptions, onError?: (error: Error) => void): Pool {
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    application_name: options.applicationName,
    max: options.max ?? 10,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 2000,
    idleTimeoutMillis: 30_000,
  });
  pool.on("error", (error) => onError?.(error));
  return pool;
}

export function createDatabase(pool: Pool): Database {
  return drizzle(pool, { schema });
}

/**
 * Runs `task` with a database bound to ONE connection checked out of the
 * pool behind `db`, and releases it afterwards. Use it for a group of reads
 * that would otherwise each take their own pool connection (for example
 * under `Promise.all`): the statements run one after another on that single
 * connection. No transaction is opened.
 */
export async function withConnection<T>(
  db: Database,
  task: (connection: Database) => Promise<T>,
): Promise<T> {
  const pool = (db as Database & { $client: Pool }).$client;
  const client = await pool.connect();
  try {
    return await task(drizzle(client, { schema }));
  } finally {
    client.release();
  }
}

const POOL_WAIT_TIMEOUT_MESSAGE = "timeout exceeded when trying to connect";

/**
 * True when `error` (or anything in its `cause` chain) is the pool refusing
 * to hand out a connection within `connectionTimeoutMs`: the database is
 * busy, not broken, and the caller may retry.
 */
export function isPoolWaitTimeout(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
    if (current.message === POOL_WAIT_TIMEOUT_MESSAGE) return true;
    current = current.cause;
  }
  return false;
}

/** Health probe: true when a trivial query succeeds. Never throws. */
export async function pingDatabase(pool: Pool): Promise<boolean> {
  try {
    const result = await pool.query("SELECT 1 AS ok");
    return result.rowCount === 1;
  } catch {
    return false;
  }
}

export async function closePool(pool: Pool): Promise<void> {
  await pool.end();
}
