import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openAgentTurns, TurnConflict } from "../bindings/host/dist/agent-turns.mjs";

const scope = { ownerId: "one", threadId: "t", agentId: "a", provider: "test" };

test(
  "post committed, caller killed and both stores reopened: 4 callers read one external receipt",
  { timeout: 15000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "agent-receipt-"));
    const clients = [];
    async function kill(p) {
      if (p.exitCode != null || p.signalCode) return;
      const exited = once(p, "exit");
      p.kill("SIGKILL");
      await exited;
    }
    t.after(async () => {
      await Promise.all(clients.map(kill));
      rmSync(dir, { recursive: true, force: true });
    });
    async function message(p) {
      const [value] = await once(p, "message", { signal: t.signal });
      return value;
    }
    function spawn(params) {
      const p = fork(new URL("./fixtures/receipt-host.mjs", import.meta.url), {
        env: { PATH: process.env.PATH },
        execArgv: [],
      });
      clients.push(p);
      p.send(params);
      return p;
    }
    const external = { service: true, filename: join(dir, "remote.db") };
    const local = { key: [...randomBytes(32)], filename: join(dir, "host.db") };
    const service = spawn(external);
    const port = await message(service);
    const written = message(service);
    const host = spawn({ ...local, port, start: true });
    assert.equal(await written, "committed");
    await kill(host);
    await kill(service);
    const reopened = spawn(external);
    const next = await message(reopened);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => message(spawn({ ...local, port: next }))),
    );
    assert.equal(results.filter((r) => r.fresh).length, 1);
    for (const r of results) {
      assert.equal(r.status, "settled");
      assert.equal(r.content, "confirmed-1");
    }
    const db = new DatabaseSync(external.filename, { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM orders").get().n, 1);
      assert.deepEqual(
        db
          .prepare("SELECT method FROM audit ORDER BY rowid")
          .all()
          .map((r) => r.method),
        ["POST", "GET"],
      );
    } finally {
      db.close();
    }
  },
);

const ids = { threadId: "t", runId: "r" };
const reply = (ticket, content = "ok") => ({
  kind: "tool",
  id: ticket.toolCallId,
  status: "resolved",
  claim: ticket.claim,
  content,
});

function setup(t, opts = {}) {
  const path = mkdtempSync(join(tmpdir(), "receipt-gate-"));
  const filename = join(path, "store.sqlite"),
    key = randomBytes(32);
  const opened = [];
  const open = (extra = {}) => {
    const a = openAgentTurns({
      filename,
      key,
      authorize: () => true,
      validate: () => true,
      validateState: () => true,
      ...opts,
      ...extra,
    });
    opened.push(a);
    return a;
  };
  t.after(() => {
    for (const x of opened) x.close();
    rmSync(path, { recursive: true, force: true });
  });
  const first = open();
  const calls = ["x", "y"];
  first.record(scope, {
    events: [
      { type: "RUN_STARTED", ...ids },
      ...calls.flatMap((toolCallId) => [
        { type: "TOOL_CALL_START", toolCallName: "write", toolCallId },
        { type: "TOOL_CALL_END", toolCallId },
      ]),
      { type: "RUN_FINISHED", ...ids },
    ],
    messages: [
      {
        role: "assistant",
        id: "m",
        toolCalls: calls.map((id) => ({
          type: "function",
          id,
          function: { name: "write", arguments: '{"label":"private-input"}' },
        })),
      },
    ],
  });
  const claim = first.claim(scope, "r", "x").claim;
  return { open, first, claim, filename };
}
const query = (host, signal) =>
  host.reconcile(scope, "r", { toolCallId: "x", signal });

test("100 simultaneous readers join one lookup, while another tool settles independently", async (t) => {
  const gate = Promise.withResolvers();
  let reads = 0;
  const { first, open } = setup(t, {
    lookupReceipt: async (_, ticket) => {
      reads++;
      if (ticket.toolCallId === "x") await gate.promise;
      return reply(ticket);
    },
  });
  const b = open(),
    clients = [first, b];
  const group = Array.from({ length: 100 }, (_, i) => query(clients[i % 2]));
  first.claim(scope, "r", "y");
  assert.equal(await b.reconcile(scope, "r", { toolCallId: "y" }), "settled");
  gate.resolve();
  assert.ok((await Promise.all(group)).every((s) => s === "settled"));
  assert.equal(reads, 2);
  assert.equal(first.pending(scope, "r").pending.length, 0);
});

