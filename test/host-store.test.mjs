import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openSqliteStore, openPostgresStore } from "../bindings/host/store.mjs";

const request = {
  ownerId: "owner",
  sessionId: "shared",
  runId: "one",
  executionId: "exec",
  epoch: "1",
  clientRequestId: "click",
  input: "体验🌱".repeat(20),
  events: [{ type: "started" }],
};
const next = { ...request, clientRequestId: "next", epoch: "2", runId: "two" };
const fact = (lease, n = 1) => ({
  ...lease,
  type: "message.delta",
  runtimeSequence: String(n),
  data: { key: "private", text: "one" },
});
const call = { operationId: "op", callId: "1", tool: "save", input: { value: 1 } };

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), "host-db-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "test.sqlite");
}

async function connect(t, kind) {
  let open;
  if (kind === "SQLite") {
    const path = await temporary(t);
    open = () => openSqliteStore(path);
  } else {
    const { Pool } = await import(process.env.AGENT_HOST_TEST_PG_MODULE || "pg");
    const schema = "host_test_" + randomUUID().replaceAll("-", "");
    const connectionString = process.env.AGENT_HOST_TEST_PG_URL;
    const admin = new Pool({ connectionString });
    const pool = new Pool({ connectionString, options: "-c search_path=" + schema });
    t.after(async () => {
      await pool.end();
      try {
        await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
      } finally {
        await admin.end();
      }
    });
    await admin.query("CREATE SCHEMA " + schema);
    open = () => openPostgresStore(pool);
  }
  const stores = await Promise.all([open(), open()]);
  t.after(() => Promise.all(stores.map((store) => store.close())));
  return stores;
}

const actor = { ownerId: request.ownerId, sessionId: request.sessionId, actorId: "writer" };
function injection(ops, runId, clientRequestId, options = {}) {
  return ops.enqueue(actor, {
    kind: "injection",
    signature: clientRequestId,
    body: { runId, clientRequestId, text: "message-" + clientRequestId },
    receipt: {
      clientRequestId, runId, sessionId: actor.sessionId,
      state: "submitted", delivery: "deferred",
    },
    ttl: 60_000,
    ...options,
  });
}

