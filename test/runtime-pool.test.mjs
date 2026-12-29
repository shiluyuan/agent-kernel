import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import {
  createKernelClient,
  createRuntimeManager,
  createRuntimeProfile,
  createRuntimePool,
} from "../bindings/node/index.mjs";

async function until(f) {
  for (let i = 0; i < 600; i++) {
    if (f()) return;
    await wait(10);
  }
  assert.fail("pool did not settle");
}
async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "kernel-pool-test-")),
    config = join(dir, "pool.json");
  const runtimePool = createRuntimePool(options);
  const clients = [];
  const program = {
    command: process.execPath,
    args: [resolve(import.meta.dirname, "fixtures/pool-peer.mjs")],
  };
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { w: dir },
      backends: { dsh: program, claude: program },
      policies: {
        p: {
          workspaces: ["w"],
          backends: ["dsh", "claude"],
          capabilities: ["stream", "native-resume"],
        },
      },
      timeoutSeconds: 15,
    }),
  );
  t.after(async () => {
    await Promise.allSettled(clients.map((c) => c.close()));
    await runtimePool.close();
    assert.equal(runtimePool.stats().workers, 0);
    await rm(dir, { recursive: true, force: true });
  });
  async function client(
    sessionId,
    owner = "owner",
    backend = "dsh",
    options = {},
  ) {
    const spec = {
      backend,
      sessionId,
      policyRef: "p",
      workspaceRef: "w",
      requiredCapabilities: ["stream"],
    };
    const events = [];
    const c = await createKernelClient({
      binary:
        process.env.KERNEL_BIN ??
        resolve(import.meta.dirname, "../target/release/agent-kernel"),
      config,
      runtimePool,
      runtimeSpec: spec,
      runtimeOwnerId: owner,
      env: {},
      commitEvent: (e) => {
        events.push(e);
      },
      ...options,
    });
    clients.push(c);
    const run = (input, params = {}) =>
      c.start({
        ...spec,
        epoch: "1",
        runId: randomUUID(),
        executionId: randomUUID(),
        input,
        ...params,
      });
    return Object.assign(c, { run, events });
  }
  return { client, pool: runtimePool, config };
}
test("pool validates limits and prevents unsupported sharing", () => {
  for (const options of [
    { maxWorkers: 0 },
    { maxWorkers: 1, maxIdleWorkers: 2 },
    { maxIdleWorkers: -1 },
    { maxActive: 1, maxPerOwner: 2 },
    { maxPending: -1 },
    { maxPerRuntime: 33 },
    { modes: { claude: "shared" } },
    { modes: { bad: "session" } },
  ])
    assert.throws(() => createRuntimePool(options));
});
test("one inbox can burst while a sibling waits, replays, and cancels", async (t) => {
  const { client, pool } = await fixture(t);
  const [a, b] = await Promise.all([client("a"), client("b")]);
  assert.equal(a.pid, b.pid);
  await Promise.all([a.run("burst"), b.run("hold")]);
  assert.equal((await a.completion).data.outcome, "succeeded");
  const deltas = a.events.filter((e) => e.type === "message.delta");
  assert.deepEqual(
    deltas.map((e) => e.data.text),
    Array.from({ length: 512 }, (_, i) => String(i)),
  );
  assert.ok(a.events.every((e) => e.sessionId === "a"));
  await a.close();
  assert.equal(pool.stats().active, 1);
  await until(() => b.events.some((e) => e.type === "run.input_accepted"));
  await b.replay("0");
  await b.cancel();
  assert.equal((await b.completion).data.outcome, "cancelled");
  assert.ok(b.events.every((e) => e.sessionId === "b"));
});
test("affinity survives overflow and blocks migration while a session is resident", async (t) => {
  const { client, pool } = await fixture(t, {
    maxWorkers: 2,
    maxPerRuntime: 2,
  });
  const a = await client("a"),
    b = await client("b"),
    c = await client("c");
  assert.equal(a.pid, b.pid);
  assert.notEqual(a.pid, c.pid);
  await Promise.all([a.run("a"), b.run("b"), c.run("c")]);
  await Promise.all([a.completion, b.completion, c.completion]);
  await Promise.all([a.close(), b.close(), c.close()]);
  const d = await client("d");
  const e = await client("e");
  assert.equal(d.pid, e.pid);
  const pending = client("a");
  await until(() => pool.stats().pending === 1);
  await d.close();
  const continued = await pending;
  assert.equal(continued.pid, a.pid);
  const { queue } = pool.stats();
  assert.equal(queue.waited, 1);
  assert.ok(queue.maxWaitMs > 0);
  assert.equal(queue.maxWaitMs, queue.totalWaitMs);
  queue.waited = 42;
  assert.equal(pool.stats().queue.waited, 1);
  const native = c.events.find((e) => e.type === "runtime.session_bound").data
    .nativeSessionId;
  const again = await client("c");
  assert.equal(again.pid, c.pid);
  await again.run("next", { nativeSessionId: native });
  assert.equal((await again.completion).data.outcome, "succeeded");
});
test("a route change drains the resident process before moving a session", async (t) => {
  const { client, pool } = await fixture(t);
  const a = await client("a");
  const b = await client("b");
  assert.equal(a.pid, b.pid);
  await a.run("first");
  await a.completion;
  await a.close();
  const moved = client("a", "owner", "dsh", { env: { LANG: "C" } });
  await until(() => pool.stats().pending === 1);
  assert.equal(pool.stats().launched, 1);
  assert.equal(pool.stats().runtimes[0].retiring, true);
  await b.run("sibling");
  assert.equal((await b.completion).data.outcome, "succeeded");
  await b.close();
  const c = await moved;
  assert.notEqual(a.pid, c.pid);
  assert.equal(pool.stats().workers, 1);
  await c.run("next");
  assert.equal((await c.completion).data.outcome, "succeeded");
});
test("actor, owner, settings and native ID fence execution identities", async (t) => {
  const { client } = await fixture(t);
  const a = await client("a"),
    b = await client("b"),
    c = await client("a", "another"),
    d = await client("d", "owner", "dsh", { runtimeActorId: "alice" }),
    e = await client("e", "owner", "dsh", { runtimeRevision: "new" });
  assert.equal(new Set([a.pid, c.pid, d.pid, e.pid]).size, 4);
  await assert.rejects(a.run("bad", { workspaceRef: "unknown" }), {
    code: "RUNTIME_SCOPE_MISMATCH",
  });
  await a.run("safe");
  await a.completion;
  const nativeSessionId = a.events.find(
    (e) => e.type === "runtime.session_bound",
  ).data.nativeSessionId;
  await b.run("no", { nativeSessionId });
  assert.equal((await b.completion).data.outcome, "failed");
  assert.equal(
    b.events.some((e) => e.type === "run.input_accepted"),
    false,
  );
});
test("owner quota, abortable admission, bounded wait queue, graceful drain", async (t) => {
  const { client, pool } = await fixture(t, { maxPerOwner: 1, maxPending: 1 });
  const a = await client("a");
  const ac = new AbortController();
  const denied = assert.rejects(
    client("second", "owner", "dsh", { runtimeSignal: ac.signal }),
    { code: "RUNTIME_CANCELLED" },
  );
  await until(() => pool.stats().pending === 1);
  await assert.rejects(client("third"), { code: "RUNTIME_BUSY", reason: "overflow", waitMs: 0 });
  assert.deepEqual(pool.stats().queue, {
    waited: 0, totalWaitMs: 0, maxWaitMs: 0, timeouts: 0, overflows: 1,
  });
  const other = await client("b", "other");
  ac.abort();
  await denied;
  await other.close();
  const waiting = assert.rejects(client("waiting"), { code: "RUNTIME_CLOSED" });
  await until(() => pool.stats().pending === 1);
  const closing = pool.close();
  await waiting;
  await assert.rejects(client("last"), { code: "RUNTIME_CLOSED" });
  await a.run("ok");
  assert.equal((await a.completion).data.outcome, "succeeded");
  await a.close();
  await closing;
  assert.equal(pool.stats().active, 0);
  const { queue } = pool.stats();
  assert.equal(queue.waited, 2);
  assert.equal(queue.timeouts, 0);
  assert.equal(queue.overflows, 1);
  assert.ok(queue.totalWaitMs >= queue.maxWaitMs && queue.maxWaitMs > 0);
});
test("ephemeral, session, idle eviction, rotation and admission deadline", async (t) => {
  const { client, pool } = await fixture(t, {
    maxActive: 2,
    maxWorkers: 2,
    maxUses: 2,
    waitMs: 120,
    idleMs: 110,
    modes: { dsh: "ephemeral" },
  });
  const a = await client("one"),
    b = await client("two");
  assert.notEqual(a.pid, b.pid);
  await assert.rejects(client("three"), (e) => {
    assert.equal(e.code, "RUNTIME_BUSY");
    assert.equal(e.reason, "timeout");
    assert.ok(e.waitMs >= 120);
    assert.deepEqual(pool.stats().queue, {
      waited: 1, totalWaitMs: e.waitMs, maxWaitMs: e.waitMs, timeouts: 1, overflows: 0,
    });
    return true;
  });
  await a.run("hello");
  assert.equal((await a.completion).data.outcome, "succeeded");
  await Promise.all([a.close(), b.close()]);
  const x = await client("x", "owner", "claude");
  await x.close();
  const y = await client("x", "owner", "claude");
  assert.equal(y.pid, x.pid);
  await y.close();
  const z = await client("x", "owner", "claude");
  assert.notEqual(z.pid, x.pid);
  await z.close();
  await until(() => pool.stats().workers === 0);
});
test("crash retires the broken engine without replaying the request", async (t) => {
  const { client, pool } = await fixture(t);
  const a = await client("x");
  await a.run("exit");
  assert.ok(
    ["interrupted", "failed"].includes((await a.completion).data.outcome),
  );
  await a.close();
  await until(() => pool.stats().workers === 0);
  const b = await client("x");
  assert.notEqual(b.pid, a.pid);
  await b.run("fresh");
  assert.equal((await b.completion).data.outcome, "succeeded");
  assert.equal(pool.stats().launched, 2);
});