test("timeout bounds an uncooperative callback, redacts errors, and never retries a write", async (t) => {
  let reads = 0,
    writes = 0;
  const warnings = [];
  const { first, open, claim, filename } = setup(t, {
    receiptPolicy: { timeoutMs: 15, maxAttempts: 2, backoffMs: 1 },
    warn: (code) => warnings.push(code),
    lookupReceipt: async (s, q, signal) => {
      reads++;
      if (reads === 1)
        throw Object.assign(Error("private-URL-" + q.claim), { status: 503 });
      await new Promise(() => {});
    },
  });
  const invoke = () =>
    first.executeTool(scope, "r", "x", async () => {
      writes++;
      return "bad";
    });
  assert.equal(await invoke(), "unknown");
  assert.deepEqual([reads, writes], [2, 0]);
  assert.deepEqual(warnings, [
    "receipt_unavailable",
    "receipt_timeout",
    "receipt_unknown",
  ]);
  assert.equal(readFileSync(filename).includes(claim), false);
  for (const status of ["denied", "timeout", "cancelled"]) {
    assert.throws(
      () => first.answer(scope, "r", { kind: "tool", id: "x", status }),
      TurnConflict,
    );
  }
  assert.throws(() => first.prepare(scope, "r", "next", 0), /Outstanding/);
  const b = open({ lookupReceipt: async (s, q) => reply(q) });
  assert.equal(await query(b), "settled");
  assert.equal(await invoke(), "settled");
  assert.equal(writes, 0);
});

test("Retry-After outlives a restart and later reads use the original claim and a strict scope", async (t) => {
  let time = 1000,
    calls = 0,
    observed;
  const { first, open, claim } = setup(t, {
    now: () => time,
    lookupReceipt: async (s, q) => {
      observed = { s, q };
      if (++calls === 1)
        throw Object.assign(Error("secret"), {
          status: 429,
          retryAfter: "120",
        });
      return reply(q);
    },
  });
  assert.equal(
    await first.reconcile({ ...scope, password: "private" }, "r", {
      toolCallId: "x",
    }),
    "unknown",
  );
  assert.deepEqual(observed, {
    s: scope,
    q: { kind: "tool", runId: "r", toolCallId: "x", name: "write", claim },
  });
  first.close();
  const next = open();
  time = 120999;
  assert.equal(await query(next), "unknown");
  assert.equal(calls, 1);
  time = 121000;
  assert.equal(await query(next), "settled");
  assert.equal(calls, 2);
});

test("closing or aborting an owner releases the lease and a late response cannot overwrite recovery", async (t) => {
  for (const close of [true, false]) {
    const gate = Promise.withResolvers(),
      stop = new AbortController();
    let seen;
    const { first, open } = setup(t, {
      lookupReceipt: async (_, q, signal) => {
        seen = signal;
        await gate.promise;
        return reply(q, "stale");
      },
    });
    const b = open({ lookupReceipt: async (_, q) => reply(q, "current") });
    const request = query(first, stop.signal);
    if (close) first.close();
    else stop.abort();
    await assert.rejects(request, { name: "AbortError" });
    assert(seen.aborted);
    assert.equal(await query(b), "settled");
    gate.resolve();
    b.answer(scope, "r", { kind: "tool", id: "y", status: "cancelled" });
    assert.equal(
      b.prepare(scope, "r", "next", 0).input.messages.at(-2).content,
      "current",
    );
  }
});

test("a revoked reader never retries after backoff or discloses the result", async (t) => {
  let allowed = true,
    calls = 0;
  const { first, open } = setup(t, {
    receiptPolicy: { timeoutMs: 500, maxAttempts: 3, backoffMs: 1 },
    authorize: (_, op, job) => op !== "reconcile" || !job || allowed,
    lookupReceipt: async () => {
      allowed = false;
      calls++;
      throw Object.assign(Error("secret"), { status: 503 });
    },
  });
  await assert.rejects(query(first), /Access denied/);
  assert.equal(calls, 1);
  allowed = true;
  assert.equal(
    await query(open({ lookupReceipt: async (_, q) => reply(q) })),
    "settled",
  );
});

