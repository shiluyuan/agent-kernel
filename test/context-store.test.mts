import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createSessionContext, createContextStore } from "../bindings/node/dist/context.mjs";

const scope = { tenantId: "t", subjectId: "me", sessionId: "s", workspaceRef: "w", policyRef: "p" };
const spec = { sessionId: "s", workspaceRef: "w", policyRef: "p" };
const turn = (n) => ({ id: String(n), user: "q" + n, assistant: "answer" + n });
function fixture(t, n = 0) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const context = createSessionContext(scope);
  const store = createContextStore(db);
  for (let i = 1; i <= n; i++) context.append(turn(i));
  return { db, store, context };
}

test("v1 remains readable until migration commits, pages are scoped, ordered and revision fenced", (t) => {
  const { db, store, context } = fixture(t, 6);
  context.remember("language", "中文");
  db.prepare("INSERT INTO agent_context_v1 VALUES(?,9,?)").run(
    JSON.stringify(scope),
    JSON.stringify(context.snapshot()),
  );
  const old = store.load(scope);
  const last = store.loadPage(scope, { limit: 3 });
  assert.deepEqual(last, { revision: 9, totalTurns: 6, nextBefore: 3, turns: [4, 5, 6].map(turn) });
  assert.equal(store.loadPage({ ...scope, tenantId: "other" }), undefined);
  assert.throws(() => store.append(scope, turn(7), 8), /conflict/);
  db.exec("BEGIN");
  assert.equal(store.save(old.context, 9), 10);
  db.exec("ROLLBACK");
  assert.equal(store.load(scope).revision, 9);
  assert.equal(store.append(scope, turn(7), 9), 10);
  assert.equal(db.prepare("SELECT count(*) n FROM agent_context_v1").get().n, 0);
  assert.throws(() => store.loadPage(scope, { expectedRevision: last.revision }), /conflict/);
  const first = store.loadPage(scope, { before: last.nextBefore, limit: 3 });
  assert.deepEqual(first.turns, [1, 2, 3].map(turn));
  assert.equal(first.nextBefore, undefined);
  assert.deepEqual(store.load(scope).context.snapshot().memories, context.snapshot().memories);
  assert.equal(store.append(scope, turn(7), 10), 10);
  assert.throws(
    () => store.append(scope, { ...turn(7), user: "changed" }, 10),
    /identity conflict/,
  );
  assert.throws(() => store.loadPage(scope, { limit: 0 }), /limit/);
  assert.throws(() => store.loadPage(scope, { before: 99 }), /before/);
});

test("append-only saves touch only new rows and never trust a rolled-back revision", (t) => {
  const { db, store, context } = fixture(t, 10);
  store.save(context);
  const peer = store.load(scope).context;
  db.exec("BEGIN");
  context.append(turn(11));
  store.save(context, 1);
  db.exec("ROLLBACK");
  peer.append(turn(12));
  const before = db.prepare("SELECT total_changes() n").get().n;
  store.save(peer, 1);
  assert.equal(db.prepare("SELECT total_changes() n").get().n - before, 2);
  assert.throws(() => store.save(context, 2), /conflict/);
  assert.deepEqual(store.loadPage(scope, { limit: 1 }).turns, [turn(12)]);
  const replacement = createSessionContext(scope);
  replacement.append(turn("new"));
  assert.equal(store.save(replacement, 2), 3);
  assert.deepEqual(store.load(scope).context.snapshot(), replacement.snapshot());
});

test("paged preparation agrees with full preparation and reuses only a disjoint verified prefix", async (t) => {
  const { store, context } = fixture(t, 150);
  context.remember("language", "中文");
  store.save(context);
  const options = { memoryKeys: ["language"], maxMessages: 6, summaryBytes: 40 };
  assert.deepEqual(await store.prepare(scope, spec, options), await context.prepare(spec, options));
  const batches = [];
  const incrementalSummary = {
    key: "model:v1",
    summarize({ turns, previous }) {
      batches.push([turns.length, +turns[0].id, previous]);
      return turns.at(-1).id;
    },
  };
  const prepare = (extra = {}) =>
    store.prepare(scope, spec, { ...options, incrementalSummary, ...extra });
  const result = await prepare();
  assert.deepEqual(
    result,
    await context.prepare(spec, { ...options, summarize: ({ turns }) => turns.at(-1).id }),
  );
  assert.deepEqual(batches, [
    [64, 1, undefined],
    [64, 65, "64"],
    [20, 129, "128"],
  ]);
  batches.length = 0;
  assert.deepEqual(await prepare(), result);
  assert.deepEqual(batches, []);
  context.append(turn(151));
  store.save(context, 1);
  await prepare();
  assert.deepEqual(batches, [[1, 149, "148"]]);
  batches.length = 0;
  const wider = await prepare({ maxMessages: 10 });
  assert.equal(wider.stats.summarizedTurns, 147);
  assert.equal(batches[0][1], 1);
  batches.length = 0;
  store.save(createSessionContext(scope, context.snapshot()), 2);
  await prepare();
  assert.equal(batches[0][1], 1);
  await assert.rejects(prepare({ summaryBytes: 3 }), /budget/);
});

