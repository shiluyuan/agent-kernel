import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openAgentTurns,
  modelStep,
  memoryBank,
  TurnConflict,
  classifyModelFailure,
} from "../bindings/host/dist/index.mjs";

const scope = { ownerId: "u", agentId: "a", provider: "test", threadId: "t" };
function fixture(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agent-step-"));
  const filename = join(dir, "data.sqlite"),
    key = randomBytes(32);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const open = () =>
    openAgentTurns({
      filename,
      key,
      authorize: () => true,
      validateState: () => true,
      validate: () => true,
      ...extra,
    });
  return { open, filename };
}
test("checkpoint transactions roll back nested state and isolate concurrent owners", (t) => {
  const { open, filename } = fixture(t);
  const a = open(),
    b = open();
  assert.throws(
    () =>
      a.commitCheckpoint(scope, "report", 0, () => {
        a.saveState(scope, 0, { x: 1 });
        throw Error("stop");
      }),
    /stop/,
  );
  assert.equal(b.loadState(scope).version, 0);
  a.commitCheckpoint(scope, "report", 0, () => {
    a.saveState(scope, 0, { x: 2 });
    return { text: "CONFIDENTIAL-REPORT" };
  });
  assert.throws(
    () => b.commitCheckpoint(scope, "report", 0, () => ({})),
    TurnConflict,
  );
  assert.equal(b.checkpoint({ ...scope, ownerId: "v" }, "report").value, null);
  assert.equal(b.loadState(scope).value.x, 2);
  assert.throws(() => b.commitCheckpoint(scope, "report", 1, async () => 42));
  assert.ok(!readFileSync(filename).includes("CONFIDENTIAL-REPORT"));
  a.close();
  b.close();
});
test("503, Retry-After, clock, operator retry, stale and duplicate submissions", async (t) => {
  let n = 1000,
    calls = 0;
  const { open } = fixture(t);
  const a = open();
  const opts = { now: () => n };
  const step = modelStep(a, scope, "one", opts);
  const fail = async () => {
    calls++;
    throw Object.assign(Error("no raw errors here"), {
      status: 503,
      retryAfter: "3",
    });
  };
  const commit = () => {};
  const r = await step.run({ revision: 0, invoke: fail, commit });
  assert.deepEqual([r.attempt, r.kind, r.retryAt], [1, "unavailable", 4000]);
  assert.equal(
    classifyModelFailure(
      { status: 429, retryAfter: new Date(9000).toUTCString() },
      1,
      n,
    ).retryAt,
    9000,
  );
  assert.equal(classifyModelFailure({ status: 401 }).kind, "blocked");
  await assert.rejects(
    step.run({ revision: r.revision, invoke: fail, commit }),
    TurnConflict,
  );
  a.close();
  n = 4000;
  const b = open(),
    c = open();
  const next = modelStep(b, scope, "one", opts);
  const invoke = async () => ++calls;
  const success = next.run({ revision: r.revision, invoke, commit });
  await assert.rejects(
    modelStep(c, scope, "one", opts).run({
      revision: r.revision,
      invoke,
      commit,
    }),
    TurnConflict,
  );
  assert.equal((await success).kind, "succeeded");
  assert.equal(calls, 2);
  b.close();
  c.close();
});
test("expired attempt needs explicit confirmation, late result cannot overwrite recovery", async (t) => {
  let n = 1;
  const a = fixture(t).open();
  const step = modelStep(a, scope, "two", { now: () => n, leaseMs: 100 });
  let finish,
    delivered = [];
  const commit = (x) => delivered.push(x);
  const live = step.run({
    revision: 0,
    invoke: () => new Promise((r) => (finish = r)),
    commit,
  });
  n = 101;
  assert.equal(step.status().kind, "uncertain");
  await assert.rejects(
    step.run({ revision: 1, invoke: async () => 2, commit }),
    TurnConflict,
  );
  await step.reconcile({ revision: 1, lookup: async () => 3, commit });
  finish(1);
  await assert.rejects(live, TurnConflict);
  assert.deepEqual(delivered, [3]);
  a.close();
});
test("only literal confirmation retries an ambiguous call and exhausted calls still reconcile", async (t) => {
  let n = 0,
    calls = 0;
  const db = fixture(t).open();
  t.after(() => db.close());
  const step = modelStep(db, scope, "retry", { now: () => n, maxAttempts: 2 });
  const delivered = [];
  const commit = (answer) => delivered.push(answer);
  const invoke = async () => {
    calls++;
    throw Object.assign(Error("private provider response"), {
      status: 408,
      toJSON() {
        throw Error("must not serialize provider errors");
      },
    });
  };
  const first = await step.run({ revision: 0, invoke, commit });
  assert.deepEqual(first, {
    revision: 2,
    kind: "uncertain",
    attempt: 1,
    status: 408,
    retryAt: 1000,
    retryable: true,
  });
  n = first.retryAt;
  const retry = { revision: first.revision, invoke, commit };
  await assert.rejects(
    step.run({ ...retry, confirmUncertain: "true" }),
    TurnConflict,
  );
  const last = await step.run({ ...retry, confirmUncertain: true });
  assert.equal(last.retryable, false);
  n = last.retryAt;
  await assert.rejects(
    step.run({
      revision: last.revision,
      invoke,
      commit,
      confirmUncertain: true,
    }),
    TurnConflict,
  );
  const final = await step.reconcile({
    revision: last.revision,
    lookup: async (ticket) => {
      assert.deepEqual(ticket, { name: "retry", attempt: 2 });
      return "found";
    },
    commit,
  });
  assert.equal(final.kind, "succeeded");
  assert.deepEqual(delivered, ["found"]);
  assert.equal(calls, 2);
});
test("real HTTP tool stores once, loses response, survives process reopen and uses GET only", async (t) => {
  let writes = 0,
    reads = 0,
    available = false,
    token;
  const service = createServer((req, res) => {
    if (req.method === "POST") {
      writes++;
      token = req.headers["idempotency-key"];
      req.socket.destroy();
      return;
    }
    reads++;
    if (!available || req.headers["idempotency-key"] !== token) {
      res.writeHead(404).end();
      return;
    }
    res.end("saved");
  });
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  t.after(() => service.close());
  const url = "http://127.0.0.1:" + service.address().port;
  const { open } = fixture(t, {
    lookupReceipt: async (_, q) => {
      const res = await fetch(url, { headers: { "Idempotency-Key": q.claim } });
      return res.ok
        ? {
            kind: "tool",
            id: q.toolCallId,
            claim: q.claim,
            status: "resolved",
            content: await res.text(),
          }
        : null;
    },
  });
  const a = open(),
    ids = { threadId: "t", runId: "r" };
  a.record(scope, {
    events: [
      { type: "RUN_STARTED", ...ids },
      { type: "TOOL_CALL_START", toolCallName: "send", toolCallId: "z" },
      { type: "TOOL_CALL_END", toolCallId: "z" },
      { type: "RUN_FINISHED", ...ids },
    ],
    messages: [
      {
        role: "assistant",
        id: "m",
        toolCalls: [
          {
            id: "z",
            type: "function",
            function: { name: "send", arguments: "{}" },
          },
        ],
      },
    ],
  });
  const execute = async ({ claim }) =>
    (
      await fetch(url, {
        method: "POST",
        headers: { "Idempotency-Key": claim },
      })
    ).text();
  assert.equal(await a.executeTool(scope, "r", "z", execute), "unknown");
  a.close();
  const b = open();
  available = true;
  assert.equal(await b.executeTool(scope, "r", "z", execute), "settled");
  assert.equal(
    b.prepare(scope, "r", "two", 0).input.messages.at(-1).content,
    "saved",
  );
  assert.deepEqual([writes, reads], [1, 2]);
  b.close();
});
test("semantic recall, correction, stale form, forgetting, expiry, model and owner isolation", async (t) => {
  let time = 1000;
  const { open } = fixture(t);
  let a = open();
  const embedding = {
    model: "test",
    embed: async (x) => (x === "else" ? [0, 1] : [1, 0]),
  };
  const options = { embedding, now: () => time };
  let bank = memoryBank(a, scope, options);
  const action = { key: "format", action: "remember", content: "按渠道分组" };
  await bank.change(0, action);
  a.close();
  a = open();
  bank = memoryBank(a, scope, options);
  assert.equal(
    (await bank.recall("service summary"))[0].content,
    action.content,
  );
  assert.equal((await bank.recall("else")).length, 0);
  assert.equal(
    (await memoryBank(a, { ...scope, ownerId: "other" }, options).recall("x"))
      .length,
    0,
  );
  await assert.rejects(bank.change(1, action), TurnConflict);
  await bank.change(1, {
    ...action,
    action: "correct",
    content: "汇总工单时附明细",
  });
  assert.equal(bank.list().items.length, 1);
  assert.equal(
    (await memoryBank(a, scope).recall("ticket breakdown"))[0].id,
    "format",
  );
  assert.ok(!JSON.stringify(bank.list()).includes("vector"));
  await assert.rejects(
    bank.change(1, { action: "forget", key: action.key }),
    TurnConflict,
  );
  await bank.change(2, { action: "forget", key: action.key });
  assert.deepEqual(await bank.recall("x"), []);
  await bank.change(3, { ...action, expiresAt: new Date(1500).toISOString() });
  time = 2000;
  assert.deepEqual(bank.list().items, []);
  a.close();
});
