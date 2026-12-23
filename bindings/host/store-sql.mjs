import { supervisorSchema } from "./supervisor-store.mjs";
import { memorySchema } from "./store-memories.mjs";
import { operationsSchema } from "./operations.mjs";
import { workspaceSchema } from "./store-workspace-index.mjs";

// Keep the indexed expression identical to the automatic recovery predicate.
// Rows created without an owner TTL retain their original touched timestamp.
export const deadline = "touched + COALESCE(lease_ms, 0)";
const duration = "lease_ms BIGINT CHECK (lease_ms BETWEEN 1 AND 86400000)";
const migrateDuration = "ALTER TABLE ak_host_v1_sessions ADD COLUMN " + duration;

// Identical schema and lock order for both backends. The owner is authenticated
// by the caller. Private worker frames and tool inputs are never journalled.
const schema = [
  `CREATE TABLE IF NOT EXISTS ak_host_v1_sessions (
     owner_id TEXT NOT NULL, session_id TEXT NOT NULL,
     title TEXT NOT NULL, cursor_seq BIGINT NOT NULL DEFAULT 0,
     native_id TEXT, active_lease TEXT, touched BIGINT NOT NULL, ${duration},
     PRIMARY KEY (owner_id, session_id))`,
  `CREATE INDEX IF NOT EXISTS ak_host_v1_expiry
     ON ak_host_v1_sessions(touched) WHERE active_lease IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS ak_host_v1_deadline
     ON ak_host_v1_sessions((${deadline})) WHERE active_lease IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS ak_host_v1_native_resume (
     owner_id TEXT NOT NULL, session_id TEXT NOT NULL,
     binding_hash TEXT NOT NULL, native_id TEXT,
     lease_key TEXT, through_seq BIGINT NOT NULL,
     PRIMARY KEY (owner_id, session_id))`,
  `CREATE TABLE IF NOT EXISTS ak_host_v1_runs (
     lease_key TEXT PRIMARY KEY, owner_id TEXT NOT NULL, session_id TEXT NOT NULL,
     run_id TEXT NOT NULL, execution_id TEXT NOT NULL, epoch TEXT NOT NULL,
     request_id TEXT NOT NULL, input_hash TEXT NOT NULL, status TEXT NOT NULL,
     through_seq TEXT NOT NULL DEFAULT '0',
     UNIQUE (owner_id, session_id, request_id))`,
  `CREATE TABLE IF NOT EXISTS ak_host_v1_sources (
     lease_key TEXT NOT NULL, source_seq TEXT NOT NULL, digest TEXT NOT NULL,
     PRIMARY KEY (lease_key, source_seq))`,
  `CREATE TABLE IF NOT EXISTS ak_host_v1_events (
     owner_id TEXT NOT NULL, session_id TEXT NOT NULL,
     seq BIGINT NOT NULL, payload TEXT NOT NULL,
     PRIMARY KEY (owner_id, session_id, seq))`,
  `CREATE TABLE IF NOT EXISTS ak_host_v1_tools (
     lease_key TEXT NOT NULL, operation_id TEXT NOT NULL, request_hash TEXT NOT NULL,
     status TEXT NOT NULL, result TEXT, PRIMARY KEY (lease_key, operation_id))`,
  ...workspaceSchema,
  ...memorySchema,
  ...supervisorSchema,
  ...operationsSchema,
];

// SQLite's synchronous busy handler must not spin while the current writer is
// awaiting a JS microtask on the same thread. Never run user callbacks here.
let sqliteTail = Promise.resolve();
function serialized(task) {
  const pending = sqliteTail.then(task);
  sqliteTail = pending.catch(() => {});
  return pending;
}

export async function sqlite(filename) {
  const { DatabaseSync } = await import("node:sqlite");
  return serialized(() => {
    const db = new DatabaseSync(filename);
    try {
      db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
      db.exec("BEGIN IMMEDIATE");
      const columns = db.prepare("PRAGMA table_info(ak_host_v1_sessions)").all();
      if (columns.length && !columns.some((column) => column.name === "lease_ms"))
        db.exec(migrateDuration);
      for (const sql of schema) db.exec(sql);
      db.exec("COMMIT");
    } catch (error) {
      db.close();
      throw error;
    }
    const query = (sql, ...params) => db.prepare(sql).all(...params);
    return {
      lock: "",
      now: "CAST(unixepoch('subsec') * 1000 AS INTEGER)",
      transaction(work, readOnly = false) {
        return serialized(async () => {
          db.exec(readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
          try {
            const result = await work(query);
            db.exec("COMMIT");
            return result;
          } catch (error) {
            if (db.isTransaction) db.exec("ROLLBACK");
            throw error;
          }
        });
      },
      close: () => serialized(() => db.close()),
    };
  });
}

export async function postgres(pool) {
  // The application owns the pool. Each transaction uses one checked-out client.
  const transaction = async (work, readOnly = false) => {
    const client = await pool.connect();
    let discard;
    try {
      await client.query(
        readOnly
          ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
          : "BEGIN ISOLATION LEVEL READ COMMITTED",
      );
      const value = await work(async (sql, ...params) => {
        let i = 0;
        const text = sql.replaceAll("?", () => "$" + ++i);
        return (await client.query(text, params)).rows;
      });
      await client.query("COMMIT");
      return value;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (failure) {
        discard = failure;
      }
      throw error;
    } finally {
      client.release(discard);
    }
  };
  await transaction(async (query) => {
    // CREATE ... IF NOT EXISTS alone can race on a fresh PostgreSQL catalog.
    await query("SELECT pg_advisory_xact_lock(1634424947, 1)");
    // Even CREATE INDEX IF NOT EXISTS takes a ShareLock on the table.
    // A second host opening while a turn was being saved could deadlock
    // against existing writers. Only create missing objects under this lock.
    const existing = new Set(
      (await query(
        `SELECT c.relname FROM pg_catalog.pg_class c
           JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname=current_schema() AND left(c.relname,11)='ak_host_v1_'`,
      )).map((row) => row.relname),
    );
    if (existing.has("ak_host_v1_sessions")) {
      // Check the catalog before issuing ALTER. Even ADD COLUMN IF NOT EXISTS
      // would request ACCESS EXCLUSIVE on every service startup.
      const column = await query(
        `SELECT 1 FROM pg_catalog.pg_attribute
         WHERE attrelid='ak_host_v1_sessions'::regclass
           AND attname='lease_ms' AND NOT attisdropped`,
      );
      if (!column.length) await query(migrateDuration);
    }
    for (const sql of schema) {
      const name = /^CREATE (?:TABLE|INDEX) IF NOT EXISTS (ak_host_v1_[a-z0-9_]+)\b/.exec(sql)?.[1];
      if (!name || !existing.has(name)) await query(sql);
    }
  });
  return {
    lock: " FOR UPDATE",
    now: "CAST(EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS BIGINT)",
    transaction,
    close: async () => {},
  };
}