test("the lookup cannot bypass a provider cooldown by cancelling its backoff", async (t) => {
  let time = 9000,
    reads = 0;
  const stop = new AbortController();
  const { first, open } = setup(t, {
    now: () => time,
    warn: (code) => {
      if (code === "receipt_unavailable") stop.abort();
    },
    lookupReceipt: async (_, q) => {
      if (++reads === 1)
        throw Object.assign(Error("private"), { status: 429, retryAfter: "1" });
      return reply(q);
    },
  });
  await assert.rejects(query(first, stop.signal), { name: "AbortError" });
  first.close();
  const b = open();
  assert.equal(await query(b), "unknown");
  assert.equal(reads, 1);
  time += 1000;
  assert.equal(await query(b), "settled");
  assert.equal(reads, 2);
});

test("the original lease cannot overwrite a later process after expiry", async (t) => {
  let current = 1000;
  const gate = Promise.withResolvers();
  const { first, open } = setup(t, {
    now: () => current,
    lookupReceipt: async (_, q) => {
      await gate.promise;
      return reply(q, "old");
    },
  });
  const stale = query(first);
  current += 60000;
  const b = open({ lookupReceipt: async (_, q) => reply(q, "new") });
  assert.equal(await query(b), "settled");
  gate.resolve();
  assert.equal(await stale, "settled");
  b.answer(scope, "r", { kind: "tool", id: "y", status: "cancelled" });
  assert.equal(
    b.prepare(scope, "r", "next", 0).input.messages.at(-2).content,
    "new",
  );
});

test("continuation reservations join a single read and reject stale state or revoked access before commit", async (t) => {
  for (const scenario of ["success", "stale", "revoked"]) {
    const gate = Promise.withResolvers();
    let reads = 0,
      allowed = true;
    const { first, claim, open } = setup(t, {
      authorize: (_, op) => op !== "resolve" || allowed,
      lookupReceipt: async (_, q) => {
        reads++;
        assert.equal(q.kind, "continuation");
        await gate.promise;
        const next = { threadId: "t", runId: q.nextRunId };
        return {
          kind: "continuation",
          turn: {
            events: [
              { type: "RUN_STARTED", ...next },
              { type: "RUN_FINISHED", ...next },
            ],
            messages: [],
          },
        };
      },
    });
    first.answer(scope, "r", {
      kind: "tool",
      id: "x",
      status: "resolved",
      claim,
      content: "ok",
    });
    first.answer(scope, "r", { kind: "tool", id: "y", status: "cancelled" });
    first.prepare(scope, "r", "next", 0);
    const b = open();
    const pending = first.reconcile(scope, "r");
    if (scenario === "success") {
      const duplicate = b.reconcile(scope, "r");
      gate.resolve();
      assert.deepEqual(await Promise.all([pending, duplicate]), [
        "settled",
        "settled",
      ]);
      assert.equal(first.pending(scope, "next").runId, "next");
    } else {
      if (scenario === "stale") b.saveState(scope, 0, {});
      else allowed = false;
      gate.resolve();
      await assert.rejects(
        pending,
        scenario === "stale" ? TurnConflict : /Access denied/,
      );
      assert.equal(b.pending(scope, "r").runId, "r");
    }
    assert.equal(reads, 1);
  }
});

test("no executor runs in a rollbackable callback or when an unknown operation has no lookup service", async (t) => {
  const warnings = [];
  const { first } = setup(t, { warn: (code) => warnings.push(code) });
  let writes = 0;
  const execute = () => {
    writes++;
    return "unexpected";
  };
  let request;
  first.commitCheckpoint(scope, "draft", 0, () => {
    request = first.executeTool(scope, "r", "y", execute);
    return 1;
  });
  await assert.rejects(request, /transaction/);
  assert.equal(await first.executeTool(scope, "r", "x", execute), "unknown");
  assert.equal(writes, 0);
  assert.deepEqual(warnings, ["receipt_unknown"]);
  const stop = new AbortController();
  const req = first.executeTool(
    scope,
    "r",
    "y",
    async () => new Promise(() => {}),
    stop.signal,
  );
  stop.abort();
  await assert.rejects(req, { name: "AbortError" });
  assert.equal(
    first.pending(scope, "r").pending.filter((j) => j.claimed).length,
    2,
  );
});
