// KERNEL_BIN=... node test/runtime-pool-load.mjs (Linux, no model or SDK install).
// Run the real Node + Rust pool. Only the DSH protocol peer is synthetic.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import {
  createKernelClient,
  createRuntimePool,
} from "../bindings/node/index.mjs";

// Hold every stream after its own first token. Gates let the test establish
// overlap without relying on scheduler timing or long artificial sleeps.
async function peer() {
  const held = new Map();
  const send = (channel, frame) =>
    console.log(JSON.stringify({ channel, frame }));
  const message = (channel, type, text) =>
    send(channel, {
      op: "event",
      type,
      data: { role: "assistant", messageId: "same-id", text },
    });
  setInterval(() => {
    if (existsSync("crash-" + process.pid)) process.exit(31);
    for (const [channel, input] of held) {
      if (!existsSync("finish-" + input.split("/")[0])) continue;
      held.delete(channel);
      message(channel, "message.completed", input);
      send(channel, { op: "end", outcome: "succeeded" });
    }
  }, 10).unref();
  for await (const line of createInterface({ input: process.stdin })) {
    const { channel, frame } = JSON.parse(line);
    if (frame.op === "prepare")
      send(channel, { op: "ready", version: 1, sessionId: randomUUID() });
    if (frame.op === "run") {
      held.set(channel, frame.input);
      send(channel, { op: "accepted" });
      message(channel, "message.delta", frame.input);
    }
    if (frame.op === "release") {
      const cancelled = held.delete(channel);
      send(channel, { op: "released", clean: cancelled === frame.cancel });
    }
  }
}

async function until(predicate, label) {
  const deadline = performance.now() + 15000;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, "Timeout waiting for " + label);
    await wait(5);
  }
}