for (const db of process.env.AGENT_HOST_TEST_PG_URL ? ["SQLite", "PostgreSQL"] : ["SQLite"]) {
  test(db + " reserves distinct positions for simultaneous next turns", async (t) => {
    const [a, b] = await connect(t, db);
    const enqueue = (store, clientRequestId, position) => store.operations.enqueue(actor, {
      signature: clientRequestId,
      receipt: { clientRequestId, sessionId: actor.sessionId, state: "queued" },
      position,
      ttl: 60_000,
    });
    await enqueue(a, "original");
    const revision = await a.operations.queueRevision(actor);
    await Promise.all([enqueue(a, "first", "next"), enqueue(b, "second", "next")]);
    const rows = await a.operations.queued(actor);
    assert.equal(rows.length, 3);
    assert.equal(rows[2].clientRequestId, "original");
    assert.ok(rows[0].createdAt < rows[1].createdAt && rows[1].createdAt < rows[2].createdAt);
    assert.ok((await a.operations.queueRevision(actor)) >= revision + 2);
  });

  test(db + " filters the injection inbox by run before applying the page limit", async (t) => {
    const [{ operations: ops }] = await connect(t, db);
    for (let i = 0; i < 128; i++) await injection(ops, "old", "old-" + i);
    await injection(ops, "new", "first");
    await injection(ops, "new", "second");
    const page = await ops.promptInjections(actor, "new", 1);
    assert.deepEqual(page.map((item) => item.text), ["message-first"]);
    assert.deepEqual(await ops.promptInjections({ ...actor, actorId: "other" }, "new"), []);
    await assert.rejects(ops.promptInjections(actor, "new", 129), { code: "INVALID_INPUT" });
  });

  test(db + " applies a live injection once and never revives expired requests", async (t) => {
    const [a, b] = await connect(t, db);
    const ops = a.operations;
    const expired = await injection(ops, "r", "old", { ttl: 0, expires: await ops.now() });
    const checkExpired = async (item) => {
      assert.equal((await ops.receipt(actor, item)).state, "expired");
      assert.deepEqual(await ops.promptInjections(actor, item.runId), []);
      await assert.rejects(ops.applyPromptInjection(actor, item), { code: "CONFLICT" });
    };
    await checkExpired(expired);
    const { lease } = await a.begin(request);
    const closed = await injection(ops, lease.runId, "closed", { lease });
    await a.finish(lease, "succeeded");
    await checkExpired(closed);
    await ops.expire();
    await checkExpired(expired);
    await checkExpired(closed);

    const item = await injection(ops, "r", "active");
    await assert.rejects(ops.applyPromptInjection(actor, { ...item, runId: "wrong" }),
      { code: "STALE_LEASE" });
    const applied = { ...item, state: "applied", delivery: "applied" };
    assert.deepEqual(await Promise.all([ops, b.operations].map((db) => db.applyPromptInjection(actor, item))),
      [applied, applied]);
    assert.deepEqual(await ops.applyPromptInjection(actor, item), applied);
    assert.deepEqual(await ops.promptInjections(actor, "r"), []);
  });

  test(db + " isolates owners, deduplicates starts, and fences competing leases", async (t) => {
    const [a, b] = await connect(t, db);
    const results = await Promise.all([
      a.begin(request),
      b.begin({ ...request, executionId: "different" }),
    ]);
    assert.equal(results.filter((run) => run.created).length, 1);
    const { lease } = results[0];
    assert.deepEqual(results[1].lease, lease);
    assert.equal(
      (await b.sessions(request.ownerId))[0].title,
      Array.from(request.input).slice(0, 50).join(""),
    );
    await assert.rejects(a.begin({ ...request, input: "different" }), { code: "CONFLICT" });
    await assert.rejects(b.begin(next), { code: "BUSY" });
    assert.deepEqual(await a.sessions("stranger"), []);
    const other = { ...request, ownerId: "stranger", title: "我的项目" };
    assert.equal((await a.history(other)).cursor, 0);
    const { lease: otherLease } = await b.begin(other);
    assert.equal((await a.claimTool(lease, call)).claimed, true);
    assert.equal((await b.claimTool(otherLease, call)).claimed, true);
    await b.settleTool(otherLease, "op", "succeeded", "other");
    assert.deepEqual(await a.toolReceipt(lease, "op"), { status: "pending" });
    assert.equal((await b.sessions("stranger"))[0].title, other.title);
    const native = "🪐".repeat(512);
    await a.finish(lease, "succeeded", [{ type: "done" }], native);
    assert.equal(await b.finish(lease, "succeeded"), false);
    assert.equal((await b.history(other)).cursor, 1);
    assert.equal((await b.begin(request)).status, "succeeded");
    await assert.rejects(a.begin({ ...next, executionId: lease.executionId, epoch: lease.epoch }), {
      code: "CONFLICT",
    });
    const started = await a.begin(next);
    assert.equal(started.nativeSessionId, native);
    await b.finish(started.lease, "failed", [], "do-not-resume");
    const later = await a.begin({ ...next, runId: "r3", epoch: "3", clientRequestId: "q3" });
    assert.equal(later.nativeSessionId, null);
    await assert.rejects(b.heartbeat(lease), { code: "STALE_LEASE" });
    await assert.rejects(b.commit(lease, fact(lease)), { code: "STALE_LEASE" });
    await assert.rejects(b.begin({ ...request, ownerId: "x\0y" }), { code: "INVALID_INPUT" });
    await assert.rejects(b.history({ ...request, ownerId: "\ud800" }), { code: "INVALID_INPUT" });
    await assert.rejects(b.finish(lease, "failed"), { code: "STALE_LEASE" });
  });

  test(db + " verifies source digests and exposes only a contiguous public cursor", async (t) => {
    const [a, b] = await connect(t, db);
    const { lease } = await a.begin(request);
    const original = fact(lease);
    const reversed = { ...original, data: { text: "one", key: "private" } };
    const projected = [{ type: "reply", sequence: 99 }, { type: "summary" }];
    await assert.rejects(b.commit(lease, fact(lease, 2)), { code: "GAP" });
    await assert.rejects(b.commit(lease, { ...original, sessionId: "not-bound" }), {
      code: "STALE_LEASE",
    });
    const replay = await Promise.all([
      a.commit(lease, original, projected),
      b.commit(lease, reversed, projected),
    ]);
    assert.deepEqual(replay.sort(), [false, true]);
    await assert.rejects(a.commit(lease, { ...original, data: { text: "changed" } }), {
      code: "CONFLICT",
    });
    assert.equal(await b.commit(lease, { ...fact(lease, 2), scope: "session", runId: null }), true);
    const first = await b.history(lease, { limit: 2 });
    assert.deepEqual(first.events, [
      { type: "started", sequence: 1 },
      { type: "reply", sequence: 2 },
    ]);
    assert.equal(first.latest, 3);
    const page = await a.history(lease, { after: first.cursor });
    assert.deepEqual(page.events, [{ type: "summary", sequence: 3 }]);
    assert.equal(page.cursor, 3);
    assert.deepEqual(page.active, lease);
    await assert.rejects(a.history(lease, { after: 4 }), { code: "BAD_CURSOR" });
  });

  test(
    db + " claims one side effect, fences late writes and reconciles an ambiguous receipt",
    async (t) => {
      const [a, b] = await connect(t, db);
      const { lease } = await a.begin(request);
      const claims = await Promise.all([a.claimTool(lease, call), b.claimTool(lease, call)]);
      assert.equal(claims.filter((x) => x.claimed).length, 1);
      await assert.rejects(a.claimTool(lease, { ...call, input: { value: 2 } }), {
        code: "CONFLICT",
      });
      const op2 = { ...call, operationId: "op2" };
      assert.equal((await b.claimTool(lease, op2)).claimed, true);
      await a.settleTool(lease, "op2", "succeeded", { saved: true });
      assert.deepEqual(await b.claimTool(lease, op2), {
        claimed: false,
        status: "succeeded",
        result: { saved: true },
      });
      await a.heartbeat(lease);
      assert.deepEqual(await b.recover({ before: 0 }), []);
      const cutoff = Date.now() + 100;
      const recovered = (
        await Promise.all([a.recover({ before: cutoff }), b.recover({ before: cutoff })])
      ).flat();
      assert.deepEqual(recovered, [lease]);
      assert.equal((await b.begin(request)).status, "interrupted");
      const last = (await a.history(lease)).events.at(-1);
      assert.deepEqual(last, {
        runId: lease.runId,
        type: "host.interrupted",
        data: {},
        sequence: 2,
      });
      assert.deepEqual(await b.toolReceipt(lease, "op"), { status: "unknown" });
      await assert.rejects(a.settleTool(lease, "op", "succeeded"), { code: "STALE_LEASE" });
      await assert.rejects(a.claimTool(lease, call), { code: "STALE_LEASE" });
      assert.equal(await b.reconcileTool(lease, "op", "succeeded", "receipt"), true);
      assert.deepEqual(await a.toolReceipt(lease, "op"), {
        status: "succeeded",
        result: "receipt",
      });
      assert.equal(await a.toolReceipt({ ...lease, ownerId: "other" }, "op"), null);
      const run2 = await b.begin(next);
      assert.equal((await b.claimTool(run2.lease, call)).claimed, true);
      await a.settleTool(run2.lease, "op", "unknown");
      assert.deepEqual(await b.claimTool(run2.lease, call), { claimed: false, status: "unknown" });
    },
  );
}

