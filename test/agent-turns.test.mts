import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  openAgentTurns,
  TurnConflict,
  createAgentPipeline,
} from "../bindings/host/dist/agent-turns.mjs";

const scope = {
    ownerId: "user",
    agentId: "a",
    provider: "demo",
    threadId: "s",
  },
  run = { threadId: "s", runId: "r" };
const options = {
  filename: ":memory:",
  key: randomBytes(32),
  authorize: () => true,
  validate: (j, a) =>
    j.kind === "interrupt" ? a.payload === true : typeof a.content === "string",
  validateState: (v) => Number.isInteger(v.n),
};
const start = { ...run, type: "RUN_STARTED" };
const end = { ...run, type: "RUN_FINISHED" };
const tool = (k) => ({
  id: k,
  type: "function",
  function: { name: "pick", arguments: '{"type":"year"}' },
});
const toolEvents = (k) => [
  { type: "TOOL_CALL_START", toolCallId: k, toolCallName: "pick" },
  { type: "TOOL_CALL_ARGS", toolCallId: k, delta: tool(k).function.arguments },
  { type: "TOOL_CALL_END", toolCallId: k },
];
function fixture(ids = ["a", "b"]) {
  return {
    events: [
      start,
      ...ids.flatMap(toolEvents),
      {
        type: "REASONING_ENCRYPTED_VALUE",
        subtype: "tool-call",
        entityId: "a",
        encryptedValue: "opaque-private",
      },
      end,
    ],
    messages: [{ id: "m", role: "assistant", toolCalls: ids.map(tool) }],
  };
}
test("two windows, encrypted history, ordered disposition, restart and one reservation", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "turns-")),
    filename = join(dir, "store.db");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const open = () => openAgentTurns({ ...options, filename });
  const a = open(),
    b = open();
  const view = a.record(scope, fixture());
  assert.deepEqual(
    view.pending.map((j) => j.id),
    ["a", "b"],
  );
  assert.ok(!JSON.stringify(view).includes("opaque-private"));
  const { claim } = a.claim(scope, "r", "a");
  assert.throws(() => b.claim(scope, "r", "a"), TurnConflict);
  assert.ok(!JSON.stringify(b.pending(scope, "r")).includes(claim));
  const reply = {
    kind: "tool",
    id: "a",
    content: "2026",
    status: "resolved",
    claim,
  };
  assert.throws(
    () => a.answer(scope, "r", { ...reply, claim: "other" }),
    /claim/,
  );
  a.answer(scope, "r", reply);
  assert.equal(
    b.answer(scope, "r", Object.fromEntries(Object.entries(reply).reverse()))
      .pending.length,
    1,
  );
  assert.throws(
    () => a.answer(scope, "r", { ...reply, content: "2027" }),
    TurnConflict,
  );
  assert.throws(() => a.prepare(scope, "r", "r2", 0), /Outstanding/);
  a.close();
  b.close();
  assert.ok(!readFileSync(filename).includes("opaque-private"));
  const c = open();
  t.after(() => c.close());
  assert.throws(
    () => c.pending({ ...scope, provider: "other" }, "r"),
    TurnConflict,
  );
  assert.throws(
    () => c.pending({ ...scope, ownerId: "other" }, "r"),
    TurnConflict,
  );
  c.answer(scope, "r", { kind: "tool", id: "b", status: "timeout" });
  const { fresh, input } = c.prepare(scope, "r", "r2", 0);
  assert.ok(fresh);
  assert.equal(input.messages[0].toolCalls[0].encryptedValue, "opaque-private");
  assert.deepEqual(
    input.messages.slice(1).map((m) => [m.toolCallId, m.content, m.error]),
    [
      ["a", "2026", undefined],
      ["b", "", "timeout"],
    ],
  );
  assert.deepEqual(c.prepare(scope, "r", "r2", 0), { fresh: false, input });
  assert.throws(() => c.prepare(scope, "r", "r3", 0), TurnConflict);
});
test("a same-value state write fences duplicate prepare, receipt lookup and direct record", async (t) => {
  let reads = 0;
  const db = openAgentTurns({
    ...options,
    lookupReceipt: async () => { reads++; return null; },
  });
  t.after(() => db.close());
  db.saveState(scope, 0, { n: 1 });
  db.record(scope, { events: [start, end], messages: [] });
  assert.equal(db.prepare(scope, "r", "r2", 1).fresh, true);
  db.saveState(scope, 1, { n: 1 });
  const stale = { message: "Stale reservation" };
  for (const version of [1, 2])
    assert.throws(() => db.prepare(scope, "r", "r2", version), stale);
  await assert.rejects(db.reconcile(scope, "r"), stale);
  assert.equal(reads, 0);
  const events = [start, end].map((e) => ({ ...e, runId: "r2" }));
  for (const state of [{}, { baseVersion: 2, state: { n: 2 } }])
    assert.throws(() => db.record(scope, { events, messages: [], ...state }), stale);
  assert.equal(db.pending(scope, "r").closed, true);
  assert.deepEqual(db.loadState(scope), { version: 2, value: { n: 1 } });
});

