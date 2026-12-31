import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { excerpts, fitTokens } from "../bindings/host/dist/long-context.mjs";
import { settings, create, pair, databases, start } from "./support/workspace-context.mjs";

const me = { ownerId: "workspace1", actorId: "alice", sessionId: "orders" };
const other = { ...me, actorId: "bob" };
const remote = { ...me, ownerId: "workspace2" };
const second = { ...me, sessionId: "notes" };
const ask = (scope = me, text = "工单周报", rest = {}) => ({
  text,
  sessionId: scope.sessionId,
  clientRequestId: randomUUID(),
  ...rest,
});
const query = (ctx, scope = me, text = "工单周报", rest = {}) =>
  ctx.prepare(scope, ask(scope, text, rest), settings);
const change = (ctx, scope, revision, action, content, extra = {}) =>
  ctx.changeMemory(scope, {
    revision,
    update: {
      key: "report",
      action,
      ...(content ? { content, hints: ["工单周报"] } : {}),
      ...extra,
    },
  });
const history = (result) => JSON.stringify(result.settings.execution.history);
async function append(
  store,
  scope,
  n,
  question,
  answer = "结果-" + n,
  prepared,
  questionId,
) {
  const request = start(scope, n, question, prepared, questionId);
  const { lease } = await store.begin(request);
  await store.finish(lease, "succeeded", [
    {
      type: "message.completed",
      runId: lease.runId,
      data: { role: "assistant", messageId: "a" + n, text: answer },
    },
    { type: "run.status", runId: lease.runId, data: { status: "succeeded" } },
  ]);
  return lease;
}
for (const db of databases) {
  const open = (t) => pair(t, db === "PostgreSQL");
  test(
    db +
      " memories are personal across sessions, support skip, correction and deletion, and revoke derived replies",
    async (t) => {
      const { a, b, ctx, otherCtx } = await open(t);
      await append(a, me, 1, "原问题", "公开答案");
      await append(a, other, 2, "BOB_ONLY", "PRIVATE_BOB");
      const mem = await change(ctx, me, 0, "remember", "工单输出为 WEEKLY_V1");
      assert.equal(mem.revision, 1);
      assert.deepEqual(await otherCtx.listMemories(second), mem);
      for (const target of [other, remote]) {
        assert.deepEqual(await otherCtx.listMemories(target), {
          revision: 0,
          items: [],
        });
        assert.doesNotMatch(history(await query(otherCtx, target)), /WEEKLY_V1|公开答案/);
      }
      assert.doesNotMatch(history(await query(ctx, second, "机票选座")), /WEEKLY_V1/);
      assert.match(history(await query(ctx, second)), /WEEKLY_V1/);
      const first = await query(ctx);
      assert.match(history(first), /WEEKLY_V1/);
      assert.doesNotMatch(history(first), /BOB/);
      await append(a, me, 3, "工单输出", "WEEKLY_V1", first);
      const inherited = await query(ctx, me, "航班选座");
      assert.equal(inherited.stats.memories, 0);
      assert.equal(inherited.contextFence.usesMemory, true);
      await append(a, me, 4, "关联问题", "衍生摘要", inherited);
      for (const value of [
        ask(me, "工单周报", { useMemory: false }),
        ask(me, "本轮不要参考我的记忆，工单周报"),
      ]) {
        const plain = await ctx.prepare(me, value, settings);
        assert.equal(plain.contextFence.usesMemory, false);
        assert.doesNotMatch(history(plain), /WEEKLY_V1|衍生摘要/);
        assert.match(history(plain), /公开答案/);
      }
      assert.doesNotMatch(
        history(await query(create(b, { authorize: (_, op) => op !== "recallMemories" }))),
        /WEEKLY_V1|衍生摘要/,
      );
      await change(otherCtx, me, 1, "correct", "工单输出为 WEEKLY_V2");
      const updated = await query(ctx);
      assert.match(history(updated), /WEEKLY_V2/);
      assert.doesNotMatch(history(updated), /WEEKLY_V1|衍生摘要/);
      await change(ctx, me, 2, "forget");
      await b.workspace.rebuild(me);
      const after = await query(otherCtx);
      assert.doesNotMatch(history(after), /WEEKLY_|衍生摘要/);
      assert.match(history(after), /公开答案/);
      assert.deepEqual(await ctx.listMemories(me), { revision: 3, items: [] });
      await assert.rejects(change(ctx, me, 2, "correct", "resurrect"), {
        code: "CONFLICT",
      });
      await assert.rejects(ctx.assertFresh(me, updated.contextFence), {
        code: "CONFLICT",
      });
      await assert.rejects(b.begin(start(me, 5, "stale", updated)), {
        code: "CONFLICT",
      });
      assert.equal((await a.history(me)).active, null);
      const old = await a.workspace.readTurnWindow(me, {});
      assert.ok(old.items.some((r) => r.answer === "WEEKLY_V1"));
      assert.equal(old.items.length, 4);
      assert.deepEqual(
        (await a.memories.branchHistory(me, { before: old.through + 1 })).map(
          (r) => r.runId,
        ),
        ["r1"],
      );
    },
  );
  test(
    db +
      " concurrent updates compare revisions and do not leak across actors or stale prepared prompts",
    async (t) => {
      const { a, b, ctx, otherCtx } = await open(t);
      const outcomes = await Promise.allSettled([
        change(ctx, me, 0, "remember", "A"),
        change(otherCtx, me, 0, "remember", "B"),
      ]);
      assert.equal(outcomes.filter((r) => r.status === "fulfilled").length, 1);
      assert.equal(outcomes.find((r) => r.status === "rejected").reason.code, "CONFLICT");
      await assert.rejects(change(ctx, me, 1, "remember", "duplicate"), {
        code: "CONFLICT",
      });
      await assert.rejects(change(ctx, me, 1, "correct", "extra", { ownerId: "other" }), {
        code: "INVALID_INPUT",
      });
      await assert.rejects(
        ctx.changeMemory(me, {
          revision: 1,
          actorId: other.actorId,
          update: { key: "report", action: "forget" },
        }),
        { code: "INVALID_INPUT" },
      );
      await assert.rejects(
        ctx.changeMemory(me, {
          revision: 1,
          update: { key: "ﷺ".repeat(96), action: "remember", content: "test" },
        }),
        { code: "INVALID_INPUT" },
      );
      const prepared = await query(ctx);
      await assert.rejects(otherCtx.assertFresh(second, prepared.contextFence), {
        code: "DENIED",
      });
      await assert.rejects(b.begin(start(other, 4, "cross actor", prepared)), {
        code: "DENIED",
      });
      assert.deepEqual(await b.sessions(me.ownerId), []);
      await append(a, me, 5, "new turn");
      await assert.rejects(ctx.assertFresh(me, prepared.contextFence), {
        code: "CONFLICT",
      });
      await assert.rejects(b.begin(start(me, 6, "stale", prepared)), {
        code: "CONFLICT",
      });
      assert.equal((await b.history(me)).active, null);
    },
  );
  test(
    db +
      " only complete latest answers enter bounded prompts, branch prefixes bypass recall and later turns",
    async (t) => {
      const { a, b, ctx } = await open(t);
      await change(ctx, me, 0, "remember", "ALWAYS_PRIVATE");
      await append(a, me, 1, "工单原问题", "旧答案");
      await append(a, me, 2, "第二个问题", "后续步骤");
      await append(a, me, 3, "替换说明", "新的正确答案", undefined, "q1");
      await append(a, me, 30, "不能只看前半段", "x".repeat(65536) + "否");
      const req = start(me, 4, "等待确认");
      const { lease } = await b.begin(req);
      await b.results.registerTask(lease, {
        taskId: "compute",
        required: true,
        deadline: Date.now() + 50000,
      });
      await b.finish(lease, "succeeded", [
        {
          type: "message.completed",
          runId: lease.runId,
          data: { role: "assistant", messageId: "partial", text: "待验证结果" },
        },
      ]);
      const prior = await query(ctx);
      assert.match(history(prior), /新的正确答案/);
      assert.doesNotMatch(history(prior), /旧答案|待验证结果|不能只看前半段/);
      assert.deepEqual(
        (await b.memories.branchHistory(me, { before: 200 })).map((r) => r.runId),
        ["r3", "r2"],
      );
      const hidden = { ...me, visibleSessionIds: [second.sessionId] };
      await assert.rejects(b.memories.branchHistory(hidden, { before: 200 }), {
        code: "DENIED",
      });
      await assert.rejects(
        b.memories.contextRows(hidden, { memory: true, history: true }),
        { code: "DENIED" },
      );
      const copy = await ctx.prepare(second, ask(second), settings, []);
      assert.equal(history(copy), "[]");
      const branch = await ctx.prepare(
        second,
        ask(second),
        settings,
        [{ runId: "x", question: "前提", answer: "文件甲" }],
        "业务解析后的输入",
      );
      assert.match(history(branch), /文件甲/);
      assert.doesNotMatch(history(branch), /PRIVATE|后续步骤|旧答案/);
      assert.equal(branch.input, "业务解析后的输入");
      assert.equal(branch.contextRevision, 0);
      await assert.rejects(ctx.prepare(me, ask(me), { ...settings, resume: true }), {
        code: "CONFLICT",
      });
      await assert.rejects(
        ctx.prepare(me, ask(me), {
          execution: { ...settings.execution, history: [] },
        }),
        { code: "CONFLICT" },
      );
    },
  );
}
test("workspace reconstruction rejects another context source before reading memory", async () => {
  const ctx = create({ memories: { contextRows: () => assert.fail("unexpected read") } });
  for (const source of [{ nativeSessionId: "foreign" }, { contextPlan: {} }, { history: [] }])
    await assert.rejects(ctx.prepare(me, ask(), {
      execution: { ...settings.execution, ...source },
    }), { code: "CONFLICT" });
});