test("async compression cannot checkpoint a stale, aborted or oversized result", async (t) => {
  const { store, context } = fixture(t, 8);
  store.save(context);
  const controller = new AbortController();
  const prepare = (summarize, signal) =>
    store.prepare(scope, spec, {
      maxMessages: 3,
      incrementalSummary: { key: "v1", summarize },
      signal,
      summaryBytes: 16,
    });
  await assert.rejects(
    prepare(() => {
      controller.abort();
      return "stale";
    }, controller.signal),
    /abort/i,
  );
  await assert.rejects(
    prepare(() => "x".repeat(17)),
    /budget/,
  );
  await assert.rejects(
    prepare(() => {
      store.append(scope, turn(9), 1);
      return "stale";
    }),
    /conflict/,
  );
  const result = await prepare(({ previous, turns }) => {
    assert.equal(previous, undefined);
    assert.equal(turns.length, 8);
    return "fresh";
  });
  assert.match(result.execution.history[0].content, /fresh/);
  assert.equal(await store.prepare({ ...scope, subjectId: "other" }, spec), undefined);
});

test("a rolled-back writer cannot overwrite a later commit via a different store or a reused revision", (t) => {
  for (const writes of [1, 2]) {
    const { db, store, context } = fixture(t, 1);
    const peer = createContextStore(db);
    store.save(context);
    db.exec("BEGIN");
    for (let i = 1; i <= writes; i++) {
      context.append(turn(1 + i));
      store.save(context, i);
    }
    db.exec("ROLLBACK");
    peer.append(scope, turn(4), 1);
    assert.throws(() => store.save(context, 2), /conflict/);
    assert.throws(() => peer.save(context, 2), /conflict/);
    assert.deepEqual(store.loadPage(scope).turns, [turn(1), turn(4)]);
    const current = peer.load(scope);
    current.context.append(turn(5));
    assert.equal(store.save(current.context, current.revision), 3);
    assert.deepEqual(store.loadPage(scope).turns, [turn(1), turn(4), turn(5)]);
  }
});

test("legacy origins are scoped to the snapshot even when revision numbers match", async (t) => {
  const a = fixture(t, 3),
    b = fixture(t, 4);
  for (const { db, context } of [a, b])
    db.prepare("INSERT INTO agent_context_v1 VALUES(?,9,?)").run(
      JSON.stringify(scope),
      JSON.stringify(context.snapshot()),
    );
  const stale = a.store.load(scope);
  assert.throws(() => b.store.save(stale.context, 9), /conflict/);
  assert.equal(b.store.loadPage(scope).totalTurns, 4);
  await assert.rejects(
    a.store.prepare(scope, spec, {
      maxMessages: 1,
      incrementalSummary: {
        key: "v1",
        summarize() {
          a.db
            .prepare("UPDATE agent_context_v1 SET payload=?")
            .run(JSON.stringify(b.context.snapshot()));
          return "out of date";
        },
      },
    }),
    /conflict/,
  );
});

test("automatic transaction rollback keeps the original database error and the prior snapshot", (t) => {
  const { db, store, context } = fixture(t, 1);
  store.save(context);
  db.exec(`CREATE TRIGGER reject_turn BEFORE INSERT ON agent_context_turn_v2
    BEGIN SELECT RAISE(ROLLBACK, 'simulated rollback'); END`);
  context.append(turn(2));
  assert.throws(() => store.save(context, 1), /simulated rollback/);
  assert.deepEqual(store.loadPage(scope).turns, [turn(1)]);
});
