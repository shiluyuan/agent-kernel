import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createAgentHost, openPostgresStore, openSqliteStore } from "../bindings/host/dist/index.mjs";

const scope = { ownerId: "team", sessionId: "shared" };
const input = () => ({ clientRequestId: randomUUID(), input: "continue" });
const request = () => ({
  ...scope,
  ...input(),
  executionId: randomUUID(),
  runId: randomUUID(),
  epoch: "1",
});

async function fixture(t, db) {
  let open, query;
  const cleanup = [];
  t.after(async () => {
    for (const fn of cleanup.reverse()) await fn();
  });
  if (db === "SQLite") {
    const dir = await mkdtemp(join(tmpdir(), "lease-deadline-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "host.sqlite");
    const control = new DatabaseSync(path);
    cleanup.push(() => control.close());
    query = (sql) => control.prepare(sql).all();
    open = () => openSqliteStore(path);
  } else {
    const { Pool } = await import(process.env.AGENT_HOST_TEST_PG_MODULE || "pg");
    const schema = "lease_" + randomUUID().replaceAll("-", "");
    const connectionString = process.env.AGENT_HOST_TEST_PG_URL;
    const pool = new Pool({
      connectionString,
      options: "-c search_path=" + schema,
    });
    cleanup.push(() => pool.end());
    await pool.query("CREATE SCHEMA " + schema);
    cleanup.push(() => pool.query("DROP SCHEMA " + schema + " CASCADE"));
    query = async (sql) => (await pool.query(sql)).rows;
    open = () => openPostgresStore(pool);
  }
  // Start with an old sessions table. Two connections must agree on one migration.
  await query(`CREATE TABLE ak_host_v1_sessions (
    owner_id TEXT NOT NULL, session_id TEXT NOT NULL, title TEXT NOT NULL,
    cursor_seq BIGINT NOT NULL DEFAULT 0, native_id TEXT, active_lease TEXT,
    touched BIGINT NOT NULL, PRIMARY KEY (owner_id,session_id))`);
  await query(`INSERT INTO ak_host_v1_sessions(owner_id,session_id,title,touched)
    VALUES('team','shared','Existing conversation',0)`);
  const [a, b] = await Promise.all([open(), open()]);
  cleanup.push(
    () => a.close(),
    () => b.close(),
  );
  assert.equal((await b.sessions(scope.ownerId))[0].title, "Existing conversation");
  // Advance the apparent age without sleeping or changing the machine clock.
  const age = () => query("UPDATE ak_host_v1_sessions SET touched=touched-5000");
  const ttl = async () => (await query("SELECT lease_ms FROM ak_host_v1_sessions"))[0].lease_ms;
  return { a, b, age, ttl, cleanup };
}

// A quiet native client receives no new activity while another host starts up.
async function runningHost(store, leaseMs, cleanup) {
  const started = Promise.withResolvers();
  const end = Promise.withResolvers();
  const host = await createAgentHost({
    store,
    leaseMs,
    configure: () => ({ execution: { backend: "dsh" }, resume: true }),
    createClient: ({ commitEvent }) => ({
      completion: end.promise,
      async start(spec) {
        const send = async (n, type, data) => {
          const fact = {
            ...spec,
            type,
            data,
            scope: "run",
            runtimeSequence: String(n),
          };
          await commitEvent(fact);
          return fact;
        };
        await send(1, "runtime.session_bound", {
          nativeSessionId: "native-id",
        });
        started.resolve({
          spec,
          finish: async () =>
            end.resolve(
              await send(2, "run.closed", {
                outcome: "succeeded",
                cleanup: "confirmed",
              }),
            ),
        });
      },
      cancel: () => end.reject(Error("stopped")),
      close() {},
    }),
    onError: (error) => started.reject(error),
  });
  cleanup.push(() => host.close());
  return {
    host,
    async start() {
      await host.start(scope, input());
      return started.promise;
    },
  };
}

for (const db of process.env.AGENT_HOST_TEST_PG_URL ? ["SQLite", "PostgreSQL"] : ["SQLite"]) {
  test(
    db + " a shorter Host sweep preserves a live native turn and its continuation",
    async (t) => {
      const { a, b, age, ttl, cleanup } = await fixture(t, db);
      const long = await runningHost(a, 60000, cleanup);
      const first = await long.start();
      assert.equal(Number(await ttl()), 60000);
      await age();
      const short = await runningHost(b, 3000, cleanup);
      assert.equal((await short.host.history(scope)).active?.runId, first.spec.runId);
      await first.finish();
      assert.equal(await ttl(), null);
      const second = await short.start();
      assert.equal(second.spec.nativeSessionId, "native-id");
      assert.equal(Number(await ttl()), 3000);
      await second.finish();
    },
  );

  test(
    db + " renewal, duplicate admission and competing sweepers respect the original TTL",
    async (t) => {
      const { a, b, age, ttl } = await fixture(t, db);
      const initial = { ...request(), leaseMs: 3000 };
      const { lease } = await a.begin(initial);
      assert.equal((await b.begin({ ...initial, leaseMs: 60000 })).created, false);
      await age();
      await a.heartbeat(lease);
      assert.deepEqual(await b.recover({ leaseMs: 60000 }), []);
      await age();
      await a.commit(lease, {
        ...lease,
        type: "private.fact",
        runtimeSequence: "1",
      });
      assert.deepEqual(await b.recover({ leaseMs: 60000 }), []);
      await age();
      const results = await Promise.all([a, b].map((s) => s.recover({ leaseMs: 60000 })));
      assert.deepEqual(results.flat(), [lease]);
      assert.equal(await ttl(), null);
      await assert.rejects(a.heartbeat(lease), { code: "STALE_LEASE" });
      assert.equal((await b.history(scope)).events.length, 1);
    },
  );

  test(
    db + " legacy leases use the relative fallback and explicit cutoffs stay authoritative",
    async (t) => {
      const { a, b, age } = await fixture(t, db);
      for (const leaseMs of [0, -1, 0.1, null, 86400001])
        await assert.rejects(a.begin({ ...request(), leaseMs }), {
          code: "INVALID_INPUT",
        });
      const first = await a.begin(request());
      await age();
      assert.deepEqual(await b.recover({ leaseMs: 60000 }), []);
      assert.deepEqual(await b.recover({ leaseMs: 3000 }), [first.lease]);
      const second = await a.begin({ ...request(), leaseMs: 60000 });
      assert.deepEqual(await b.recover({ before: Number.MAX_SAFE_INTEGER }), [second.lease]);
    },
  );
}

test("unadvertised custom stores keep the legacy start and recovery contract", async () => {
  let observed;
  const store = {
    async begin(request) {
      assert(!Object.hasOwn(request, "leaseMs"));
      return { created: false, lease: request, status: "succeeded" };
    },
    async recover(options) {
      observed = options;
      return [];
    },
  };
  const host = await createAgentHost({
    store,
    configure: () => ({ execution: { backend: "codex" } }),
    createClient: assert.fail,
  });
  try {
    assert.equal(typeof observed.before, "number");
    assert(!Object.hasOwn(observed, "leaseMs"));
    assert.equal((await host.start(scope, input())).created, false);
  } finally {
    await host.close();
  }
});
