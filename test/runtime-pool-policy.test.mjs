// Black-box policy tests. The public client launches the actual Rust worker;
// only the downstream DSH peer is a deterministic local fixture.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import {
  createKernelClient,
  createRuntimePool,
} from "../bindings/node/index.mjs";

const binary = resolve(process.env.KERNEL_BIN ?? "target/release/agent-kernel");
const peer = resolve(import.meta.dirname, "fixtures/pool-peer.mjs");

async function until(check) {
  for (let i = 0; i < 800; i++) {
    if (check()) return;
    await wait(10);
  }
  assert.fail("pool did not reach the expected admission state");
}

function assertGone(pid) {
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

async function fixture(t, limits, routes = {}) {
  const dir = await mkdtemp(join(tmpdir(), "kernel-pool-policy-"));
  const config = join(dir, "config.json");
  const other = join(dir, "identical.json");
  const pool = createRuntimePool(limits);
  const clients = [];
  const attempts = [];
  const data = {
    workspaces: { w: dir },
    backends: { dsh: { command: process.execPath, args: [peer] } },
    policies: {
      p: { workspaces: ["w"], backends: ["dsh"], capabilities: ["stream"],
        credentials: Object.keys(routes.credentials ?? {}) },
    },
    timeoutSeconds: 30,
    ...routes,
  };
  t.after(async () => {
    try {
      const draining = pool.close();
      await Promise.allSettled(attempts);
      await Promise.allSettled(clients.map((client) => client.close()));
      await draining;
      const stats = pool.stats();
      assert.equal(stats.active, 0);
      assert.equal(stats.pending, 0);
      assert.equal(stats.workers, 0);
      assert.equal(stats.unconfirmedExits, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  await Promise.all(
    [config, other].map((path) => writeFile(path, JSON.stringify(data))),
  );

  async function launch(sessionId, options) {
    const spec = {
      sessionId,
      backend: "dsh",
      workspaceRef: "w",
      policyRef: "p",
      requiredCapabilities: ["stream"],
      ...options.route,
    };
    const events = [];
    const client = await createKernelClient({
      binary,
      config: options.config ?? config,
      runtimePool: pool,
      runtimeOwnerId: options.owner ?? "tenant",
      runtimeActorId: options.actor ?? "operator",
      runtimeRevision: options.revision ?? "r1",
      runtimeSignal: options.signal,
      runtimeSpec: spec,
      env: options.env ?? {},
      commitEvent(event) {
        events.push(event);
      },
    });
    clients.push(client);
    const executionId = randomUUID();
    const input = options.input ?? "hold";
    await client.start({
      ...spec,
      input,
      epoch: "1",
      executionId,
      runId: randomUUID(),
    });
    await until(() =>
      events.some(
        (e) => e.type === "run.input_accepted" || e.type === "run.closed",
      ),
    );
    assert.ok(events.some((e) => e.type === "run.input_accepted"));
    return {
      worker: client.pid,
      engine: events.find((e) => e.type === "runtime.process_bound").data.pid,
      async finish() {
        if (input === "hold") await client.cancel();
        const end = await client.completion;
        assert.equal(
          end.data.outcome,
          input === "hold" ? "cancelled" : "succeeded",
        );
        assert.equal(end.data.cleanup, "confirmed");
        assert.ok(
          events.every(
            (e) => e.sessionId === sessionId && e.executionId === executionId,
          ),
        );
        assert.equal(events.filter((e) => e.type === "run.closed").length, 1);
        if (input !== "hold")
          assert.deepEqual(
            events
              .filter((e) => e.type === "message.completed")
              .map((e) => e.data.text),
            [input],
          );
        await client.close();
      },
    };
  }
  return {
    pool,
    other,
    rotateConfig: () =>
      writeFile(config, JSON.stringify({ ...data, timeoutSeconds: 31 })),
    pending: (count) => until(() => pool.stats().pending === count),
    start(id, options = {}) {
      const attempt = launch(id, options);
      // A failed admission can settle while another owner is still running.
      attempt.catch(() => {});
      attempts.push(attempt);
      return attempt;
    },
  };
}

test("owners can run the same session concurrently and independently reclaim it", async (t) => {
  const { start, pool, pending } = await fixture(t, {
    maxWorkers: 2,
    maxActive: 2,
  });
  const [a, b] = await Promise.all([
    start("same", { owner: "a" }),
    start("same", { owner: "b" }),
  ]);
  assert.notEqual(a.worker, b.worker);
  assert.notEqual(a.engine, b.engine);
  const aNext = start("same", { owner: "a", input: "a next" });
  await pending(1);
  await b.finish();
  const bNext = await start("same", { owner: "b", input: "b next" });
  assert.equal(bNext.engine, b.engine);
  assert.equal(pool.stats().pending, 1);
  await bNext.finish();
  await a.finish();
  const continued = await aNext;
  assert.equal(continued.engine, a.engine);
  await continued.finish();
  assert.equal(pool.stats().launched, 2);
  assert.equal(pool.stats().reused, 2);
});

test("FIFO among eligible owners skips a quota-blocked queue head", async (t) => {
  const { start, pending, pool } = await fixture(t, {
    maxWorkers: 2,
    maxActive: 2,
    maxPerOwner: 1,
    maxPending: 4,
  });
  const a = await start("a", { owner: "A" });
  const b = await start("b", { owner: "B" });
  const order = [];
  const queued = [];
  for (const id of ["A1", "A2", "B1", "B2"]) {
    const next = start(id, { owner: id[0], input: id });
    next.then(
      () => order.push(id),
      () => {},
    );
    queued.push(next);
    await pending(queued.length);
  }
  await b.finish();
  for (const i of [2, 3]) {
    const turn = await queued[i];
    assert.equal(turn.worker, b.worker);
    await turn.finish();
  }
  assert.deepEqual(order, ["B1", "B2"]);
  assert.equal(pool.stats().pending, 2);
  await a.finish();
  for (const i of [0, 1]) {
    const turn = await queued[i];
    assert.equal(turn.worker, a.worker);
    await turn.finish();
  }
  assert.deepEqual(order, ["B1", "B2", "A1", "A2"]);
});

test("cancelled revision cannot migrate a writer before the last sibling drains", async (t) => {
  const { start, pool, pending } = await fixture(t, {
    maxWorkers: 2,
    maxPerRuntime: 2,
  });
  const old = await start("writer");
  const sibling = await start("sibling");
  assert.equal(old.engine, sibling.engine);
  const controller = new AbortController();
  const abandoned = assert.rejects(
    start("writer", { revision: "r2", signal: controller.signal }),
    { code: "RUNTIME_CANCELLED" },
  );
  await pending(1);
  const switched = start("writer", { revision: "r3", input: "changed" });
  await pending(2);
  controller.abort();
  await abandoned;
  await old.finish();
  await until(() =>
    pool.stats().runtimes.some((r) => r.retiring && r.active === 1),
  );
  const warm = await start("warm", { revision: "r3" });
  assert.equal(pool.stats().pending, 1);
  assert.notEqual(warm.worker, old.worker);
  await sibling.finish();
  const current = await switched;
  assertGone(old.worker);
  assertGone(old.engine);
  assert.equal(current.worker, warm.worker);
  assert.equal(current.engine, warm.engine);
  await Promise.all([current.finish(), warm.finish()]);
  assert.equal(pool.stats().launched, 2);
});

test("partition identity includes actor, config path, contents and unordered environment", async (t) => {
  const { start, other, rotateConfig, pool } = await fixture(t, {
    maxWorkers: 6,
  });
  const env = { FIRST: "stable", SECOND: "v1" };
  const base = await start("base", { env });
  const reordered = await start("reordered", {
    env: { SECOND: "v1", FIRST: "stable" },
  });
  assert.equal(base.engine, reordered.engine);
  const others = [
    await start("actor", { env, actor: "different" }),
    await start("path", { env, config: other }),
    await start("environment", { env: { ...env, SECOND: "v2" } }),
  ];
  await Promise.all([base, reordered, ...others].map((turn) => turn.finish()));
  await rotateConfig();
  const changed = await start("contents", { env, input: "new configuration" });
  await changed.finish();
  const distinct = [base, ...others, changed];
  assert.equal(
    new Set(distinct.map((turn) => turn.worker)).size,
    distinct.length,
  );
  assert.equal(
    new Set(distinct.map((turn) => turn.engine)).size,
    distinct.length,
  );
  assert.equal(pool.stats().launched, distinct.length);
});

test("DSH uses only the selected gateway's steering inputs to force a one-use worker", async (t) => {
  const baseUrl = "https://fixture.invalid";
  const { start, pool } = await fixture(t, { maxWorkers: 2 }, {
    credentials: { grant: ["AGENT_KERNEL_DSH_STEER_TOKEN"] },
    modelProfiles: { alias: { model: "wire", gateway: "direct" } },
    modelGateways: {
      direct: { baseUrl, env: { AGENT_KERNEL_DSH_STEER_PORT: "7001" } },
      inherited: { baseUrl, inheritEnv: ["AGENT_KERNEL_DSH_STEER_TOKEN"] },
      credential: { baseUrl, credentialRef: "grant" },
      stable: { baseUrl, apiKeyEnv: "AGENT_KERNEL_DSH_STEER_TOKEN" },
    },
  });
  let id = 0;
  const run = (route) => start("route-" + ++id, {
    input: "local", route, env: { AGENT_KERNEL_DSH_STEER_TOKEN: "test-only" },
  });
  for (const route of [
    { model: "alias" },
    { modelRef: "alias" },
    { model: "wire", providerRef: "inherited" },
    { modelRef: "alias", providerRef: "credential" },
    { credentialRef: "grant" },
  ]) {
    const turn = await run(route);
    assert.deepEqual(pool.stats().runtimes.map((r) => r.mode), ["ephemeral"]);
    await turn.finish();
    await until(() => pool.stats().workers === 0);
  }
  // A provider override replaces the profile gateway. An API key source is
  // copied to a backend-specific key and does not itself enable steering.
  const route = { modelRef: "alias", providerRef: "stable" };
  const a = await run(route);
  await a.finish();
  const b = await run(route);
  assert.equal(pool.stats().runtimes[0].mode, "shared");
  assert.equal(a.worker, b.worker);
  assert.equal(a.engine, b.engine);
  assert.equal(pool.stats().launched, 6);
  assert.equal(pool.stats().reused, 1);
  assert.ok(!JSON.stringify(pool.stats()).includes("test-only"));
  await b.finish();
});

test("a synchronous spawn failure frees the slot and queued session exactly once", async (t) => {
  const { start, pending, pool } = await fixture(t, {
    maxWorkers: 1,
    maxActive: 1,
    maxUses: 1,
  });
  const first = await start("first");
  // Node rejects a NUL before creating an OS process.
  const bad = assert.rejects(
    start("next", { env: { INVALID: "bad\0value" } }),
    { code: "ERR_INVALID_ARG_VALUE" },
  );
  await pending(1);
  const next = start("next", { input: "recovered" });
  await pending(2);
  await first.finish();
  await bad;
  const recovered = await next;
  assertGone(first.worker);
  await recovered.finish();
  await Promise.all([pool.close(), pool.close()]);
  assert.equal(pool.stats().launched, 2);
  assertGone(recovered.worker);
});

test("changed config at queued launch rejects the stale admission before spawning", async (t) => {
  const { start, other, pending, rotateConfig, pool } = await fixture(t, {
    maxWorkers: 1,
    maxActive: 1,
    maxUses: 1,
  });
  // Hold the only permit on a separate immutable file. The waiting job has
  // already read its own file, but no process has been launched for that job.
  const gate = await start("gate", { config: other });
  const stale = start("waiting", { input: "must not be dispatched" });
  await pending(1);
  await rotateConfig();
  await gate.finish();
  await assert.rejects(stale, { code: "RUNTIME_CONFIG_CHANGED" });
  assert.equal(pool.stats().launched, 1);
  assert.equal(pool.stats().pending, 0);
  assert.equal(pool.stats().active, 0);
  const fresh = await start("waiting", { revision: "r2", input: "authorized" });
  await fresh.finish();
  assert.equal(pool.stats().launched, 2);
});

test("idle LRU follows last use, preserving an older busy worker and a recently reused one", async (t) => {
  const { start, pool } = await fixture(t, {
    maxWorkers: 3,
    modes: { dsh: "session" },
  });
  const busy = await start("busy");
  const a = await start("a", { input: "a" });
  await a.finish();
  const b = await start("b", { input: "b" });
  await b.finish();
  const touched = await start("a", { input: "touch" });
  assert.equal(touched.worker, a.worker);
  await touched.finish();

  const cold = await start("cold");
  assertGone(b.worker);
  assertGone(b.engine);
  const retained = await start("a", { input: "retained" });
  assert.equal(retained.engine, a.engine);
  assert.equal(pool.stats().launched, 4);
  await Promise.all([retained.finish(), cold.finish(), busy.finish()]);
});
