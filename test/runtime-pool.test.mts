import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { createKernelClient, createRuntimePool } from "../bindings/node/dist/index.mjs";

async function until(check, message = "pool did not settle") {
  for (let i = 0; i < 600; i++) {
    if (check()) return;
    await wait(10);
  }
  assert.fail(message);
}

async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "kernel-rust-pool-"));
  const config = join(dir, "pool.json");
  const pool = createRuntimePool(options);
  const clients = [];
  const program = {
    command: process.execPath,
    args: [resolve(import.meta.dirname, "fixtures/pool-peer.mjs")],
  };
  await writeFile(config, JSON.stringify({
    workspaces: { w: dir },
    backends: { dsh: program, claude: program },
    policies: {
      p: { workspaces: ["w"], backends: ["dsh", "claude"], capabilities: ["stream", "native-resume"] },
    },
    timeoutSeconds: 15,
  }));
  t.after(async () => {
    await Promise.allSettled(clients.map(client => client.close()));
    await pool.close();
    assert.equal(pool.stats().workers, 0);
    await rm(dir, { recursive: true, force: true });
  });
  async function client(sessionId, owner = "owner", backend = "dsh", overrides = {}) {
    const spec = { backend, sessionId, policyRef: "p", workspaceRef: "w", requiredCapabilities: ["stream"] };
    const events = [];
    const client = await createKernelClient({
      binary: process.env.KERNEL_BIN ?? resolve(import.meta.dirname, "../target/release/agent-kernel"),
      config,
      runtimePool: pool,
      runtimeSpec: spec,
      runtimeOwnerId: owner,
      env: {},
      commitEvent: event => events.push(event),
      ...overrides,
    });
    clients.push(client);
    const run = (input, extra = {}) => client.start({
      ...spec,
      epoch: "1",
      runId: randomUUID(),
      executionId: randomUUID(),
      input,
      ...extra,
    });
    return Object.assign(client, { run, events, spec });
  }
  return { client, pool };
}

test("Rust facade validates numeric limits and mode narrowing before spawn", () => {
  for (const options of [
    { maxWorkers: 0 },
    { maxWorkers: 1, maxIdleWorkers: 2 },
    { maxIdleWorkers: -1 },
    { maxActive: 1, maxPerOwner: 2 },
    { maxPending: -1 },
    { maxPerRuntime: 33 },
    { modes: { claude: "shared" } },
    { modes: { bad: "session" } },
  ]) assert.throws(() => createRuntimePool(options));
});

test("Rust facade shares a DSH engine and keeps event ownership isolated", async t => {
  const { client, pool } = await fixture(t);
  const [a, b] = await Promise.all([client("a"), client("b")]);
  await Promise.all([a.run("burst"), b.run("burst")]);
  assert.equal((await a.completion).data.outcome, "succeeded");
  assert.equal((await b.completion).data.outcome, "succeeded");
  assert.ok(a.events.every(event => event.sessionId === "a"));
  assert.ok(b.events.every(event => event.sessionId === "b"));
  assert.equal(pool.stats().backend, "rust-supervisor");
  assert.ok(pool.stats().workers >= 1);
  assert.equal(new Set(a.events.filter(event => event.type === "runtime.process_bound").map(event => event.data.pid)).size, 1);
});

test("Rust mode override makes DSH ephemeral without a JS scheduler", async t => {
  const { client, pool } = await fixture(t, { modes: { dsh: "ephemeral" }, maxWorkers: 2 });
  const [a, b] = await Promise.all([client("a"), client("b")]);
  await Promise.all([a.run("a"), b.run("b")]);
  await Promise.all([a.completion, b.completion]);
  const pids = [a, b].map(client => client.events.find(event => event.type === "runtime.process_bound")?.data.pid);
  assert.equal(new Set(pids).size, 2);
  assert.equal(pool.stats().backend, "rust-supervisor");
});

test("Rust owner quota queues and cancels without leaking an admission slot", async t => {
  const { client, pool } = await fixture(t, { maxActive: 1, maxPerOwner: 1 });
  const first = await client("first");
  const controller = new AbortController();
  const waiting = client("second", "owner", "dsh", { runtimeSignal: controller.signal });
  await until(() => pool.stats().pending >= 1, "owner admission did not queue");
  controller.abort();
  await assert.rejects(waiting, { code: "RUNTIME_CANCELLED" });
  await until(() => pool.stats().pending === 0, "cancelled owner admission did not drain");
  await first.close();
});

test("Rust admission fences a changed route at the worker boundary", async t => {
  const { client } = await fixture(t);
  const session = await client("route");
  await assert.rejects(session.run("bad", { workspaceRef: "missing" }), error => {
    assert.equal(error.code, "RUNTIME_SCOPE_MISMATCH");
    return true;
  });
  await session.close();
});

test("Rust drain closes the supervisor without retaining workers", async t => {
  const { client, pool } = await fixture(t, { maxWorkers: 2, maxPending: 1 });
  const session = await client("drain");
  await session.run("done");
  await session.completion;
  await session.close();
  await pool.close();
  const stats = pool.stats();
  assert.equal(stats.closed, true);
  assert.equal(stats.workers, 0);
  assert.equal(stats.active, 0);
});
