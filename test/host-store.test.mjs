import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openSqliteStore, openPostgresStore } from "../bindings/host/dist/storage/store.mjs";
import { createWorkspaceService, workspaceAccess } from "../bindings/host/dist/workspace-service.mjs";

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
  test(db + " binds a workspace read to the authorized session before yielding", async (t) => {
    const [writer, reader] = await connect(t, db);
    await writer.begin(request);
    await writer.begin({ ...request, sessionId: "hidden", questionId: "private",
      events: [{ type: "secret" }, { type: "other" }] });
    const scope = { ...actor, visibleSessionIds: [actor.sessionId] };
    const page = reader.workspace.readTurnWindow(scope);
    const details = reader.workspace.readRunDetails(scope, { runId: request.runId });
    const context = reader.memories.contextRows(scope, { memory: false, history: false });
    scope.sessionId = "hidden";
    scope.visibleSessionIds.push("hidden");
    const [window, trace, memory] = await Promise.all([page, details, context]);
    assert.deepEqual(window.items.map(item => item.questionId), [request.runId]);
    assert.deepEqual(trace.events.map(e => e.sessionId), [actor.sessionId]);
    assert.equal(memory.through, 1);
    await assert.rejects(reader.workspace.listQuestions({ ...scope, visibleSessionIds: [] }),
      { code: "DENIED" });
  });

  test(db + " pending draft transactions keep the same author, reviewer and signed content", async (t) => {
    const [store] = await connect(t, db);
    const author = { ...actor }, content = { title: "submitted" };
    const saved = store.supervisor.saveDraft(author, "draft", content);
    author.actorId = "other";
    content.title = "modified";
    const draft = await saved;
    assert.equal(draft.authorId, actor.actorId);
    assert.equal(draft.content.title, "submitted");
    const reviewer = { ...actor };
    const review = store.supervisor.review(reviewer, { ...draft, approve: true });
    reviewer.actorId = "other";
    await assert.rejects(review, { code: "DENIED" });
    assert.deepEqual(await store.supervisor.draft(actor, draft.draftId), draft);
  });

  test(db + " queued writes retain the checked turn identity and terminal outcome", async (t) => {
    const [writer, reader] = await connect(t, db);
    const attempt = { ...request, actorId: actor.actorId, questionId: "original" };
    const started = writer.begin(attempt);
    attempt.actorId = "changed";
    attempt.questionId = "replacement";
    const { lease } = await started;
    const event = { ...fact(lease), type: "run.closed", data: { outcome: "failed" } };
    const close = { status: "failed" };
    const committed = writer.commit(lease, event, [], close);
    close.status = "succeeded";
    assert.equal(await committed, true);
    assert.equal((await reader.begin(request)).status, "failed");
    const [turn] = (await reader.workspace.listQuestions(actor)).items;
    assert.equal(turn.questionId, "original");
    assert.equal(turn.authorId, actor.actorId);
  });

  test(db + " a multi-batch append retains positions and details across replay and rebuild", async (t) => {
    const [writer, reader] = await connect(t, db);
    const { lease } = await writer.begin(request);
    // Cross both 250-row insertion and 500-row rebuild boundaries.
    const drafts = Array.from({ length: 503 }, (_, i) =>
      ({ type: "tool.started", sequence: 9999, data: { callId: String(i) } }));
    assert.equal(await writer.commit(lease, fact(lease), drafts), true);
    assert.equal(await reader.commit(lease, fact(lease), drafts), false);
    const first = await reader.history(lease);
    const last = await reader.history(lease, { after: first.cursor });
    assert.equal(first.cursor, 500);
    assert.equal(last.latest, 504);
    assert.deepEqual(last.events.map(e => [e.sequence, e.data.callId]),
      [[501, "499"], [502, "500"], [503, "501"], [504, "502"]]);
    const options = { runId: lease.runId, after: 499 };
    const prior = await reader.workspace.readRunDetails(actor, options);
    assert.deepEqual(prior.events.map(e => e.sequence), [500, 501, 502, 503, 504]);
    await writer.workspace.rebuild(actor);
    assert.deepEqual(await reader.workspace.readRunDetails(actor, options), prior);
    assert.equal((await reader.workspace.listQuestions(actor)).items[0].toolCount, 503);
  });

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

  test(db + " queue revisions fence writers across actors, retries, expiry and admission", async (t) => {
    const [a, b] = await connect(t, db);
    const ops = a.operations;
    const enqueue = (who, clientRequestId, options) => ops.enqueue(who, {
      signature: clientRequestId,
      receipt: { clientRequestId, sessionId: who.sessionId, state: "queued" },
      body: { input: { text: clientRequestId } },
      ttl: 60_000,
      ...options,
    });
    await enqueue(actor, "a");
    await enqueue({ ...actor, actorId: "other" }, "other");
    await enqueue(actor, "b");
    await enqueue(actor, "c");
    const revision = await ops.queueRevision(actor);
    await enqueue(actor, "b");
    assert.equal(await b.operations.queueRevision(actor), revision);
    const attempts = await Promise.allSettled([ops, b.operations].map((store, i) =>
      store.reorderQueued(actor, {
        queueRequestId: i ? "b" : "c", beforeRequestId: "a", expectedQueueRevision: revision,
      })));
    assert.equal(attempts.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(attempts.find((r) => r.status === "rejected").reason.code, "CONFLICT");
    const snapshot = await ops.queueSnapshot(actor);
    assert.ok(snapshot.revision > revision);
    const [first] = await ops.waiting();
    assert.equal(first.receipt.clientRequestId, snapshot.items[0].clientRequestId);
    const submission = { receipt: first.receipt, signature: first.signature, queued: true };
    const { lease } = await b.begin({ ...request, actorId: actor.actorId, submission });
    const after = await ops.queueRevision(actor);
    assert.ok(after > snapshot.revision);
    assert.equal((await ops.cancelQueued(actor, {
      queueRequestId: first.receipt.clientRequestId,
    })).state, "accepted");
    assert.equal(await ops.queueRevision(actor), after);
    await a.finish(lease, "succeeded");
    assert.equal((await ops.waiting())[0].scope.actorId, "other");
    const expired = await enqueue(actor, "expired", { ttl: 0, expires: await ops.now() });
    const snapshot2 = await b.operations.queueSnapshot(actor);
    assert.ok(snapshot2.revision >= after + 2);
    assert.equal((await ops.cancelQueued(actor, { queueRequestId: "expired" })).state, "expired");
    assert.equal((await ops.receipt(actor, expired)).state, "expired");
    assert.equal(await ops.queueRevision(actor), snapshot2.revision);
  });

  test(db + " recovery finalizes provisional handoffs and fences reused run ids", async (t) => {
    const [a, b] = await connect(t, db);
    const { lease } = await a.begin(request);
    const ops = a.operations;
    const durable = await injection(ops, lease.runId, "durable", { lease, deferred: true });
    const pending = await injection(ops, lease.runId, "pending", { lease });
    const inFlight = await injection(ops, lease.runId, "in-flight", { lease });
    const [first, second] = await ops.waiting(lease);
    assert.equal(await ops.claim(lease, first), true);
    assert.equal(await ops.settle(first, "accepted", undefined, "deferred"), true);
    assert.equal(await ops.claim(lease, second), true);
    assert.equal((await b.operations.receipt(actor, pending)).state, "accepted");
    assert.equal((await b.operations.receipt(actor, inFlight)).state, "unconfirmed");
    await b.recover({ before: await ops.now() + 1000 });
    assert.equal(await ops.settle(second, "applied", undefined, "applied"), false);
    await a.begin({ ...next, runId: lease.runId });
    for (const store of [ops, b.operations]) {
      assert.equal((await store.receipt(actor, durable)).state, "expired");
      assert.equal((await store.receipt(actor, pending)).state, "unconfirmed");
      assert.equal((await store.receipt(actor, inFlight)).state, "unconfirmed");
      assert.deepEqual(await store.promptInjections(actor, lease.runId), []);
      await assert.rejects(store.applyPromptInjection(actor, durable), { code: "CONFLICT" });
      await store.expire();
    }
  });

  test(db + " authoritative injection delivery supersedes a lost RPC once", async (t) => {
    const [a, b] = await connect(t, db);
    const { lease } = await a.begin(request);
    const item = await injection(a.operations, lease.runId, "lost-reply", { lease });
    const [op] = await a.operations.waiting(lease);
    assert.equal(await a.operations.claim(lease, op), true);
    await a.operations.deferPromptInjection(actor, op, op.body);
    const event = {
      ...lease, type: "prompt.injection", scope: "run", runtimeSequence: "1",
      eventVersion: 1, data: { clientRequestId: item.clientRequestId, state: "applied" },
    };
    assert.equal(await b.commit(lease, event), true);
    assert.equal(await a.commit(lease, event), false);
    assert.deepEqual(await b.operations.promptInjections(actor, lease.runId), []);
    await a.finish(lease, "succeeded");
    assert.deepEqual(await b.operations.receipt(actor, item), {
      ...item, state: "applied", delivery: "applied",
    });
  });

  test(db + " remote inserts reach only the owning instance and cannot outlive authorization", async (t) => {
    const [owner, remote] = await connect(t, db);
    const { lease } = await owner.begin(request);
    const submitted = [];
    const authorizing = Promise.withResolvers();
    const task = {
      lease, features: new Set(["prompt-injection"]),
      client: {
        async injectPrompt(text, clientRequestId) {
          submitted.push([text, clientRequestId]);
          return { state: "applied" };
        },
      },
    };
    const service = (api, authorize) => createWorkspaceService({
      host: { [workspaceAccess]: api }, authorize, pollMs: 60_000,
    });
    const author = service({
      store: remote, running: () => [], local: () => { throw Error("not local"); },
    }, () => true);
    const worker = service({
      store: owner, running: () => [lease], local: () => task,
    }, async (_s, action, p) => {
      if (action === "promptInjection" && p.clientRequestId === "late") {
        authorizing.resolve();
        await remote.recover({ before: await remote.operations.now() + 1000 });
      }
      return true;
    });
    const push = (clientRequestId) => author.call(actor, "submitTurn", {
      sessionId: actor.sessionId, text: clientRequestId, mode: "insert", clientRequestId,
    });
    const first = await push("initial");
    assert.deepEqual(await push("initial"), first);
    const second = await push("late");
    await worker.flush();
    await authorizing.promise;
    await worker.close();
    await author.close();
    assert.deepEqual(submitted, [["initial", "initial"]]);
    assert.equal((await remote.operations.receipt(actor, first)).state, "applied");
    assert.equal((await remote.operations.receipt(actor, second)).state, "unconfirmed");
    assert.deepEqual(await remote.operations.promptInjections(actor, lease.runId), []);
  });

  test(db + " concurrent cancellation and admission have one durable winner", async (t) => {
    const [a, b] = await connect(t, db);
    const queued = { clientRequestId: "race", sessionId: actor.sessionId, state: "queued" };
    await a.operations.enqueue(actor, {
      signature: "race", receipt: queued, body: { input: { text: "race" } }, ttl: 60_000,
    });
    const [start, cancel] = await Promise.allSettled([
      a.begin({
        ...request, actorId: actor.actorId,
        submission: { signature: "race", receipt: queued, queued: true },
      }),
      b.operations.cancelQueued(actor, { queueRequestId: "race" }),
    ]);
    assert.equal(cancel.status, "fulfilled");
    assert.deepEqual(await a.operations.receipt(actor, queued), cancel.value);
    const { active } = await b.history(actor);
    if (cancel.value.state === "cancelled") {
      assert.equal(start.status, "rejected");
      assert.equal(start.reason.code, "BUSY");
      assert.equal(active, null);
    } else {
      assert.equal(cancel.value.state, "accepted");
      assert.equal(start.status, "fulfilled");
      assert.deepEqual(active, start.value.lease);
    }
    assert.deepEqual(await b.operations.queued(actor), []);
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
    const many = Array.from({ length: 501 }, (_, i) => ({ type: "detail", data: { i } }));
    control.exec(`CREATE TRIGGER fail_batch BEFORE INSERT ON ak_host_v1_details
      WHEN NEW.seq=252 BEGIN SELECT RAISE(ABORT, 'second batch'); END`);
    await assert.rejects(store.commit(lease, fact(lease), many), /second batch/);
    assert.equal(control.prepare("SELECT COUNT(*) n FROM ak_host_v1_events").get().n, 1);
    assert.equal(control.prepare("SELECT COUNT(*) n FROM ak_host_v1_details").get().n, 1);
    control.exec("DROP TRIGGER fail_batch");
    assert.equal(await store.commit(lease, fact(lease), many), true);
    assert.equal((await store.history(lease)).latest, 502);
    // A missing row on page two must abort the entire repair, not replace
    // the good index with its first page.
    control.exec("DELETE FROM ak_host_v1_events WHERE seq=501");
    await assert.rejects(store.history(lease, { after: 500 }), { code: "GAP" });
    await assert.rejects(store.workspace.rebuild(actor), { code: "GAP" });
    assert.equal(control.prepare("SELECT COUNT(*) n FROM ak_host_v1_details").get().n, 502);
  } finally {
    control.close();
    await store.close();
  }
});