test("SQLite expires the injection body without guessing the result of a lost delivery", async (t) => {
  const path = await temporary(t);
  const store = await openSqliteStore(path);
  const control = new DatabaseSync(path);
  try {
    const { lease } = await store.begin(request);
    const ops = store.operations;
    const item = await injection(ops, lease.runId, "lost", { lease });
    const [op] = await ops.waiting(lease);
    assert.equal(await ops.claim(lease, op), true);
    await ops.deferPromptInjection(actor, op, op.body);
    assert.equal((await ops.promptInjections(actor, lease.runId)).length, 1);
    control.exec("UPDATE ak_host_v1_operations SET expires=0 WHERE request_id='lost'");
    assert.equal((await ops.receipt(actor, item)).state, "unconfirmed");
    assert.deepEqual(await ops.promptInjections(actor, lease.runId), []);
    await assert.rejects(ops.applyPromptInjection(actor, item), { code: "CONFLICT" });
    await ops.expire();
    assert.equal((await ops.receipt(actor, item)).state, "unconfirmed");
    assert.equal(control.prepare("SELECT body FROM ak_host_v1_operations WHERE request_id='lost'").get().body, null);
  } finally {
    control.close();
    await store.close();
  }
});

test("SQLite retries a transaction aborted between receipt insertion and public projection", async (t) => {
  const path = await temporary(t);
  const store = await openSqliteStore(path);
  const control = new DatabaseSync(path);
  try {
    const { lease } = await store.begin(request);
    control.exec(`CREATE TRIGGER fail_projection BEFORE INSERT ON ak_host_v1_events
      WHEN NEW.seq=3 BEGIN SELECT RAISE(ABORT, 'simulated IO error'); END`);
    const drafts = [{ type: "first" }, { type: "second" }];
    await assert.rejects(store.commit(lease, fact(lease), drafts), /simulated IO error/);
    assert.equal((await store.history(lease)).cursor, 1);
    control.exec("DROP TRIGGER fail_projection");
    assert.equal(await store.commit(lease, fact(lease), drafts), true);
    assert.equal((await store.history(lease)).cursor, 3);
  } finally {
    control.close();
    await store.close();
  }
});

