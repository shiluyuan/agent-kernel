import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import {
  createSessionContext,
  createContextStore,
} from "../bindings/node/dist/context.mjs";
import { setup } from "./support/worker.mjs";

const scope = {
  tenantId: "tenant",
  subjectId: "owner",
  sessionId: "s",
  workspaceRef: "test",
  policyRef: "p",
};
const spec = {
  sessionId: "s",
  workspaceRef: "test",
  policyRef: "p",
  executionId: "ex",
  runId: "r",
  epoch: "epoch",
  backend: "acp-v1",
  input: "new",
  requiredCapabilities: [],
};
const turn = (n) => ({
  id: String(n),
  user: "user" + n,
  assistant: "reply" + n,
});
const bytes = (x) => Buffer.byteLength(JSON.stringify(x));
function session(n) {
  const ctx = createSessionContext(scope);
  for (let i = 1; i <= n; i++) ctx.append(turn(i));
  return ctx;
}

test("prepared history reaches the real worker and ACP peer as plain conversation data", async (t) => {
  const ctx = session(1);
  ctx.remember("language", "中文");
  ctx.append({ ...turn(2), assistant: '引号"\\\n🌊', agentId: "peer" });
  const options = { memoryKeys: ["language"] };
  const initial = await ctx.prepare(spec, options);
  // Fill the exact Rust history boundary without hitting the per-message character limit.
  const assistant = "ok";
  const overhead = bytes([
    ...initial.execution.history,
    { role: "user", content: "" },
    { role: "assistant", content: assistant },
  ]);
  const remaining = 256 * 1024 - overhead;
  const user =
    "🌊".repeat(Math.floor(remaining / 4)) + "a".repeat(remaining % 4);
  ctx.append({ id: "3", user, assistant });
  const { execution, stats } = await ctx.prepare(spec, options);
  assert.equal(stats.bytes, 256 * 1024);
  assert.equal(stats.bytes, bytes(execution.history));
  assert.equal(stats.messages, 7);
  assert.equal(execution.history[0].role, "user");
  assert.equal(spec.history, undefined);
  const { worker, events } = await setup(t);
  await worker.start(execution);
  assert.equal((await worker.completion).data.outcome, "succeeded");
  assert.equal(
    events.find((x) => x.type === "message.completed").data.text,
    "echo Earlier conversation (JSON):\n" +
      JSON.stringify(execution.history) +
      "\n\nCurrent user message:\nnew",
  );
});

test("UTF-8 budget includes brackets, separators, escaping, role and agentId, keeping a contiguous suffix", async () => {
  const ctx = session(1);
  ctx.append({ ...turn(2), user: '汉字🌊"\n'.repeat(50), agentId: "a" });
  const full = (await ctx.prepare(spec)).execution.history;
  const maxBytes = bytes(full.slice(2));
  assert.deepEqual(
    (await ctx.prepare(spec, { maxBytes })).execution.history,
    full.slice(2),
  );
  assert.deepEqual(
    (await ctx.prepare(spec, { maxBytes: maxBytes - 1 })).execution.history,
    [],
  );
  assert.equal(
    (await ctx.prepare(spec, { maxBytes: 2, maxMessages: 0 })).stats.bytes,
    2,
  );
  for (const options of [
    { maxBytes: 262145 },
    { maxBytes: 1 },
    { maxMessages: 129 },
    { maxMessages: 1.9 },
  ])
    await assert.rejects(ctx.prepare(spec, options), RangeError);
  const many = session(65);
  assert.deepEqual((await many.prepare(spec)).stats, {
    bytes: bytes((await many.prepare(spec)).execution.history),
    messages: 128,
    keptTurns: 64,
    omittedTurns: 1,
    summarizedTurns: 0,
    memories: 0,
  });
  many.append({ ...turn(66), user: "🌊".repeat(65536) });
  assert.equal((await many.prepare(spec)).stats.keptTurns, 0);
  assert.throws(() => many.append({ ...turn(67), user: "🌊".repeat(65537) }));
  assert.throws(() => many.append({ ...turn(68), user: "\ud800" }));
});

