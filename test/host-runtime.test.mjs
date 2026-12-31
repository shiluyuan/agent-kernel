import assert from "node:assert/strict";
import test from "node:test";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import {
  createAgentHost,
  openSqliteStore,
  createToolHandler,
  createHostApi,
} from "../bindings/host/dist/index.mjs";
import { createKernelClient } from "../bindings/node/dist/index.mjs";

const a = { ownerId: "one", sessionId: "room" };
const b = { ownerId: "two", sessionId: "room" };
const req = (input) => ({ input, clientRequestId: randomUUID() });
async function read(host, scope, check) {
  for (let i = 0; i < 400; i++) {
    const page = await host.history(scope);
    if (check(page)) return page;
    await wait(25);
  }
  assert.fail("timed out " + JSON.stringify(await host.history(scope)));
}
async function runtime(t) {
  const dir = await mkdtemp(join(tmpdir(), "host-runtime-"));
  const db = join(dir, "session.sqlite"),
    config = join(dir, "kernel.json");
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { w: dir },
      policies: {
        p: {
          workspaces: ["w"],
          backends: ["acp-v1"],
          capabilities: ["approval", "stream"],
        },
      },
      backends: {
        "acp-v1": {
          command: process.execPath,
          args: [resolve(import.meta.dirname, "fixtures/acp-peer.mjs")],
        },
      },
      timeoutSeconds: 30,
    }),
  );
  const store = await openSqliteStore(db);
  const errors = [];
  const host = await createAgentHost({
    store,
    createClient: createKernelClient,
    onError: (e) => errors.push(e),
    configure: () => ({
      clientOptions: {
        binary:
          process.env.KERNEL_BIN ||
          resolve(import.meta.dirname, "../target/debug/agent-kernel"),
        config,
      },
      execution: {
        backend: "acp-v1",
        workspaceRef: "w",
        policyRef: "p",
        requiredCapabilities: ["approval"],
      },
    }),
    project: (fact) =>
      ["approval.requested", "approval.resolved", "message.completed"].includes(
        fact.type,
      )
        ? [fact]
        : [],
  });
  t.after(async () => {
    await host.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  return { host, store, db };
}

test("multi-owner host keeps the worker alive for idempotent approvals, isolates concurrent sessions and reopens the same journal", async (t) => {
  const { host, store, db } = await runtime(t);
  const input = req("permissions");
  const [first, replay, other] = await Promise.all([
    host.start(a, input),
    host.start(a, input),
    host.start(b, input),
  ]);
  assert.equal(first.runId, replay.runId);
  assert.notEqual(first.created, replay.created);
  assert.notEqual(other.runId, first.runId);
  await assert.rejects(host.start(a, req("more")), { code: "BUSY" });
  await assert.rejects(host.start(a, { ...input, input: "mutated" }), {
    code: "CONFLICT",
  });
  await assert.rejects(host.cancel(a, other.runId), { code: "STALE_LEASE" });
  const pending = (e) => e.type === "approval.requested";
  const page = await read(
    host,
    a,
    (p) => p.events.filter(pending).length === 2,
  );
  await read(host, b, (p) => p.events.filter(pending).length === 2);
  await host.cancel(b, other.runId);
  const cancelled = await read(host, b, (p) => !p.active);
  assert.equal(cancelled.events.at(-1).data.status, "cancelled");
  for (const [i, f] of page.events.filter(pending).entries()) {
    const request = {
      runId: first.runId,
      requestId: f.data.requestId,
      optionId: "yes",
      clientRequestId: randomUUID(),
    };
    await assert.rejects(
      host.resolve(a, { ...request, requestId: "never-published" }),
      { code: "DENIED" },
    );
    await assert.rejects(host.resolve(a, { ...request, optionId: "always" }), {
      code: "DENIED",
    });
    await assert.rejects(host.resolve(b, request), { code: "STALE_LEASE" });
    await Promise.all([host.resolve(a, request), host.resolve(a, request)]);
    if (i === 0)
      await assert.rejects(host.resolve(a, { ...request, optionId: "no" }), {
        code: "CONFLICT",
      });
  }
  const done = await read(host, a, (p) => !p.active);
  assert.equal(done.events.at(-1).data.status, "succeeded");
  assert.equal(
    done.events.filter((e) => e.type === "approval.resolved").length,
    2,
  );
  assert.equal((await host.start(a, input)).status, "succeeded");
  assert.equal((await host.sessions(a.ownerId)).length, 1);
  const part = await host.history(a, { limit: 2 });
  assert.equal(part.hasMore, true);
  assert.deepEqual(
    (await host.history(a, { after: part.cursor })).events,
    done.events.slice(2),
  );
  await host.close();
  await store.close();
  const reopened = await openSqliteStore(db);
  try {
    assert.equal((await reopened.history(a)).latest, done.cursor);
  } finally {
    await reopened.close();
  }
});

test("HTTP rejects foreign owners, can replay an SSE page and does not cancel work on disconnect", async (t) => {
  const { host } = await runtime(t);
  const server = createServer(
    createHostApi({
      host,
      authenticate: (r) => r.headers["x-test-owner"],
      backend: "test",
    }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const base = "http://127.0.0.1:" + server.address().port;
  const headers = {
    "x-test-owner": a.ownerId,
    "content-type": "application/json",
  };
  assert.equal((await fetch(base + "/sessions")).status, 403);
  const start = await fetch(base + "/run", {
    headers,
    method: "POST",
    body: JSON.stringify({
      ...req("hello"),
      sessionId: a.sessionId,
      ownerId: "two",
    }),
  });
  assert.equal(start.status, 202);
  const ctrl = new AbortController();
  const response = await fetch(
    base + "/events?sessionId=room&after=0&format=page",
    {
      signal: ctrl.signal,
      headers: { ...headers, "Last-Event-ID": "1" },
    },
  );
  const stream = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let body = "";
  while (!body.includes("data: ")) body += (await stream.read()).value;
  const page = JSON.parse(body.split("data: ")[1].split("\n")[0]);
  assert.equal(page.events[0].sequence, 2);
  ctrl.abort();
  const end = await read(host, a, (p) => !p.active);
  assert.equal(end.events.at(-1).data.status, "succeeded");
  assert.equal((await host.history(b)).events.length, 0);
  assert.equal(
    (await fetch(base + "/history?sessionId=room&after=900", { headers }))
      .status,
    409,
  );
});

test("write then lose receipt, concurrent duplicate and late answer cannot trigger a second side effect", async (t) => {
  const s = await openSqliteStore();
  t.after(() => s.close());
  const { lease } = await s.begin({
    ...a,
    runId: "run",
    executionId: "exec",
    epoch: "1",
    ...req("save"),
  });
  const call = {
    executionId: "exec",
    epoch: "1",
    operationId: "op",
    callId: "1",
    tool: "save",
    input: { id: 7 },
  };
  const barrier = Promise.withResolvers(),
    waiter = Promise.withResolvers(),
    ctrl = new AbortController();
  let writes = 0;
  const fn = createToolHandler(s, lease, async (_, signal, scope) => {
    assert.equal(signal, ctrl.signal);
    assert.deepEqual(scope, lease);
    writes++;
    barrier.resolve();
    return waiter.promise;
  });
  const first = fn(call, ctrl.signal);
  await barrier.promise;
  assert.equal((await fn(call, ctrl.signal)).status, "unknown");
  ctrl.abort();
  assert.equal((await first).status, "unknown");
  waiter.resolve({ status: "succeeded", output: 42 });
  assert.equal(
    (await fn(call, new AbortController().signal)).status,
    "unknown",
  );
  assert.equal(writes, 1);
  await s.reconcileTool(lease, "op", "succeeded", {
    status: "succeeded",
    output: 42,
  });
  assert.equal((await fn(call, new AbortController().signal)).output, 42);
  await assert.rejects(
    fn({ ...call, input: { id: 9 } }, new AbortController().signal),
    { code: "CONFLICT" },
  );
  assert.equal(writes, 1);
});

test("run.closed survives an exit before worker ACK with the terminal event and native binding committed together", async (t) => {
  const store = await openSqliteStore();
  t.after(() => store.close());
  const start = {
    ...a,
    ...req("go"),
    epoch: "1",
    runId: "run",
    executionId: "exec",
  };
  const { lease } = await store.begin(start);
  const end = {
    ...lease,
    scope: "run",
    runtimeSequence: "1",
    type: "run.closed",
    data: { outcome: "succeeded", cleanup: "confirmed" },
  };
  const events = [
    { runId: "run", type: "run.status", data: { status: "succeeded" } },
  ];
  const close = { status: "succeeded", nativeSessionId: "binding-A" };
  await store.commit(lease, end, events, close);
  assert.deepEqual(await store.recover({ before: Date.now() + 1000 }), []);
  assert.equal((await store.begin(start)).status, "succeeded");
  const next = await store.begin({
    ...start,
    ...req("more"),
    runId: "run2",
    executionId: "exec2",
  });
  assert.equal(next.nativeSessionId, "binding-A");
  assert.equal(await store.commit(lease, end, events, close), false);
  await assert.rejects(
    store.commit(lease, { ...end, data: { outcome: "failed" } }, events, close),
    { code: "CONFLICT" },
  );
  assert.equal((await store.history(a)).events.length, 1);
  assert.equal((await store.history(a)).active.runId, "run2");
});

test("no resolution of private, withdrawn or expired approvals reaches an old worker", async (t) => {
  const store = await openSqliteStore();
  const ready = Promise.withResolvers(),
    end = Promise.withResolvers();
  let calls = 0;
  const host = await createAgentHost({
    store,
    configure: () => ({ execution: { backend: "bridge-v1" } }),
    project: (f) =>
      f.data.requestId === "secret" || f.type !== "approval.requested"
        ? []
        : [f],
    createClient: async ({ commitEvent }) => ({
      completion: end.promise,
      async start({ runId, executionId, epoch, sessionId }) {
        let seq = 0;
        for (const [type, requestId] of [
          ["approval.requested", "secret"],
          ["approval.requested", "stale"],
          ["approval.expired", "stale"],
          ["approval.requested", "open"],
        ])
          await commitEvent({
            runId,
            executionId,
            epoch,
            sessionId,
            type,
            scope: "run",
            runtimeSequence: String(++seq),
            data: { requestId, options: [{ id: "yes" }] },
          });
        ready.resolve();
      },
      async cancel() {
        end.resolve({ data: { outcome: "cancelled", cleanup: "confirmed" } });
      },
      async resolveApproval() {
        calls++;
        return { accepted: true };
      },
      async close() {},
    }),
  });
  t.after(async () => {
    await host.close();
    await store.close();
  });
  const { runId } = await host.start(a, req("go"));
  await ready.promise;
  await wait(0);
  const respond = (requestId) =>
    host.resolve(a, {
      runId,
      requestId,
      optionId: "yes",
      clientRequestId: randomUUID(),
    });
  await assert.rejects(respond("secret"), { code: "DENIED" });
  await assert.rejects(respond("stale"), { code: "DENIED" });
  await store.recover({ before: Date.now() + 10 });
  await assert.rejects(respond("open"), { code: "STALE_LEASE" });
  assert.equal(calls, 0);
});