test("SQLite survives SIGKILL after commit and before acknowledgement", async (t) => {
  const path = await temporary(t);
  const module = new URL("../bindings/host/store.mjs", import.meta.url);
  const killed = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import {openSqliteStore} from ${JSON.stringify(module.href)};
    const store=await openSqliteStore(${JSON.stringify(path)});
    const {lease}=await store.begin(${JSON.stringify(request)});
    await store.claimTool(lease,${JSON.stringify(call)});
    await store.commit(lease,(${fact.toString()})(lease),[{type:"visible"}]);
    process.kill(process.pid,"SIGKILL");
  `,
    ],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.equal(killed.signal, "SIGKILL", killed.stderr);
  assert.ifError(killed.error);
  const store = await openSqliteStore(path);
  try {
    const { lease, created } = await store.begin(request);
    assert.equal(created, false);
    assert.equal(await store.commit(lease, fact(lease), [{ type: "duplicate" }]), false);
    assert.equal((await store.history(lease)).cursor, 2);
    assert.equal((await store.claimTool(lease, call)).claimed, false);
    await store.recover({ before: Date.now() + 100 });
    assert.deepEqual(await store.toolReceipt(lease, "op"), { status: "unknown" });
  } finally {
    await store.close();
  }
});

if (process.env.AGENT_HOST_TEST_PG_URL) {
  test("PostgreSQL reopening a live store never requests index DDL locks on active tables", async () => {
    const { Pool } = await import(process.env.AGENT_HOST_TEST_PG_MODULE || "pg");
    const connectionString = process.env.AGENT_HOST_TEST_PG_URL;
    const schema = "host_live_" + randomUUID().replaceAll("-", "");
    const pool = new Pool({ connectionString, options: "-c search_path=" + schema });
    await pool.query("CREATE SCHEMA " + schema);
    try {
      await openPostgresStore(pool);
      // A real writer keeps this lock until its transaction commits. Reopening
      // must proceed without either waiting for it or blocking a later write.
      const writer = await pool.connect();
      try {
        await writer.query("BEGIN");
        await writer.query("LOCK TABLE ak_host_v1_turns IN ROW EXCLUSIVE MODE");
        const newHost = new Pool({
          connectionString,
          options: "-c search_path=" + schema + " -c lock_timeout=1200",
        });
        try {
          await openPostgresStore(newHost);
        } finally {
          await newHost.end();
        }
      } finally {
        await writer.query("ROLLBACK");
        writer.release();
      }
      await pool.query("DROP INDEX ak_host_v1_turn_lookup");
      await openPostgresStore(pool);
      assert.ok((await pool.query("SELECT to_regclass('ak_host_v1_turn_lookup') AS name")).rows[0].name);
    } finally {
      await pool.query("DROP SCHEMA " + schema + " CASCADE");
      await pool.end();
    }
  });
}
