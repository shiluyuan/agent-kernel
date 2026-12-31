import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as pause } from "node:timers/promises";
import test from "node:test";
import { openPostgresStore, openSqliteStore } from "../bindings/host/dist/storage/store.mjs";

const me = { ownerId: "org", actorId: "alex" };
const here = { ...me, sessionId: "s" };
const another = { ...me, actorId: "jamie" };
const next = { ...me, sessionId: "t" };
const event = (type, data = {}) => ({ type, data, createdAt: new Date().toISOString() });
function request(scope, n, questionId = "q" + n) {
  const runId = "r" + n;
  return {
    ...scope,
    questionId,
    runId,
    executionId: "exec" + n,
    epoch: "1",
    clientRequestId: "send" + n,
    input: "private prompt",
    title: "Local chat",
    events: [
      event("run.started"),
      event("message.completed", {
        role: "user",
        messageId: "u" + n,
        text: "第 " + n + " 轮问答 _%",
      }),
    ].map((x) => ({ ...x, runId })),
  };
}
function answer(n) {
  return [
    event("message.completed", {
      role: "assistant",
      text: "最终回答 " + n,
      messageId: "a" + n,
    }),
    event("run.status", { status: "succeeded" }),
  ].map((x) => ({ ...x, runId: "r" + n }));
}
function fact(lease, i = 1) {
  return {
    ...lease,
    runtimeSequence: String(i),
    scope: "run",
    type: "private.fact",
    data: { text: "never public" },
  };
}

