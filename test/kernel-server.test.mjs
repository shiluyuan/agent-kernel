import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import {
  createCanonicalEventLog,
  createKernelClient,
  createKernelServer,
  createRuntimePool,
} from "../bindings/node/index.mjs";
import {
  executionTimeoutSeconds,
  serverChannelReserve,
  serverLimits,
} from "../bindings/node/protocol.generated.mjs";

import { createMultiplexWorker } from "../bindings/node/runtime-pool.mjs";
import { connect } from "../bindings/node/runtime-connection.mjs";

const binary = resolve(process.env.KERNEL_BIN ?? "target/release/agent-kernel");
const peer = resolve(import.meta.dirname, "fixtures/pool-peer.mjs");
async function until(fn) {
  for (let i = 0; i < 400; i++) {
    if (fn()) return;
    await wait(10);
  }
  assert.fail("Runtime did not reach expected state");
}
function gone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return e.code === "ESRCH";
  }
}

async function setup(t, options = {}, dynamic = false) {
  const dir = await mkdtemp(join(tmpdir(), "kernel-server-test-"));
  const config = join(dir, "config.json");
  const program = {
    command: process.execPath,
    args: [peer],
    env: dynamic ? { AGENT_KERNEL_DSH_STEER_PORT: "1" } : {},
  };
  const backends = { dsh: program, claude: program };
  const policy = {
    workspaces: ["w"],
    backends: Object.keys(backends),
    capabilities: ["stream", "native-resume"],
  };
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { w: dir },
      backends,
      policies: { main: policy, other: policy },
      timeoutSeconds: 15,
    }),
  );
  const service = createKernelServer({ binary, config, ...options });
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((c) => c.close()));
    try {
      await service.close();
      for (const c of clients) {
        assert.ok(gone(c.pid));
        if (c.engine()) assert.ok(gone(c.engine()));
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  async function start(sessionId, input = "ok", extra = {}) {
    const events = [];
    const c = await service.createClient({
      commitEvent: (e) => {
        assert.equal(e.sessionId, sessionId);
        events.push(e);
      },
    });
    clients.push(c);
    Object.assign(c, {
      events,
      engine: () =>
        events.find((e) => e.type === "runtime.process_bound")?.data.pid,
      accepted: () => events.some((e) => e.type === "run.input_accepted"),
      async finish(outcome = "succeeded") {
        const end = await c.completion;
        assert.equal(end.data.outcome, outcome, JSON.stringify(end.data));
        assert.equal(events.filter((e) => e.type === "run.closed").length, 1);
        assert.equal(end.data.cleanup, "confirmed");
        await c.close();
        return end.data;
      },
    });
    await c.start({
      executionId: randomUUID(),
      epoch: "1",
      sessionId,
      runId: randomUUID(),
      backend: "dsh",
      workspaceRef: "w",
      policyRef: "main",
      input,
      requiredCapabilities: ["stream"],
      ...extra,
    });
    return c;
  }
  return { service, start, config };
}

test("server validates options and refuses route overrides", async (t) => {
  const { service, config } = await setup(t);
  for (const invalid of [
    { maxWorkers: 0 },
    { maxIdleWorkers: -1 },
    { maxIdleWorkers: 9 },
    { maxWorkers: 2, maxIdleWorkers: 3 },
    { maxPending: -1 },
    { maxUses: 4097 },
    { maxPerRuntime: 33 },
    { idleRssMiB: -1 },
    { sessionOnly: 1 },
    { mode: "shared" },
  ])
    assert.throws(() => createKernelServer({ binary, config, ...invalid }));
  assert.throws(() =>
    execFileSync(
      binary,
      ["server", "--stdio", "--config", config, "--capacity", "0"],
      { stdio: "ignore" },
    ),
  );
  assert.throws(() =>
    execFileSync(
      binary,
      [
        "server",
        "--stdio",
        "--config",
        config,
        "--max-idle-workers",
        "3",
        "--max-workers",
        "2",
      ],
      { stdio: "ignore" },
    ),
  );
  await assert.rejects(
    service.createClient({ config, commitEvent() {} }),
    /override/,
  );
  await service.close();
  await assert.rejects(service.createClient({ commitEvent() {} }), {
    code: "RUNTIME_CLOSED",
  });
});

test("generated limits match CLI flags and validate synchronously in both APIs", async (t) => {
  const { config } = await setup(t);
  const help = execFileSync(binary, ["--help"], { encoding: "utf8" });
  const rules = Object.entries(serverLimits);
  assert.deepEqual(
    Object.fromEntries(rules.map(([name, rule]) => [name, rule.default])),
    {
      maxWorkers: 8,
      maxIdleWorkers: null,
      maxActive: 8,
      maxPending: 64,
      maxPerRuntime: 4,
      maxUses: 256,
      idleMs: 60000,
      waitMs: 15000,
      idleRssMiB: 0,
    },
  );
  assert.equal(serverChannelReserve, 8);
  for (const [name, rule] of rules) {
    assert.ok(help.includes("[" + rule.flag + " N]"), rule.flag);
    for (const value of [rule.min - 1, rule.max + 1, null, 1.5, "2"]) {
      const opts = { [name]: value };
      assert.throws(() => createKernelServer({ binary, config, ...opts }), RangeError);
      if (name !== "idleRssMiB")
        assert.throws(() => createRuntimePool(opts), RangeError);
    }
  }
  for (const edge of ["min", "max"]) {
    const opts = Object.fromEntries(rules.map(([name, rule]) => [name, rule[edge]]));
    await createKernelServer({ binary, config, ...opts }).close();
    execFileSync(
      binary,
      ["server", "--stdio", "--config", config,
        ...rules.flatMap(([, rule]) => [rule.flag, String(rule[edge])])],
      { input: "", timeout: 10000 },
    );
  }
  for (const timeoutSeconds of [executionTimeoutSeconds.min - 1, executionTimeoutSeconds.max + 1]) {
    await writeFile(config, JSON.stringify({ timeoutSeconds }));
    assert.throws(() => createKernelServer({ binary, config }), /Invalid timeoutSeconds/);
  }
});

test("shared siblings, independent cancel, ordered replay and immutable startup config", async (t) => {
  const { start, config } = await setup(t);
  const a = await start("a", "hold");
  await until(a.accepted);
  await writeFile(config, "{}");
  const b = await start("b", "burst");
  await b.finish();
  assert.equal(a.pid, b.pid);
  assert.equal(a.engine(), b.engine());
  assert.deepEqual(
    b.events.filter((e) => e.type === "message.delta").map((e) => e.data.text),
    Array.from({ length: 512 }, (_, i) => String(i)),
  );
  await a.replay("0");
  await a.cancel();
  await a.finish("cancelled");
  const c = await start("c");
  await c.finish();
  assert.equal(c.engine(), b.engine());
});

test("queue admits the next eligible session, supports cancellation and fails closed at capacity", async (t) => {
  const { service, start } = await setup(t, { maxActive: 1, maxPending: 1 });
  assert.equal((await service.stats()).workers, 0);
  const first = await start("first", "hold");
  await until(first.accepted);
  const queued = await start("waiting");
  const denied = await start("refused");
  const rejection = await denied.finish("failed");
  assert.equal(rejection.reason, "backpressure");
  assert.deepEqual(rejection.admission, { reason: "overflow", waitMs: 0 });
  const [snapshot, copy] = await Promise.all([service.stats(), service.stats()]);
  assert.equal(snapshot.active, 1);
  assert.equal(snapshot.pending, 1);
  assert.equal(snapshot.queue.overflows, 1);
  assert.equal(snapshot.queue.waited, 0);
  snapshot.queue.overflows = 99;
  assert.equal(copy.queue.overflows, 1);
  assert.equal(denied.engine(), undefined);
  await queued.cancel();
  await queued.finish("cancelled");
  assert.equal(queued.engine(), undefined);
  const after = await service.stats();
  assert.equal(after.pending, 0);
  assert.equal(after.queue.waited, 1);
  for (const { events } of [denied, queued]) {
    assert.deepEqual(events.map(e => e.type), ["run.closed"]);
    const log = createCanonicalEventLog(events[0]);
    assert.equal(log.record(events[0]).accepted, true);
    assert.equal(log.record(events[0]).duplicate, true);
    assert.equal(log.snapshot().state, "closed");
  }
  const second = await start("next");
  await first.cancel();
  await first.finish("cancelled");
  await second.finish();
  assert.equal(second.engine(), first.engine());
});

test("same-session timeout never starts a second writer", async (t) => {
  const { service, start } = await setup(t, { waitMs: 60 });
  const first = await start("s", "hold");
  await until(first.accepted);
  const second = await start("s");
  const denial = await second.finish("failed");
  assert.equal(denial.reason, "runtime admission timeout");
  assert.equal(denial.admission.reason, "timeout");
  assert.ok(denial.admission.waitMs >= 60);
  assert.deepEqual((await service.stats()).queue, {
    waited: 1, totalWaitMs: denial.admission.waitMs, maxWaitMs: denial.admission.waitMs,
    timeouts: 1, overflows: 0,
  });
  assert.equal(second.engine(), undefined);
  await first.cancel();
  await first.finish("cancelled");
});

test("route migration drains the previous writer and keeps siblings alive", async (t) => {
  const { start } = await setup(t, { maxWorkers: 2 });
  const a = await start("a", "first", { model: "alpha" });
  await a.finish();
  const b = await start("b", "hold", { model: "alpha" });
  await until(b.accepted);
  assert.equal(b.engine(), a.engine());
  const next = await start("a", "next", { model: "beta" });
  const other = await start("other", "else", { policyRef: "other" });
  await other.finish();
  assert.notEqual(other.engine(), a.engine());
  assert.equal(next.engine(), undefined);
  await b.cancel();
  await b.finish("cancelled");
  await next.finish();
  assert.notEqual(next.engine(), a.engine());
  assert.ok(gone(a.engine()));
});

test("only a matching session can reuse a Claude process", async (t) => {
  const { start } = await setup(t);
  const a = await start("a", "hello", { backend: "claude" });
  await a.finish();
  const b = await start("b", "hello", { backend: "claude" });
  await b.finish();
  const c = await start("a", "again", { backend: "claude" });
  await c.finish();
  assert.notEqual(a.engine(), b.engine());
  assert.equal(a.engine(), c.engine());
});

test("session-only, max uses and LRU all retire before replacement", async (t) => {
  const { start } = await setup(t, {
    sessionOnly: true,
    maxWorkers: 1,
    maxUses: 2,
  });
  let previous;
  for (const [id, reuse] of [
    ["a", false],
    ["b", false],
    ["b", true],
    ["b", false],
  ]) {
    const c = await start(id);
    await c.finish();
    assert.equal(c.engine() === previous, reuse);
    if (previous && !reuse) assert.ok(gone(previous));
    previous = c.engine();
  }
});

test("one-use DSH steering runs on independent processes", async (t) => {
  const { start } = await setup(t, {}, true);
  const a = await start("one");
  await a.finish();
  const b = await start("one");
  await b.finish();
  assert.notEqual(a.engine(), b.engine());
  assert.ok(gone(a.engine()) && gone(b.engine()));
});

test("idle worker cap evicts LRU without reducing burst capacity", async (t) => {
  const { start } = await setup(t, {
    maxWorkers: 4,
    maxIdleWorkers: 2,
    sessionOnly: true,
  });
  const active = await start("active", "hold");
  await until(active.accepted);
  const first = await start("first");
  await first.finish();
  const second = await start("second");
  await second.finish();
  // Touch the first engine again. The second is now least recently used.
  const touch = await start("first");
  await touch.finish();
  assert.equal(touch.engine(), first.engine());
  const burst = await start("burst", "hold");
  await until(burst.accepted);
  const pids = [first, second, active, burst].map((client) => client.engine());
  assert.equal(new Set(pids).size, 4);
  assert.ok(pids.every((pid) => !gone(pid)));
  await burst.cancel();
  await burst.finish("cancelled");
  await until(() => gone(second.engine()));
  for (const client of [first, active, burst]) assert.ok(!gone(client.engine()));
  await active.cancel();
  await active.finish("cancelled");
  await until(() => gone(first.engine()));
  assert.ok(!gone(active.engine()) && !gone(burst.engine()));
});

test("zero idle workers retire only after the last shared lane finishes", async (t) => {
  const { start } = await setup(t, { maxWorkers: 1, maxIdleWorkers: 0 });
  const a = await start("a", "hold");
  await until(a.accepted);
  const b = await start("b");
  await b.finish();
  assert.equal(a.engine(), b.engine());
  assert.ok(!gone(a.engine()));
  await a.cancel();
  await a.finish("cancelled");
  await until(() => gone(a.engine()));
  const c = await start("b");
  await c.finish();
  assert.notEqual(c.engine(), a.engine());
});

for (const limits of [{ idleMs: 75 }, { idleRssMiB: 1 }]) {
  test(
    "idle eviction never interrupts active engines " + JSON.stringify(limits),
    async (t) => {
      const { start } = await setup(t, limits);
      const active = await start("hot", "hold");
      await until(active.accepted);
      await wait(120);
      assert.ok(!gone(active.engine()));
      await active.cancel();
      await active.finish("cancelled");
      await until(() => gone(active.engine()));
    },
  );
}

test("a failed engine is retired and a new session can run", async (t) => {
  const { start } = await setup(t, { maxWorkers: 1 });
  const a = await start("a", "exit");
  await a.finish("failed");
  const b = await start("b");
  await b.finish();
  assert.notEqual(a.engine(), b.engine());
  assert.ok(gone(a.engine()));
});

test(
  "100 concurrent sessions reuse four bounded engine groups with no crossed receipts",
  { timeout: 45000 },
  async (t) => {
    const { start } = await setup(t, {
      maxWorkers: 4,
      maxActive: 100,
      maxPerRuntime: 25,
    });
    const sessions = Array.from({ length: 100 }, () => randomUUID());
    const first = await Promise.all(sessions.map((id) => start(id, "hold")));
    await until(() => first.every((c) => c.accepted()));
    assert.equal(new Set(first.map((c) => c.pid)).size, 1);
    const groups = Map.groupBy(first, (c) => c.engine());
    assert.equal(groups.size, 4);
    for (const group of groups.values()) assert.equal(group.length, 25);
    await Promise.all(
      first.map(async (c) => {
        await c.cancel();
        await c.finish("cancelled");
      }),
    );
    await Promise.all(
      sessions.map(async (id, index) => {
        const c = await start(id, id);
        await c.finish();
        assert.equal(c.engine(), first[index].engine());
        assert.deepEqual(
          c.events
            .filter((e) => e.type === "message.completed")
            .map((e) => e.data.text),
          [id],
        );
      }),
    );
  },
);

test("legacy unmarked server channels keep the original closed event shape", async (t) => {
  const { config } = await setup(t);
  const exited = Promise.withResolvers();
  const worker = createMultiplexWorker(
    { bin: binary, path: config, env: {}, executionMs: 15000 },
    () => {}, exited.resolve,
    ["server", "--stdio", "--config", config, "--max-active", "1", "--max-pending", "0"],
  );
  const clients = [];
  const runtimePool = { [connect]: () => worker.open({}) };
  const events = [];
  async function start(sessionId) {
    const client = await createKernelClient({
      config, binary, runtimePool, commitEvent: e => events.push(e),
    });
    clients.push(client);
    await client.start({ executionId: randomUUID(), epoch: "1", runId: randomUUID(),
      sessionId, input: "hold", policyRef: "main", workspaceRef: "w", backend: "dsh",
      requiredCapabilities: ["stream"] });
    return client;
  }
  try {
    await start("held");
    await until(() => events.some(e => e.type === "run.input_accepted"));
    const denied = await start("denied");
    assert.deepEqual((await denied.completion).data, {
      outcome: "failed", reason: "backpressure", cleanup: "confirmed",
    });
  } finally {
    worker.retire();
    await Promise.allSettled(clients.map(c => c.close()));
    assert.equal(await exited.promise, 0);
  }
});

test("zero-backlog native route switch leaves the resident shared engine intact", async (t) => {
  const { service, start } = await setup(t, {
    maxWorkers: 1, maxActive: 3, maxPerRuntime: 3, maxPending: 0,
  });
  const resident = await start("a");
  await resident.finish();
  const sibling = await start("b", "hold");
  await until(sibling.accepted);
  const rejected = await start("a", "new", { policyRef: "other" });
  assert.deepEqual((await rejected.finish("failed")).admission,
    { reason: "overflow", waitMs: 0 });
  assert.equal((await service.stats()).retiring, 0);
  const peer = await start("c");
  await peer.finish();
  assert.equal(peer.engine(), sibling.engine());
  await sibling.cancel();
  await sibling.finish("cancelled");
});

test("server close rejects waiting work, preserves active lanes and exposes draining stats", async (t) => {
  const { service, start } = await setup(t, { maxActive: 1 });
  const held = await start("held", "hold");
  await until(held.accepted);
  const queued = await start("queued");
  for (let tries = 0; (await service.stats()).pending !== 1; tries++) {
    assert.ok(tries < 100);
    await wait(10);
  }
  const closing = service.close();
  assert.equal(closing, service.close());
  const end = await queued.finish("failed");
  assert.equal(end.reason, "server draining");
  assert.equal(end.admission.reason, "draining");
  const stats = await service.stats();
  assert.equal(stats.draining, true);
  assert.equal(stats.active, 1);
  assert.equal(stats.pending, 0);
  assert.equal(stats.queue.waited, 1);
  assert.equal(stats.queue.totalWaitMs, end.admission.waitMs);
  assert.equal(stats.retiring, 1);
  assert.equal(queued.engine(), undefined);
  await held.cancel();
  await held.finish("cancelled");
  await closing;
  await assert.rejects(service.stats(), { code: "RUNTIME_CLOSED" });
});