test("SQLite survives SIGKILL after commit and before acknowledgement", async (t) => {
  const path = await temporary(t);
  const module = new URL("../bindings/host/dist/storage/store.mjs", import.meta.url);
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

test("SQLite upgrade reconciles legacy unbound inbox rows and a missing queue clock", async (t) => {
  const path = await temporary(t);
  const a = await openSqliteStore(path);
  const { lease } = await a.begin(request);
  const old = await injection(a.operations, lease.runId, "old", { lease, deferred: true });
  const uncertain = await injection(a.operations, lease.runId, "uncertain", { lease, deferred: true });
  const accepted = await injection(a.operations, lease.runId, "accepted", { lease });
  const [op] = await a.operations.waiting(lease);
  await a.operations.claim(lease, op);
  await a.operations.settle(op, "accepted", undefined, "deferred");
  await a.operations.enqueue(actor, {
    signature: "queued", receipt: { sessionId: actor.sessionId, clientRequestId: "queued", state: "queued" },
    body: { input: { text: "retained" } }, ttl: 60_000,
  });
  await a.operations.enqueue(actor, {
    signature: "second", receipt: { sessionId: actor.sessionId, clientRequestId: "second", state: "queued" },
    body: { input: { text: "newer" } }, ttl: 60_000,
  });
  await a.close();
  // Shape left by a previous host version after a completed or recovered run.
  const control = new DatabaseSync(path);
  t.after(() => control.close());
  control.exec(`UPDATE ak_host_v1_operations SET lease_key=NULL,state='submitted' WHERE state='deferred';
    UPDATE ak_host_v1_operations SET created=123 WHERE state='queued';
    DROP TABLE ak_host_v1_queue_clock;`);
  control.prepare("UPDATE ak_host_v1_operations SET receipt=? WHERE request_id='uncertain'")
    .run(JSON.stringify({ ...uncertain, state: "unconfirmed" }));
  const b = await openSqliteStore(path);
  t.after(() => b.close());
  const ops = b.operations;
  assert.equal((await ops.receipt(actor, uncertain)).state, "unconfirmed");
  assert.deepEqual((await ops.promptInjections(actor, lease.runId)).map((item) => item.clientRequestId),
    ["old", "uncertain"]);
  const snapshot = await ops.queueSnapshot(actor);
  assert.equal(snapshot.items[0].text, "retained");
  assert.ok(snapshot.revision >= snapshot.items[0].createdAt);
  const moved = await ops.reorderQueued(actor, {
    queueRequestId: "second", beforeRequestId: "queued", expectedQueueRevision: snapshot.revision,
  });
  assert.deepEqual(await ops.queued(actor), moved.items);
  assert.deepEqual(moved.items.map((row) => row.clientRequestId), ["second", "queued"]);
  control.exec(`UPDATE ak_host_v1_runs SET status='interrupted';
    UPDATE ak_host_v1_sessions SET active_lease=NULL;`);
  for (const sweep of [false, true]) {
    if (sweep) await ops.expire();
    assert.deepEqual(await ops.promptInjections(actor, lease.runId), []);
    assert.equal((await ops.receipt(actor, old)).state, "expired");
    assert.equal((await ops.receipt(actor, uncertain)).state, "unconfirmed");
    assert.equal((await ops.receipt(actor, accepted)).state, "unconfirmed");
    await assert.rejects(ops.applyPromptInjection(actor, old), { code: "CONFLICT" });
  }
  assert.equal(control.prepare("SELECT COUNT(*) AS n FROM ak_host_v1_operations WHERE kind='injection' AND body IS NOT NULL").get().n, 0);
});

test("SQLite rolls back both run closure and inbox settlement after an interrupted commit", async (t) => {
  const path = await temporary(t);
  const store = await openSqliteStore(path);
  t.after(() => store.close());
  const { lease } = await store.begin(request);
  const item = await injection(store.operations, lease.runId, "close", { lease, deferred: true });
  const control = new DatabaseSync(path);
  t.after(() => control.close());
  control.exec(`CREATE TRIGGER fail_close BEFORE UPDATE ON ak_host_v1_sessions
    WHEN NEW.active_lease IS NULL BEGIN SELECT RAISE(ABORT, 'fault'); END`);
  await assert.rejects(store.finish(lease, "succeeded"), /fault/);
  assert.deepEqual((await store.history(actor)).active, lease);
  assert.equal((await store.operations.receipt(actor, item)).state, "submitted");
  assert.equal((await store.operations.promptInjections(actor, lease.runId)).length, 1);
  control.exec("DROP TRIGGER fail_close");
  await store.finish(lease, "succeeded");
  assert.equal((await store.operations.receipt(actor, item)).state, "expired");
  assert.deepEqual(await store.operations.promptInjections(actor, lease.runId), []);
});