async function connect(t, kind) {
  let open, path, execute;
  if (kind === "SQLite") {
    const dir = await mkdtemp(join(tmpdir(), "kernel-workspace-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    path = join(dir, "workspace.sqlite");
    open = () => openSqliteStore(path);
    execute = sql => {
      const db = new DatabaseSync(path);
      try { db.exec(sql); } finally { db.close(); }
    };
  } else {
    const { Pool } = await import(process.env.AGENT_HOST_TEST_PG_MODULE || "pg");
    const schema = "workspace_" + randomUUID().replaceAll("-", "");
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
    execute = sql => pool.query(sql);
  }
  const [a, b] = await Promise.all([open(), open()]);
  t.after(() => Promise.all([a.close(), b.close()]));
  return { a, b, w: a.workspace, v: b.workspace, path, execute };
}

for (const kind of process.env.AGENT_HOST_TEST_PG_URL
  ? ["SQLite", "PostgreSQL"]
  : ["SQLite"]) {
  test(kind + " restores legacy queue ties, preserving another actor's slots and the revision fence", async t => {
    const { a, b, execute } = await connect(t, kind);
    const other = { ...here, actorId: "ben" };
    for (const [who, requests] of [[here, ["a", "b", "c", "d"]], [other, ["x", "y"]]]) {
      for (const clientRequestId of requests) {
        await a.operations.enqueue(who, {
          signature: clientRequestId, ttl: 86400000, body: { input: { text: clientRequestId } },
          receipt: { clientRequestId, sessionId: who.sessionId, state: "queued" },
        });
      }
    }
    await execute("UPDATE ak_host_v1_operations SET created=CASE request_id WHEN 'd' THEN 105 WHEN 'y' THEN 110 ELSE 100 END");
    await execute("DELETE FROM ak_host_v1_queue_clock");
    const ops = b.operations;
    const revision = await ops.queueRevision(here);
    const change = { queueRequestId: "a", afterRequestId: "c", expectedQueueRevision: revision };
    const moved = await ops.reorderQueued(here, change);
    const order = items => items.map(r => [r.clientRequestId, r.createdAt]);
    assert.deepEqual(order(moved.items), [["b", 100], ["c", 101], ["a", 102], ["d", 105]]);
    assert.deepEqual(order(await ops.queued(other)), [["x", 103], ["y", 110]]);
    await assert.rejects(a.operations.reorderQueued(here, change), { code: "CONFLICT" });
    const back = await a.operations.reorderQueued(here, {
      queueRequestId: "d", beforeRequestId: "b", expectedQueueRevision: moved.revision,
    });
    assert.deepEqual(order(back.items), [["d", 100], ["b", 101], ["c", 102], ["a", 105]]);
    assert.deepEqual(order(await ops.queued(other)), [["x", 103], ["y", 110]]);
    assert.ok(back.revision > moved.revision);
  });

  test(
    kind +
      " isolates personal groups, revisions, cursors and read markers without moving live sessions on heartbeats",
    async (t) => {
      const { a, b, w, v } = await connect(t, kind);
      const { lease } = await a.begin(request(here, 1));
      await pause(5);
      await b.begin(request(next, 2));
      await b.begin(request({ ...here, ownerId: "other" }, 3));
      const first = await w.listSessions(me, { limit: 1 });
      assert.equal(first.items[0].sessionId, "t");
      await a.heartbeat(lease);
      await a.commit(lease, fact(lease), [
        event("message.delta", { role: "assistant", text: "not final", messageId: "a" }),
      ]);
      assert.equal(
        (await w.listSessions(me, { cursor: first.nextCursor })).items[0].sessionId,
        "s",
      );
      assert.deepEqual(
        (await a.sessions(me.ownerId)).map((x) => x.sessionId),
        ["t", "s"],
      );
      assert.deepEqual(
        (await w.readDirectoryChanges(me, { after: first.revision })).items,
        [],
      );
      await assert.rejects(w.listSessions(another, { cursor: first.nextCursor }), {
        code: "BAD_CURSOR",
      });
      assert.equal((await v.listSessions(me, { query: "第 1 轮问答 _%" })).items.length, 1);
      assert.equal((await v.listSessions(me, { query: "%never%" })).items.length, 0);
      const g = await w.updateGroup(me, { groupId: "reports", name: "报表", revision: 0 });
      await assert.rejects(
        v.updateSessionView(
          { ...here, actorId: "jamie" },
          { groupId: g.groupId, revision: 0 },
        ),
        { code: "NOT_FOUND" },
      );
      const patch = {
        groupId: g.groupId,
        starred: true,
        archived: true,
        title: "我自己的名称",
        revision: 0,
      };
      const tries = await Promise.allSettled([
        w.updateSessionView(here, patch),
        v.updateSessionView(here, patch),
      ]);
      assert.deepEqual(
        tries.filter((x) => x.status === "rejected").map((x) => x.reason.code),
        ["CONFLICT"],
      );
      assert.deepEqual(
        (await w.readDirectoryChanges(me, { after: first.revision, archived: false }))
          .removed,
        ["s"],
      );
      assert.equal(
        (await w.listSessions(me, { starred: true, archived: true, groupId: g.groupId }))
          .items[0].title,
        patch.title,
      );
      assert.equal((await v.listSessions(another)).groups.length, 0);
      assert.equal((await v.listSessions(another)).items.at(-1).title, "Local chat");
      await assert.rejects(w.listSessions(me, { cursor: first.nextCursor }), {
        code: "BAD_CURSOR",
      });
      const marked = await w.markRead(here, { through: 3 });
      assert.equal(marked.revision, 1);
      assert.equal(marked.unread, false);
      assert.equal((await v.markRead(here, { through: 1 })).readThrough, 3);
      await assert.rejects(w.markRead(here, { through: 4 }), { code: "BAD_CURSOR" });
      assert.equal((await v.listSessions(another, { unread: true })).items.length, 2);
      const prior = await v.listSessions(me, { groupId: g.groupId });
      await w.updateGroup(me, { groupId: g.groupId, remove: true, revision: g.revision });
      const delta = await v.readDirectoryChanges(me, {
        after: prior.revision,
        groupId: g.groupId,
      });
      assert.deepEqual(delta.removed, ["s"]);
      assert.deepEqual(delta.groups, []);
      await assert.rejects(w.updateSessionView(here, { starred: false, revision: 1 }), {
        code: "CONFLICT",
      });
      assert.equal((await v.listSessions(me, { groupId: null })).items.length, 2);
      assert.equal((await a.history(here)).active.runId, lease.runId);
      await b.finish(lease, "succeeded", answer(1));
      assert.equal(
        (await v.listSessions(me, { unread: true, running: false })).items[0].sessionId,
        "s",
      );
      assert.equal((await v.listSessions(me, { query: "private prompt" })).items.length, 0);
    },
  );

  test(
    kind +
      " enforces visible sessions in SQL for search, pending, cursors and filtered removals",
    async (t) => {
      const { a, w } = await connect(t, kind);
      const secret = { ...me, sessionId: "hidden-user-content" };
      const scope = { ...me, visibleSessionIds: ["s", "t"] };
      for (const target of [here, next, secret]) {
        await pause(3);
        const { lease } = await a.begin(request(target, 1));
        await a.commit(lease, fact(lease), [
          event("approval.requested", { requestId: target.sessionId }),
        ]);
      }
      const page = await w.listSessions(scope, { limit: 1, pending: true, query: "第 1" });
      assert.equal(page.items[0].sessionId, "t");
      assert.doesNotMatch(
        Buffer.from(page.nextCursor, "base64url").toString(),
        /hidden-user-content|"t"/,
      );
      assert.deepEqual(
        (
          await w.listSessions(scope, {
            limit: 1,
            pending: true,
            query: "第 1",
            cursor: page.nextCursor,
          })
        ).items.map((x) => x.sessionId),
        ["s"],
      );
      assert.equal((await w.pendingRequests(scope)).length, 2);
      assert.deepEqual(
        (await w.readDirectoryChanges(scope, { after: 0, pending: false })).removed.sort(),
        ["s", "t"],
      );
      assert.deepEqual((await w.listSessions({ ...me, visibleSessionIds: [] })).items, []);
      assert.deepEqual(await w.pendingRequests({ ...me, visibleSessionIds: [] }), []);
      await assert.rejects(w.readTurnWindow({ ...secret, visibleSessionIds: ["s"] }), {
        code: "DENIED",
      });
      await assert.rejects(
        w.listSessions(
          { ...me, visibleSessionIds: ["s"] },
          { limit: 1, pending: true, query: "第 1", cursor: page.nextCursor },
        ),
        { code: "BAD_CURSOR" },
      );
    },
  );

  test(
    kind +
      " relative leases and heartbeats use the database clock even with skewed Host clocks",
    async (t) => {
      const { a, b } = await connect(t, kind);
      const { lease } = await a.begin(request(here, 1));
      const real = Date.now;
      try {
        Date.now = () => real() - 86400000;
        await a.heartbeat(lease);
        Date.now = () => real() + 86400000;
        assert.deepEqual(await b.recover({ leaseMs: 60000 }), []);
        await assert.rejects(a.recover({ leaseMs: 60000, before: 123 }), {
          code: "INVALID_INPUT",
        });
        await assert.rejects(a.recover({ leaseMs: 0 }), { code: "INVALID_INPUT" });
      } finally {
        Date.now = real;
      }
      await pause(8);
      assert.deepEqual(await b.recover({ leaseMs: 2 }), [lease]);
      await assert.rejects(a.heartbeat(lease), { code: "STALE_LEASE" });
    },
  );

  test(
    kind + " filtered resolutions cannot reopen on index rebuild or leak private answers",
    async (t) => {
      const { a, w } = await connect(t, kind);
      const { lease } = await a.begin(request(here, 1));
      await a.commit(lease, fact(lease), [
        event("interaction.requested", { requestId: "check", questions: [] }),
      ]);
      const closed = {
        ...fact(lease, 2),
        type: "interaction.answered",
        data: { requestId: "check", answers: { hidden: "never public" } },
      };
      await a.commit(lease, closed, []);
      assert.deepEqual(await w.pendingRequests(here), []);
      await w.rebuild(here);
      assert.deepEqual(await w.pendingRequests(here), []);
      assert.doesNotMatch(
        JSON.stringify(await w.readRunDetails(here, { runId: "r1" })),
        /never public/,
      );
      for (const [i, text] of ["一", "二", "三"].entries()) {
        await a.commit(lease, fact(lease, i + 3), [
          event("message.delta", { role: "assistant", messageId: "a1", text }),
        ]);
      }
      assert.equal((await w.readTurnWindow(here)).items[0].answer, "一二三");
      await a.finish(lease, "succeeded", answer(1));
      const final = await w.readTurnWindow(here);
      assert.equal(final.items[0].answer, "最终回答 1");
      await w.rebuild(here);
      assert.deepEqual(await w.readTurnWindow(here), final);
    },
  );

  test(
    kind +
      " public decisions and partial answers survive reconnect, stay bound to attempts and expire on recovery",
    async (t) => {
      const { a, b, w, v } = await connect(t, kind);
      const { lease } = await a.begin(request(here, 1));
      const events = [
        event("approval.requested", { requestId: "approve", options: [{ id: "ok" }] }),
        event("interaction.requested", { requestId: "answer", questions: [] }),
        event("message.delta", { role: "assistant", messageId: "a", text: "初稿" }),
        event("message.delta", { role: "assistant", messageId: "a", text: "部分" }),
      ];
      await a.commit(lease, fact(lease), events);
      assert.equal(await b.commit(lease, fact(lease), events), false);
      assert.equal((await w.listSessions(me, { pending: true })).items.length, 1);
      assert.equal((await w.pendingRequests(me)).length, 2);
      assert.deepEqual(await v.pendingRequests({ ...me, ownerId: "elsewhere" }), []);
      const snapshot = await v.readTurnWindow(here);
      assert.equal(snapshot.items[0].answer, "初稿部分");
      assert.equal(snapshot.items[0].version, null);
      assert.doesNotMatch(JSON.stringify(snapshot), /never public|private prompt/);
      await b.commit(lease, fact(lease, 2), [
        event("approval.resolved", { requestId: "approve" }),
      ]);
      assert.deepEqual(
        (await v.pendingRequests(here)).map((x) => x.data.requestId),
        ["answer"],
      );
      await a.recover({ before: Date.now() + 100 });
      assert.deepEqual(await v.pendingRequests(here), []);
      const stopped = await v.readTurnWindow(here);
      assert.equal(stopped.items[0].status, "interrupted");
      assert.equal(stopped.items[0].answer, "初稿部分");
      const retry = await a.begin(request({ ...here, actorId: "jamie" }, 2, "q1"));
      await a.finish(retry.lease, "succeeded", answer(2));
      const latest = await w.readTurnWindow(here);
      assert.equal(latest.items.length, 1);
      assert.equal(latest.items[0].authorId, "alex");
      assert.equal(latest.items[0].question, "第 1 轮问答 _%");
      assert.equal(latest.items[0].runId, "r2");
      assert.equal(latest.items[0].answer, "最终回答 2");
      assert.equal(latest.items[0].version, String(latest.through - 1));
      assert.equal(
        (await v.readRunDetails(here, { runId: "r1" })).events[0].data.requestId,
        "approve",
      );
      await w.rebuild(here);
      assert.deepEqual(await v.readTurnWindow(here), latest);
    },
  );

  test(
    kind +
      " 10,400 public events: jump to question 47, page in both directions, rebuild without losing identities",
    async (t) => {
      const { a, b, w, v } = await connect(t, kind);
      const n = 100;
      const toolEvents = Array.from({ length: n }, (_, i) =>
        event(i % 2 ? "tool.completed" : "tool.started", {
          callId: "c" + Math.floor(i / 2),
          text: "process-only",
        }),
      );
      for (let i = 1; i <= 100; i++) {
        const { lease } = await a.begin(request(here, i));
        await a.finish(lease, "succeeded", [...toolEvents, ...answer(i)]);
      }
      const latest = await w.readTurnWindow(here);
      assert.equal(latest.through, 10400);
      assert.equal(latest.items.length, 10);
      assert.equal(latest.items[0].questionId, "q91");
      assert.equal(latest.items[0].toolCount, 50);
      assert.doesNotMatch(JSON.stringify(latest), /process-only/);
      const found = await v.listQuestions(here, { query: "第 47 轮" });
      assert.equal(found.items.length, 1);
      assert.equal(found.items[0].questionId, "q47");
      assert.ok(!Object.hasOwn(found.items[0], "answer"));
      const window = await v.readTurnWindow(here, { questionId: "q47" });
      assert.equal(window.items[5].answer, "最终回答 47");
      const all = [...window.items];
      for (let before = window.before; before;) {
        const page = await w.readTurnWindow(here, { before });
        all.unshift(...page.items);
        before = page.before;
      }
      for (let after = window.after; after;) {
        const page = await v.readTurnWindow(here, { after });
        all.push(...page.items);
        after = page.after;
      }
      assert.deepEqual(
        all.map((x) => x.questionId),
        Array.from({ length: n }, (_, i) => "q" + (i + 1)),
      );
      const seq = [];
      let after = 0;
      do {
        const page = await v.readRunDetails(here, { runId: "r47", limit: 13, after });
        seq.push(...page.events.map((e) => e.sequence));
        after = page.nextCursor;
      } while (after);
      assert.deepEqual(
        seq,
        Array.from({ length: n }, (_, i) => 46 * 104 + 3 + i),
      );
      await assert.rejects(w.readRunDetails(here, { runId: "r47", after: 99999 }), {
        code: "BAD_CURSOR",
      });
      await assert.rejects(
        w.readTurnWindow(here, { before: window.before, after: window.after }),
        { code: "BAD_CURSOR" },
      );
      await assert.rejects(w.readTurnWindow(here, { query: "47", before: window.before }), {
        code: "BAD_CURSOR",
      });
      await assert.rejects(
        w.readTurnWindow({ ...here, actorId: "jamie" }, { before: window.before }),
        { code: "BAD_CURSOR" },
      );
      await w.rebuild(here);
      assert.deepEqual(await v.readTurnWindow(here, { questionId: "q47" }), window);
      await b.begin(request(here, 101));
      await assert.rejects(w.readTurnWindow(here, { before: window.before }), {
        code: "BAD_CURSOR",
      });
    },
  );
}

test("SQLite rolls back an index failure with the original event and builds a legacy session lazily", async (t) => {
  const { a, w, path } = await connect(t, "SQLite");
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  const { lease } = await a.begin(request(here, 1));
  db.exec(
    "CREATE TRIGGER bad_index BEFORE INSERT ON ak_host_v1_details BEGIN SELECT RAISE(ABORT,'index write failed'); END",
  );
  const frame = event("tool.started", { callId: "check" });
  await assert.rejects(a.commit(lease, fact(lease), [frame]), /index write failed/);
  assert.equal((await a.history(lease)).cursor, 2);
  assert.equal((await w.readTurnWindow(here)).through, 2);
  db.exec("DROP TRIGGER bad_index");
  assert.equal(await a.commit(lease, fact(lease), [frame]), true);
  await a.finish(lease, "succeeded", answer(1));
  db.exec(
    "DELETE FROM ak_host_v1_turns; DELETE FROM ak_host_v1_activity; DELETE FROM ak_host_v1_origins;",
  );
  const restored = await w.readTurnWindow(here);
  assert.equal(restored.items[0].questionId, "r1");
  assert.equal(restored.items[0].authorId, null);
  assert.equal(restored.items[0].answer, "最终回答 1");
  assert.equal(restored.items[0].toolCount, 1);
  assert.equal((await w.readRunDetails(here, { runId: "r1" })).events.length, 1);
  // A hot questions/window read must use the index without replaying history.
  db.exec("ALTER TABLE ak_host_v1_events RENAME TO cold_public_history");
  assert.deepEqual(await w.readTurnWindow(here), restored);
  assert.equal((await w.listQuestions(here)).items.length, 1);
});