test("a slow summarizer cannot publish a revoked preference or a session lost during preparation", async (t) => {
  const { a, ctx } = await pair(t, false);
  for (let i = 0; i < 7; i++) await append(a, me, i);
  await change(ctx, me, 0, "remember", "PRIVATE_7");
  const ready = Promise.withResolvers(),
    release = Promise.withResolvers();
  let allowed = true;
  const long = create(a, {
    maxMessages: 4,
    authorize: () => allowed,
    summarize: async ({ turns }) => {
      assert.ok(turns.length);
      assert.doesNotMatch(JSON.stringify(turns), /PRIVATE_7/);
      ready.resolve();
      await release.promise;
      return "earlier";
    },
  });
  const pending = query(long);
  await ready.promise;
  await change(ctx, me, 1, "forget");
  release.resolve();
  await assert.rejects(pending, { code: "CONFLICT" });
  const nested = create(a, {
    maxMessages: 4,
    authorize: () => allowed,
    summarize: () => {
      allowed = false;
      return "earlier";
    },
  });
  await assert.rejects(query(nested), { code: "DENIED" });
  await assert.rejects(nested.listMemories(me), { code: "DENIED" });
  await assert.rejects(change(nested, me, 2, "remember", "not allowed"), {
    code: "DENIED",
  });
  await assert.rejects(query(ctx, { ...me, visibleSessionIds: [] }), {
    code: "DENIED",
  });
});
test("expiry during preparation invalidates a frozen memory even without another write", async (t) => {
  const { a, ctx } = await pair(t, false);
  await change(ctx, me, 0, "remember", "MAY_EXPIRE", {
    expiresAt: new Date(Date.now() + 300).toISOString(),
  });
  const stale = await query(ctx);
  assert.match(history(stale), /MAY_EXPIRE/);
  await wait(350);
  await assert.rejects(ctx.assertFresh(me, stale.contextFence), {
    code: "CONFLICT",
  });
  await assert.rejects(a.begin(start(me, 1, "expired", stale)), {
    code: "CONFLICT",
  });
  assert.deepEqual(await ctx.listMemories(me), { revision: 1, items: [] });
  assert.equal((await query(ctx)).stats.memories, 0);
});
test("excerpt budgets include JSON escapes without splitting Unicode", () => {
  const turns = Array.from({ length: 12 }, (_, i) => ({ user: String(i) }));
  const summary = excerpts({ turns, maxBytes: 100 });
  assert.equal(summary, "0\n4\n5\n6\n7\n8\n9\n10\n11");
  const escaped = excerpts({
    turns: [{ user: '🌊a' }, { user: '"\\🌊' }, { user: "🌱x" }],
    maxBytes: 16,
  });
  assert.equal(escaped, '🌊\n"\n🌱');
  assert.equal(Buffer.byteLength(JSON.stringify(escaped)), 16);
});