test("summary is opt-in and only sees dropped complete turns", async () => {
  const ctx = session(4);
  ctx.remember("key", "private");
  const original = ctx.snapshot();
  const options = {
    maxMessages: 3,
    summaryBytes: 5,
    summarize: async ({ turns, maxBytes }) => {
      assert.deepEqual(turns, [turn(1), turn(2), turn(3)]);
      assert.equal(maxBytes, 5);
      return "好";
    },
  };
  const { execution, stats } = await ctx.prepare(spec, options);
  assert.deepEqual(execution.history, [
    { role: "user", content: "Earlier conversation summary\n好" },
    { role: "user", content: "user4" },
    { role: "assistant", content: "reply4" },
  ]);
  assert.deepEqual(stats, {
    bytes: bytes(execution.history),
    messages: 3,
    keptTurns: 1,
    summarizedTurns: 3,
    omittedTurns: 0,
    memories: 0,
  });
  assert.equal(
    (await ctx.prepare(spec, { ...options, maxBytes: stats.bytes })).stats
      .bytes,
    stats.bytes,
  );
  await ctx.prepare(spec, { summarize: () => assert.fail("no overflow") });
  await assert.rejects(
    ctx.prepare(spec, { ...options, summaryBytes: 4, summarize: () => "好" }),
    /Summary exceeds/,
  );
  await assert.rejects(
    ctx.prepare(spec, {
      ...options,
      summarize: () => {
        throw Error("offline");
      },
    }),
    /offline/,
  );
  assert.deepEqual(ctx.snapshot(), original);
});

test("summary reservation includes escaped bytes and explicit memories", async () => {
  const ctx = session(6);
  ctx.remember("one", "🌱");
  const value = 'a"\n🌊';
  const options = {
    memoryKeys: ["one"],
    maxMessages: 4,
    summaryBytes: bytes(value),
    summarize: () => value,
  };
  const exact = await ctx.prepare(spec, options);
  assert.equal(exact.stats.keptTurns, 1);
  const maxBytes = exact.stats.bytes;
  assert.deepEqual(await ctx.prepare(spec, { ...options, maxBytes }), exact);
  const smaller = await ctx.prepare(spec, { ...options, maxBytes: maxBytes - 1 });
  assert.equal(smaller.stats.keptTurns, 0);
  assert.equal(smaller.stats.summarizedTurns, 6);
  assert.equal(smaller.stats.memories, 1);
  await assert.rejects(ctx.prepare(spec, {
    ...options,
    maxBytes: smaller.stats.bytes - 1,
    summarize: () => assert.fail("insufficient room for a summary"),
  }), /budget/);
  for (const oversized of [
    { maxBytes: 2 ** 32 + 512 },
    { maxMessages: 2 ** 32 + 4 },
    { summaryBytes: 2 ** 32 + 8 },
  ]) await assert.rejects(ctx.prepare(spec, { ...options, ...oversized }), RangeError);
});

test("abort or concurrent edits invalidate a pending summary", async () => {
  const ctx = session(3);
  const ctrl = new AbortController();
  await assert.rejects(
    ctx.prepare(spec, {
      maxMessages: 1,
      signal: ctrl.signal,
      summarize: ({ signal }) => {
        assert.equal(signal, ctrl.signal);
        ctrl.abort();
        return new Promise(() => {});
      },
    }),
    { name: "AbortError" },
  );
  await assert.rejects(
    ctx.prepare(spec, {
      maxMessages: 1,
      summarize: () => {
        ctx.append(turn(4));
        return "stale";
      },
    }),
    /changed/,
  );
});