test("state versions, snapshot revocation, authorization, expiry and complete resume", (t) => {
  let now = 0;
  const db = openAgentTurns({ ...options, now: () => now });
  t.after(() => db.close());
  db.saveState(scope, 0, { n: 1 });
  assert.throws(() => db.saveState(scope, 0, { n: 2 }), TurnConflict);
  assert.throws(() => db.saveState(scope, 1, { n: "bad" }));
  const messages = [{ id: "m", role: "assistant", content: "A" }];
  const events = [
    start,
    {
      type: "REASONING_ENCRYPTED_VALUE",
      subtype: "message",
      entityId: "m",
      encryptedValue: "old",
    },
    { type: "MESSAGES_SNAPSHOT", messages },
    {
      ...end,
      outcome: {
        type: "interrupt",
        interrupts: [
          { id: "q1", reason: "Approve", expiresAt: new Date(5).toISOString() },
          { id: "q2", reason: "Approve" },
        ],
      },
    },
  ];
  db.record(scope, { events, messages });
  const reply = {
    kind: "interrupt",
    id: "q1",
    status: "resolved",
    payload: true,
  };
  assert.throws(
    () => db.answer(scope, "r", { ...reply, payload: "yes" }),
    /Invalid answer/,
  );
  db.answer(scope, "r", Object.fromEntries(Object.entries(reply).reverse()));
  assert.throws(() => db.prepare(scope, "r", "r2", 1), /Outstanding/);
  db.answer(scope, "r", { ...reply, id: "q2" });
  now = 10;
  assert.throws(() => db.prepare(scope, "r", "r2", 1), /Expired/);
  db.answer(scope, "r", { kind: "interrupt", id: "q1", status: "cancelled" });
  assert.throws(() => db.prepare(scope, "r", "r2", 0), TurnConflict);
  const { input } = db.prepare(scope, "r", "r2", 1);
  assert.deepEqual(input.messages, messages);
  assert.deepEqual(input.state, { n: 1 });
  assert.deepEqual(
    input.resume.map((r) => r.status),
    ["cancelled", "resolved"],
  );
});
test("bad ordering, cross-run attempts, revoked permissions and denied calls", (t) => {
  const db = openAgentTurns({
    ...options,
    authorize: (_, op) => !["execute", "present"].includes(op),
  });
  t.after(() => db.close());
  const bad = fixture();
  bad.events[bad.events.length - 1] = {
    ...end,
    outcome: { type: "success", pendingToolCallIds: ["b", "a"] },
  };
  assert.throws(() => db.record(scope, bad), /order/);
  const f = fixture(["a"]);
  f.events[2].runId = "other";
  assert.throws(() => db.record(scope, f), /Mixed/);
  const view = db.record(scope, fixture(["a"]));
  assert.deepEqual(view.pending, [{ id: "a", kind: "tool", denied: true }]);
  assert.throws(() => db.claim(scope, "r", "a"), /denied/);
  assert.throws(() =>
    db.answer(scope, "r", {
      id: "a",
      kind: "tool",
      status: "denied",
      content: "x",
    }),
  );
  db.answer(scope, "r", { id: "a", kind: "tool", status: "denied" });
  assert.equal(
    db.prepare(scope, "r", "r2", 0).input.messages.at(-1).error,
    "denied",
  );
});
test("private dispatch rechecks policy, protects routing and never calls a provider twice", async () => {
  let allowed = true,
    executions = 0,
    late;
  const trace = [];
  const options = {
    authorize: () => allowed,
    observe: (ctx, status) => trace.push({ ctx, status }),
  };
  const run = async () => {
    executions++;
    return "private result";
  };
  const dispatch = createAgentPipeline({
    ...options,
    middleware: [
      async (ctx, next) => {
        assert.ok(Object.isFrozen(ctx));
        late = next;
        assert.equal(await next(), undefined);
        assert.throws(next, /Repeated/);
      },
    ],
  });
  assert.equal(
    await dispatch({ ...scope, secret: "credential" }, "r", run),
    "private result",
  );
  assert.throws(late, /late/);
  assert.doesNotMatch(JSON.stringify(trace), /credential|private result/);
  assert.deepEqual(
    trace.map((t) => t.status),
    ["started", "succeeded"],
  );
  const revoke = createAgentPipeline({
    ...options,
    middleware: [
      async (ctx, next) => {
        allowed = false;
        await next();
      },
    ],
  });
  await assert.rejects(revoke(scope, "r2", run), /denied/);
  assert.equal(trace.at(-1).status, "blocked");
  allowed = true;
  await assert.rejects(
    dispatch(scope, "r3", run, AbortSignal.abort()),
    /abort/i,
  );
  assert.equal(trace.at(-1).status, "cancelled");
  assert.equal(executions, 1);
});