test("token recount preserves memory and the newest turn before an excerpt", () => {
  const original = {
    execution: { history: ["memory", "summary", "q1", "a1", "q2", "a2"] },
    stats: { memories: 1, keptTurns: 2, summarizedTurns: 4, omittedTurns: 0 },
  };
  const calls = [];
  const limit = Number.MAX_SAFE_INTEGER;
  const result = fitTokens(structuredClone(original), {
    limit,
    reserve: limit - 3,
    count: ({ history }) => {
      calls.push(history);
      return history.length;
    },
  }, 5);
  assert.deepEqual(calls, [
    original.execution.history,
    ["memory", "summary", "q2", "a2"],
    ["memory", "q2", "a2"],
  ]);
  assert.deepEqual(result.execution.history, calls.at(-1));
  assert.equal(result.stats.keptTurns, 1);
  assert.equal(result.stats.summarizedTurns, 0);
  assert.equal(result.stats.omittedTurns, 10);
  assert.equal(result.stats.inputTokens, 3);
  const fit = (budget) => fitTokens(structuredClone(original), budget, 0);
  for (const invalid of [0, -1, 0.5, Infinity, limit + 1])
    assert.throws(() => fit({ limit: invalid, count: assert.fail }), RangeError);
  assert.throws(() => fit({ limit, reserve: limit, count: assert.fail }), RangeError);
  assert.throws(() => fit({ limit, count: () => limit + 1 }), /Invalid token count/);
  assert.throws(() => fit({ limit: 10, count: () => 2 ** 32 + 1 }), /exceed/);
});