test("overflowing route switches never evict healthy shared workers", async (t) => {
  const { client, pool } = await fixture(t, {
    maxWorkers: 1, maxActive: 3, maxPerRuntime: 3, maxPending: 0,
  });
  const first = await client("a"), sibling = await client("b");
  await first.close();
  await assert.rejects(client("a", "owner", "dsh", { runtimeRevision: "new" }),
    { code: "RUNTIME_BUSY", reason: "overflow", waitMs: 0 });
  assert.equal(pool.stats().retiring, 0);
  assert.equal((await client("c")).pid, sibling.pid);
  assert.equal(pool.stats().launched, 1);
});

test("idle cap retires only LRU workers and keeps the remaining lane reusable", async (t) => {
  const { client, pool } = await fixture(t, { maxWorkers: 2, maxIdleWorkers: 1 });
  const a = await client("a", "one"), b = await client("b", "two");
  await a.close();
  await b.close();
  await until(() => pool.stats().workers === 1);
  assert.equal(pool.stats().idle, 1);
  const c = await client("c", "two");
  assert.equal(c.pid, b.pid);
  const draining = pool.close();
  assert.equal(pool.stats().draining, true);
  assert.equal(pool.stats().retiring, 1);
  await c.close();
  await draining;
  assert.equal(pool.stats().retiring, 0);
});