test("lost response after external execution: only lookup can settle the original claim and run", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "receipt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, "turns.db");
  let reply = null,
    ticket,
    permit = true;
  const open = () =>
    openAgentTurns({
      ...options,
      filename,
      authorize: (_, op) => op !== "reconcile" || permit,
      lookupReceipt: async (s, q) => {
        assert.deepEqual(scope, s);
        ticket = q;
        return reply;
      },
    });
  let a = open();
  a.record(scope, fixture(["a"]));
  const { claim } = a.claim(scope, "r", "a");
  const ledger = new Map([[claim, "result42"]]);
  a.close();
  a = open();
  const tool = () => a.reconcile(scope, "r", { toolCallId: "a" });
  try {
    assert.equal(await tool(), "unknown");
    assert.equal(ticket.claim, claim);
    assert.equal(ticket.toolCallId, "a");
    assert.ok(!("input" in ticket));
    assert.throws(() => a.claim(scope, "r", "a"), TurnConflict);
    reply = {
      kind: "tool",
      status: "resolved",
      id: "a",
      claim: "wrong",
      content: "bad",
    };
    await assert.rejects(tool(), /Mismatched/);
    reply = { ...reply, claim, content: ledger.get(claim) };
    permit = false;
    await assert.rejects(tool(), /denied/);
    permit = true;
    const b = open();
    try {
      assert.deepEqual(
        await Promise.all([
          tool(),
          b.reconcile(scope, "r", { toolCallId: "a" }),
        ]),
        ["settled", "settled"],
      );
    } finally {
      b.close();
    }
    assert.equal(
      a.prepare(scope, "r", "r2", 0).input.messages.at(-1).content,
      "result42",
    );
    a.close();
    a = open();
    assert.equal(a.prepare(scope, "r", "r2", 0).fresh, false);
    reply = null;
    assert.equal(await a.reconcile(scope, "r"), "unknown");
    assert.deepEqual(ticket, {
      kind: "continuation",
      runId: "r",
      nextRunId: "r2",
    });
    reply = {
      kind: "continuation",
      turn: { events: [start, end], messages: [] },
    };
    await assert.rejects(a.reconcile(scope, "r"), /Mismatched/);
    reply.turn.events = reply.turn.events.map((e) => ({ ...e, runId: "r2" }));
    assert.equal(await a.reconcile(scope, "r"), "settled");
    assert.deepEqual(a.pending(scope, "r2").pending, []);
    await assert.rejects(a.reconcile(scope, "r"), TurnConflict);
  } finally {
    a.close();
  }
});
test("revoke or abort during a lookup preserves a pending tool", async () => {
  let allow = true;
  const ctrl = new AbortController();
  const a = openAgentTurns({
    ...options,
    authorize: (s, op) => op !== "resolve" || allow,
    lookupReceipt: async (s, { claim }) => {
      allow = false;
      return {
        kind: "tool",
        id: "a",
        status: "resolved",
        claim,
        content: "ok",
      };
    },
  });
  try {
    a.record(scope, fixture(["a"]));
    a.claim(scope, "r", "a");
    await assert.rejects(
      a.reconcile(scope, "r", { toolCallId: "a" }),
      /Access denied/,
    );
    ctrl.abort();
    await assert.rejects(
      a.reconcile(scope, "r", { toolCallId: "a", signal: ctrl.signal }),
      /abort/i,
    );
    assert.equal(a.pending(scope, "r").pending[0].claimed, true);
  } finally {
    a.close();
  }
});