test("automatic compression bounds bytes, messages and tokens while retaining the opening goal and recent exchanges", async (t) => {
  const { a } = await pair(t, false);
  for (let n = 1; n <= 110; n++)
    await append(a, me, n, n === 1 ? "开头目标🔬" : "需求-" + n, "回答-" + n);
  const current = create(a, {
    maxBytes: 1024,
    maxMessages: 7,
    summaryBytes: 224,
  });
  const input = await query(current);
  assert.match(history(input), /开头目标🔬/);
  assert.match(history(input), /回答-110/);
  assert.doesNotMatch(history(input), /回答-1"|回答-52"/);
  assert.ok(input.stats.bytes <= 1024 && input.stats.messages <= 7);
  assert.equal(
    input.stats.omittedTurns + input.stats.keptTurns + input.stats.summarizedTurns,
    110,
  );
  const constrained = create(a, {
    maxBytes: 1024,
    maxMessages: 7,
    summaryBytes: 224,
    tokenBudget: {
      limit: 45,
      reserve: 20,
      count: (e) => e.history.length * 8 + 1,
    },
  });
  const { stats } = await query(constrained);
  assert.ok(stats.inputTokens + stats.reservedTokens <= 45);
  assert.equal(stats.keptTurns, 1);
  assert.equal(stats.omittedTurns + stats.keptTurns + stats.summarizedTurns, 110);
  const impossible = create(a, {
    tokenBudget: { limit: 1, count: (e) => e.input.length },
  });
  await assert.rejects(query(impossible), { code: "INVALID_INPUT" });
});

for (const db of databases)
  test(
    db +
      " workspace service binds live Rust turns, queued snapshots, edits and erasure to one actor",
    async (t) => {
      const { a, b, ctx, live } = await pair(t, db === "PostgreSQL");
      assert.ok(ctx.usesStore(a));
      assert.ok(!ctx.usesStore(b));
      const worker = await live(a, { context: ctx });
      const { service, complete } = worker;
      const call = (method, p = {}, who = me) => service.call(who, method, p);
      const update = (revision, action, content) =>
        call("changeMemory", {
          revision,
          update: {
            action,
            key: "weekly",
            ...(content ? { content, hints: ["工单周报"] } : {}),
          },
        });
      assert.equal((await update(0, "remember", "WEEKLY_FIRST")).revision, 1);
      assert.equal((await call("listMemories", {}, other)).items.length, 0);
      const first = ask(),
        receipt = await call("submitTurn", first);
      assert.equal(receipt.contextRevision, 1);
      assert.deepEqual(await call("submitTurn", first), receipt);
      const exposed = await complete(me);
      assert.match(exposed.answer, /WEEKLY_FIRST/);
      assert.equal(exposed.question, first.text);
      const queued = ask(second, "工单周报", { mode: "queue" });
      assert.equal((await call("submitTurn", queued)).state, "queued");
      await update(1, "correct", "WEEKLY_SECOND");
      await service.flush();
      assert.equal((await call("getReceipt", queued)).state, "rejected");
      assert.equal(worker.launches, 1);
      const replay = ask(second, "工单周报", { mode: "queue" });
      assert.equal((await call("submitTurn", replay)).state, "queued");
      await service.flush();
      const selected = await complete(second);
      assert.match(selected.answer, /WEEKLY_SECOND/);
      assert.doesNotMatch(selected.answer, /WEEKLY_FIRST/);
      await call("submitTurn", ask(second, "工单周报", { useMemory: false }));
      assert.doesNotMatch((await complete(second)).answer, /WEEKLY_/);
      // The next question has no direct memory match. Finishing the preceding
      // turn adds inherited context, without changing the saved preferences.
      const active = await a.begin(start(me, 33, "工单周报", await query(ctx)));
      const waiting = ask(me, "航班选座", { mode: "queue" });
      assert.equal((await call("submitTurn", waiting)).state, "queued");
      await a.finish(active.lease, "succeeded", [
        {
          type: "message.completed",
          runId: active.lease.runId,
          data: { role: "assistant", messageId: "a33", text: "WEEKLY_SECOND" },
        },
      ]);
      await service.flush();
      assert.equal((await call("getReceipt", waiting)).state, "accepted");
      assert.match((await complete(me)).answer, /WEEKLY_SECOND/);
      await update(2, "forget");
      await call("submitTurn", ask());
      assert.doesNotMatch((await complete(me)).answer, /WEEKLY_/);
      assert.deepEqual(await b.memories.list(second), {
        revision: 3,
        items: [],
      });
      assert.equal(worker.launches, 5);
    },
  );