test("continuation preflight uses the target kernel and preserves the old lease on failure", async (t) => {
  const { pool, config } = await fixture(t, { maxWorkers: 1 });
  const binary = process.env.KERNEL_BIN ?? resolve("target/release/agent-kernel");
  const manager = createRuntimeManager({ binary, config, env: {}, runtimePool: pool });
  // Fixture owns the shared pool, so it must never have a live lease on teardown.
  try {
    const profile = (backend, policyRef = "p") => createRuntimeProfile({
      sessionId: "conversation", ownerId: "test", backend, policyRef, workspaceRef: "w",
    });
    const events = [];
    const old = await manager.open({ profile: profile("dsh"), commitEvent: e => events.push(e) });
    const start = { executionId: randomUUID(), epoch: "2", runId: randomUUID(), input: "next" };
    const plan = { profile: profile("claude"), history: [{ role: "user", content: "previous" }], start };
    const before = pool.stats();
    for (const route of [{ config: config + ".missing" }, { binary: binary + ".missing" }]) {
      await assert.rejects(manager.continue(old, { ...plan, route }));
    }
    await assert.rejects(manager.continue(old, { ...plan, profile: profile("claude", "denied") }),
      { code: "RUNTIME_PREVIEW_REJECTED" });
    assert.equal(manager.stats().sessions, 1);
    assert.deepEqual(pool.stats(), before);
    assert.deepEqual(events, []);
    assert.equal((await old.client.preview({ ...start, ...profile("dsh").runtimeSpec })).valid, true);
    const next = await manager.continue(old, plan);
    assert.equal((await next.completion).data.outcome, "succeeded");
    assert.equal(events.filter(e => e.type === "run.closed").length, 1);
  } finally {
    await manager.close();
  }
});