test("chunked calls, child events and nested opaque withdrawal use final-history slots", (t) => {
  const warnings = [];
  const db = openAgentTurns({ ...options, warn: (x) => warnings.push(x) });
  t.after(() => db.close());
  const messages = [
    { id: "a", role: "assistant", toolCalls: ["a", "b", "c"].map(tool) },
    { id: "m", role: "activity" },
  ];
  const chunk = (toolCallId) => ({ type: "TOOL_CALL_CHUNK", toolCallId });
  const opaque = (subtype, entityId, encryptedValue) => ({
    type: "REASONING_ENCRYPTED_VALUE", subtype, entityId, encryptedValue,
  });
  const events = [
    start, chunk("c"), chunk(), chunk("a"), chunk("b"), chunk("a"), chunk(),
    { type: "TOOL_CALL_RESULT", toolCallId: "a" },
    { type: "TOOL_CALL_RESULT", toolCallId: "b", subagentRunId: "child" },
    { ...chunk("ignored"), subagentRunId: "child" },
    opaque("tool-call", "a", "old"), opaque("message", "m", "ignore"),
    { type: "MESSAGES_SNAPSHOT", messages: [
      { id: "a", encryptedValue: "final", toolCalls: [{ id: "a" }] },
      { id: "removed", toolCalls: [{ id: "a", encryptedValue: "ignored" }] },
    ] },
    { ...end, outcome: { type: "success", pendingToolCallIds: ["c", "b"] } },
  ];
  const view = db.record(scope, { messages, events });
  assert.deepEqual(view.pending.map((j) => j.id), ["c", "b"]);
  assert.deepEqual(warnings, ["opaque_target_unavailable"]);
  for (const { id } of view.pending)
    db.answer(scope, "r", { kind: "tool", id, status: "denied" });
  const input = db.prepare(scope, "r", "next", 0).input;
  assert.deepEqual(input.messages[0], { ...messages[0], encryptedValue: "final" });
  assert.deepEqual(input.messages[1], messages[1]);
});

test("cancellation discards unfinished actions but never permits a claimed tool to be denied", (t) => {
  const db = openAgentTurns(options);
  t.after(() => db.close());
  const events = [start, { type: "TOOL_CALL_CHUNK" }, end];
  assert.throws(() => db.record(scope, { events, messages: [] }), /Invalid identity/);
  events[2] = { ...end, outcome: { type: "cancelled", pendingToolCallIds: ["orphan"] } };
  assert.deepEqual(db.record(scope, { events, messages: [] }).pending, []);
  const next = fixture(["a"]);
  next.events[0] = { ...start, runId: "next" };
  next.events[next.events.length - 1] = { ...end, runId: "next" };
  db.record(scope, next);
  const { claim } = db.claim(scope, "next", "a");
  const reply = { kind: "tool", id: "a", claim };
  for (const status of ["cancelled", "timeout", "denied"])
    assert.throws(() => db.answer(scope, "next", { ...reply, status }), TurnConflict);
  assert.throws(() => db.answer(scope, "next", { ...reply, status: "failed", payload: true }), /fields/);
  db.answer(scope, "next", { ...reply, status: "failed" });
  assert.equal(db.prepare(scope, "next", "final", 0).input.messages.at(-1).error, "failed");
});