test("scope mismatches, replay and collisions fail closed", async () => {
  const ctx = session(1);
  for (const key of [
    "sessionId",
    "workspaceRef",
    "policyRef",
    "botRef",
    "agentRef",
  ]) {
    await assert.rejects(ctx.prepare({ ...spec, [key]: "other" }), /scope/);
  }
  for (const extra of [{ history: [] }, { nativeSessionId: "resume" }, { contextPlan: {} }])
    await assert.rejects(ctx.prepare({ ...spec, ...extra }), /fresh/);
  assert.equal(ctx.append(turn(1)), false);
  assert.throws(
    () => ctx.append({ ...turn(1), assistant: "different" }),
    /conflict/,
  );
  assert.throws(
    () =>
      createSessionContext({ ...scope, subjectId: "other" }, ctx.snapshot()),
    /scope/,
  );
  assert.throws(
    () =>
      createSessionContext(scope, {
        ...ctx.snapshot(),
        turns: [turn(1), turn(1)],
      }),
    /Duplicate/,
  );
  ctx.remember("k", "secret");
  for (const o of [
    { memoryKeys: ["k", "k"] },
    { memoryKeys: ["unknown"] },
    { memoryKeys: ["k"], maxMessages: 0 },
  ])
    await assert.rejects(ctx.prepare(spec, o));
  assert.equal((await ctx.prepare(spec)).stats.memories, 0);
});

test("branches and snapshots own their data, memory copying is explicit", async () => {
  const ctx = session(3);
  ctx.remember("k", "secret");
  const branch = ctx.fork("branch", { throughTurnId: "2" });
  assert.deepEqual(branch.snapshot().turns, [turn(1), turn(2)]);
  assert.deepEqual(branch.snapshot().memories, []);
  branch.append({ ...turn(3), assistant: "different" });
  const snapshot = branch.snapshot();
  const restored = createSessionContext(branch.scope, snapshot);
  snapshot.turns[0].user = "mutated";
  assert.deepEqual(restored.snapshot(), branch.snapshot());
  const memory = ctx.fork("new", { throughTurnId: null, copyMemory: true });
  assert.equal(memory.snapshot().turns.length, 0);
  assert.equal(memory.forget("k"), true);
  assert.equal(memory.forget("k"), false);
  assert.equal(ctx.snapshot().memories.length, 1);
  assert.equal(ctx.snapshot().turns[2].assistant, "reply3");
  assert.throws(() => ctx.fork("s"), /new session/);
  assert.throws(
    () => ctx.fork("new", { throughTurnId: "missing" }),
    /branch point/,
  );
  await assert.rejects(branch.prepare(spec), /scope/);
});

test("SQLite context survives reopening, isolates all scope dimensions and rejects stale writers", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ctx-"));
  const path = join(dir, "test.db");
  let db = new DatabaseSync(path);
  t.after(async () => {
    if (db.isOpen) db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const ctx = session(1);
  ctx.remember("k", "secret");
  assert.equal(createContextStore(db).save(ctx), 1);
  db.close();
  db = new DatabaseSync(path);
  const store = createContextStore(db);
  for (const key of [...Object.keys(scope), "botRef", "agentRef"])
    assert.equal(store.load({ ...scope, [key]: "other" }), undefined);
  const { context, revision } = store.load(scope);
  assert.deepEqual(context.snapshot(), ctx.snapshot());
  context.forget("k");
  assert.equal(store.save(context, revision), 2);
  assert.throws(() => store.save(ctx, revision), /conflict/);
  assert.throws(() => store.save(ctx), /conflict/);
  assert.deepEqual(store.load(scope).context.snapshot().memories, []);
  assert.equal(store.save(ctx.fork("other")), 1);
});

test("context scope and selection bounds are checked before inspecting memory keys", async () => {
  const ctx = session(1);
  ctx.remember("language", "中文");
  const memoryKeys = ["language"];
  let reads = 0;
  memoryKeys[Symbol.iterator] = function* () {
    reads++;
    yield "language";
  };
  Object.defineProperty(memoryKeys, "0", {
    get() {
      reads++;
      return "language";
    },
  });
  await assert.rejects(ctx.prepare({ ...spec, sessionId: "other" }, { memoryKeys }), /outside context scope/);
  await assert.rejects(ctx.prepare(spec, { memoryKeys, maxMessages: 0 }), /Invalid memory selection/);
  await assert.rejects(ctx.prepare(spec, { memoryKeys }), TypeError);
  assert.equal(reads, 0);
  const prepared = await ctx.prepare(spec, { memoryKeys: ["language"] });
  assert.equal(prepared.stats.memories, 1);
});