test("continuation checks capacity without releasing a zero-backlog lease", async (t) => {
  const { pool, config } = await fixture(t, { maxWorkers: 1, maxPending: 0 });
  const binary = process.env.KERNEL_BIN ?? resolve("target/release/agent-kernel");
  const manager = createRuntimeManager({ binary, config, env: {}, runtimePool: pool });
  try {
    const profile = revision => createRuntimeProfile({
      sessionId: "lane", ownerId: "test", backend: "dsh", policyRef: "p", workspaceRef: "w", revision,
    });
    const first = await manager.open({ profile: profile("v1"), commitEvent() {} });
    const plan = {
      start: { executionId: randomUUID(), epoch: "2", runId: randomUUID(), input: "next" },
      history: [],
    };
    const before = pool.stats();
    await assert.rejects(manager.continue(first, { ...plan, profile: profile("v2") }),
      { code: "RUNTIME_BUSY", reason: "overflow", waitMs: 0 });
    assert.equal(manager.stats().sessions, 1);
    assert.deepEqual(pool.stats(), before);
    const second = await manager.continue(first, { ...plan, profile: profile("v1") });
    assert.equal((await second.completion).data.outcome, "succeeded");
    assert.equal(first.client.pid, second.client.pid);
  } finally {
    await manager.close();
  }
});

test("a failed abort listener handoff withdraws just its own Rust reservation", async (t) => {
  const { client, pool } = await fixture(t, { maxWorkers: 1, maxActive: 1, maxPending: 1 });
  const first = await client("resident");
  const before = pool.stats();
  const { signal } = new AbortController();
  const registrationError = Error("host failed to register cancellation");
  t.mock.method(signal, "addEventListener", () => { throw registrationError; });
  await assert.rejects(
    client("next", "owner", "dsh", { runtimeSignal: signal }),
    error => error === registrationError,
  );
  assert.deepEqual(pool.stats(), before);

  const next = client("next");
  await until(() => pool.stats().pending === 1);
  await first.close();
  const replacement = await next;
  assert.equal(replacement.pid, first.pid);
  await replacement.run("handoff");
  assert.equal((await replacement.completion).data.outcome, "succeeded");
  await replacement.close();
  const stats = pool.stats();
  assert.equal(stats.active, 0);
  assert.equal(stats.pending, 0);
  assert.equal(stats.launched, 1);
  assert.equal(stats.reused, 1);
  assert.equal(stats.queue.waited, 1);
  assert.equal(stats.queue.overflows, 0);
});