function gone(pid) {
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

const width = 25,
  workers = 4,
  capacity = width * workers;
const cancelPerWorker = 5,
  replacing = workers * cancelPerWorker;
const queuedCancelled = 4,
  maxPending = replacing + queuedCancelled;
const overflowRejected = 8;
const batch = (length, make) => Array.from({ length }, (_, i) => make(i));
const eventsOf = (run, type) => run.events.filter((e) => e.type === type);
const peerPid = (run) => eventsOf(run, "runtime.process_bound")[0].data.pid;

async function load() {
  const root = await mkdtemp(join(tmpdir(), "kernel-load-"));
  const config = join(root, "config.json");
  const signal = (name) => writeFile(join(root, name), "");
  const pool = createRuntimePool({
    maxWorkers: workers,
    maxActive: capacity,
    maxPerOwner: capacity,
    maxPerRuntime: width,
    maxPending,
    waitMs: 30000,
  });
  const clients = [],
    attempts = [];
  const pids = new Set(),
    sessions = new Set();
  const outcomes = {};
  let unconfirmed = 0;

  async function start(sessionId, wave, runtimeSignal) {
    const spec = {
      backend: "dsh",
      workspaceRef: "w",
      policyRef: "p",
      requiredCapabilities: ["stream"],
      sessionId,
      runId: randomUUID(),
      executionId: randomUUID(),
      epoch: "1",
      input: wave + "/" + sessionId + "/" + randomUUID(),
    };
    const events = [];
    const client = await createKernelClient({
      binary:
        process.env.KERNEL_BIN ??
        resolve(import.meta.dirname, "../target/release/agent-kernel"),
      config,
      runtimePool: pool,
      runtimeOwnerId: "load",
      runtimeSpec: spec,
      runtimeSignal,
      env: {},
      commitEvent: (e) => events.push(e),
    });
    clients.push(client);
    sessions.add(sessionId);
    await client.start(spec);
    return { client, events, spec };
  }
  function submit(...args) {
    const attempt = start(...args);
    attempts.push(attempt);
    return attempt;
  }
  function checkSlots(active, pending, count = workers) {
    const stats = pool.stats();
    assert.equal(stats.active, active);
    assert.equal(stats.pending, pending);
    assert.equal(stats.workers, count);
    assert.equal(
      stats.runtimes.reduce((n, r) => n + r.active, 0),
      active,
    );
    for (const r of stats.runtimes) {
      assert.equal(r.mode, "shared");
      assert.ok(r.active <= width && !r.retiring);
    }
  }
  async function saturated(runs) {
    await until(
      () => runs.every((r) => eventsOf(r, "message.delta").length),
      "first token on all channels",
    );
    checkSlots(capacity, 0);
    assert.equal(new Set(runs.map((r) => r.spec.sessionId)).size, capacity);
    const groups = Object.values(Object.groupBy(runs, (r) => r.client.pid));
    assert.equal(groups.length, workers);
    assert.equal(new Set(runs.map(peerPid)).size, workers);
    for (const group of groups) {
      assert.equal(group.length, width);
      assert.equal(new Set(group.map(peerPid)).size, 1);
      for (const pid of [group[0].client.pid, peerPid(group[0])]) {
        assert.ok(Number.isSafeInteger(pid) && pid > 0);
        process.kill(pid, 0);
        pids.add(pid);
      }
    }
    for (const run of runs) assert.equal(eventsOf(run, "run.closed").length, 0);
    return groups;
  }
  async function finish(run, expected) {
    const { client, events, spec } = run;
    const { data } = await client.completion;
    await client.close();
    for (const [i, event] of events.entries()) {
      assert.equal(event.sessionId, spec.sessionId);
      assert.equal(event.executionId, spec.executionId);
      assert.equal(event.runId, spec.runId);
      assert.equal(event.runtimeSequence, String(i + 1));
    }
    assert.equal(eventsOf(run, "run.input_accepted").length, 1);
    assert.equal(eventsOf(run, "run.closed").length, 1);
    assert.equal(events.at(-1).type, "run.closed");
    const texts = (type) => eventsOf(run, type).map((e) => e.data.text);
    assert.deepEqual(texts("message.delta"), [spec.input]);
    assert.deepEqual(
      texts("message.completed"),
      expected === "succeeded" ? [spec.input] : [],
    );
    if (expected === "crash") {
      assert.equal(data.reason, "engine closed its stream");
      // Only the last lease can confirm process cleanup after losing the peer.
      assert.equal(
        data.outcome,
        data.cleanup === "confirmed" ? "failed" : "interrupted",
      );
      if (data.cleanup === "unconfirmed") unconfirmed++;
    } else {
      assert.equal(data.outcome, expected);
      assert.equal(data.cleanup, "confirmed");
    }
    outcomes[data.outcome] = (outcomes[data.outcome] ?? 0) + 1;
  }
  async function complete(wave, runs) {
    await signal("finish-" + wave);
    await Promise.all(runs.map((run) => finish(run, "succeeded")));
    checkSlots(0, 0);
  }
  const burst = (wave) =>
    Promise.all(batch(capacity, (i) => submit("s" + i, wave)));
  try {
    const command = {
      command: process.execPath,
      args: [import.meta.filename, "--peer"],
    };
    const policy = {
      workspaces: ["w"],
      backends: ["dsh"],
      capabilities: ["stream"],
    };
    await writeFile(
      config,
      JSON.stringify({
        workspaces: { w: root },
        backends: { dsh: command },
        policies: { p: policy },
        timeoutSeconds: 60,
      }),
    );

    // Fill all 100 lanes before testing queued admission or cancellation.
    const started = performance.now();
    const groups = await saturated(await burst("cold"));
    const coldMs = Math.round(performance.now() - started);
    const abort = new AbortController();
    const denied = Promise.allSettled(
      batch(queuedCancelled, (i) => submit("abort" + i, "cold", abort.signal)),
    );
    const queued = Promise.allSettled(
      batch(replacing, (i) => submit("q" + i, "cold")),
    );
    await until(() => pool.stats().pending === maxPending, "full wait queue");
    await Promise.all(
      batch(overflowRejected, (i) =>
        assert.rejects(submit("overflow" + i, "cold"), {
          code: "RUNTIME_BUSY",
          reason: "overflow", waitMs: 0,
        }),
      ),
    );
    checkSlots(capacity, maxPending);
    abort.abort();
    for (const result of await denied)
      assert.equal(result.reason?.code, "RUNTIME_CANCELLED");
    checkSlots(capacity, replacing);
    const cancelled = groups.flatMap((g) => g.slice(0, cancelPerWorker));
    await Promise.all(cancelled.map((r) => r.client.cancel()));
    await Promise.all(cancelled.map((r) => finish(r, "cancelled")));
    const admitted = (await queued).map((r) => {
      if (r.status === "rejected") throw r.reason;
      return r.value;
    });
    const refilled = groups
      .flatMap((g) => g.slice(cancelPerWorker))
      .concat(admitted);
    await saturated(refilled);
    const { queue } = pool.stats();
    assert.equal(queue.waited, maxPending);
    assert.equal(queue.overflows, overflowRejected);
    assert.equal(queue.timeouts, 0);
    assert.ok(queue.totalWaitMs >= queue.maxWaitMs && queue.maxWaitMs > 0);
    await complete("cold", refilled);
    assert.equal(pool.stats().launched, workers);

    // Fail exactly one engine. Keep the 75 unaffected streams open while
    // the caller explicitly submits new turns for the 25 affected sessions.
    const [lost, ...healthy] = await saturated(await burst("fault"));
    await signal("crash-" + peerPid(lost[0]));
    await Promise.all(lost.map((r) => finish(r, "crash")));
    await until(() => pool.stats().workers === workers - 1, "retirement");
    gone(lost[0].client.pid);
    gone(peerPid(lost[0]));
    checkSlots(capacity - width, 0, workers - 1);
    const recovered = await Promise.all(
      lost.map((r) => submit(r.spec.sessionId, "fault")),
    );
    const restored = [...healthy.flat(), ...recovered];
    await saturated(restored);
    assert.equal(pool.stats().launched, workers + 1);
    assert.equal(pids.size, (workers + 1) * 2);
    await complete("fault", restored);

    const warmStart = performance.now();
    const warm = await burst("warm");
    await saturated(warm);
    const warmMs = Math.round(performance.now() - warmStart);
    await complete("warm", warm);
    await pool.close();
    checkSlots(0, 0, 0);
    const stats = pool.stats();
    assert.equal(stats.closed, true);
    assert.equal(stats.launched, workers + 1);
    assert.equal(stats.launched + stats.reused, clients.length);
    assert.equal(stats.unconfirmedExits, 0);
    assert.equal(sessions.size, capacity + replacing);
    for (const pid of pids) gone(pid);
    console.log(
      JSON.stringify({
        sessions: sessions.size,
        activeStreams: capacity,
        coldMs,
        warmMs,
        maxPending,
        queuedCancelled,
        overflowRejected,
        runs: clients.length,
        outcomes,
        unconfirmed,
        exitedPids: pids.size,
        elapsedMs: Math.round(performance.now() - started),
        stats,
      }),
    );
  } finally {
    const closing = pool.close();
    await Promise.allSettled(attempts);
    await Promise.allSettled(clients.map((c) => c.close()));
    await closing;
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--peer") await peer();
else await load();
