import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createWorkflow, runWorkflowWorker } from "../bindings/node/dist/workflow.mjs";
import { setup, until } from "./support/worker.mjs";

const ok = { status: "succeeded" };
const config = {
  id: "batch07", version: "v1", steps: [{ id: "a" }, { id: "b", dependsOn: ["a"] }],
  run: () => ok, save() {},
};
const states = snapshot => snapshot.steps.map(step => step.status);

test("validate the entire DAG and limits before admission", () => {
  for (const steps of [
    [], [{ id: "" }], [{ id: "a" }, { id: "a" }],
    [{ id: "a", dependsOn: ["x"] }],
    [{ id: "a", dependsOn: ["b"] }, { id: "b", dependsOn: ["a"] }],
    [{ id: "a" }, { id: "b", dependsOn: ["a", "a"] }],
    Array.from({ length: 513 }, (_, i) => ({ id: String(i) })),
  ]) assert.throws(() => createWorkflow({ ...config, steps }), TypeError);
  for (const concurrency of [0, -1, 1.5, 65, NaN])
    assert.throws(() => createWorkflow({ ...config, concurrency }), RangeError);
});

test("bounded fan-out, fan-in by reference and serialized admission before execution", async () => {
  const started = [], saves = [], gates = [Promise.withResolvers(), Promise.withResolvers()];
  let running = 0, peak = 0, writing = false;
  const handle = createWorkflow({
    ...config, concurrency: 2,
    steps: [{ id: "merge", dependsOn: ["a", "b", "c"] }, { id: "b" }, { id: "a" }, { id: "c" }],
    async save(snapshot, revision) {
      assert.equal(writing, false);
      writing = true;
      assert.equal(revision, saves.length);
      assert.equal(snapshot.revision, revision + 1);
      await setImmediate();
      saves.push(snapshot);
      writing = false;
    },
    async run({ id, dependencies, operationId }) {
      const row = saves.at(-1).steps.find(s => s.id === id);
      assert.equal(row.status, "running");
      assert.equal(row.operationId, operationId);
      if (id === "merge") assert.deepEqual(dependencies.map(d => d.resultRef), ["#a", "#b", "#c"]);
      peak = Math.max(peak, ++running);
      started.push(id);
      await gates[started.length - 1]?.promise;
      running--;
      return { ...ok, resultRef: "#" + id, secret: "omitted" };
    },
  });
  assert.equal(handle.snapshot().revision, 0);
  await until(() => started.length === 2);
  assert.throws(() => { handle.snapshot().steps[0].status = "failed"; }, TypeError);
  gates[1].resolve();
  await until(() => started.length === 3);
  assert.deepEqual(started, ["a", "b", "c"]);
  gates[0].resolve();
  const final = await handle.completion;
  assert.equal(peak, 2);
  assert.equal(final.status, "succeeded");
  assert.equal(final, saves.at(-1));
  assert.deepEqual(states(saves[0]), ["running", "running", "pending", "pending"]);
  assert.ok(!JSON.stringify(final).includes("secret"));
});

test("failures block descendants transitively and independent branches settle", async () => {
  const seen = [];
  const snapshot = await createWorkflow({
    ...config, steps: [...config.steps, { id: "c", dependsOn: ["b"] }, { id: "d" }],
    run({ id }) { seen.push(id); return id === "a" ? { status: "failed" } : ok; },
  }).completion;
  assert.deepEqual(seen, ["a", "d"]);
  assert.deepEqual(states(snapshot), ["failed", "blocked", "blocked", "succeeded"]);
  assert.equal(snapshot.status, "failed");
});

test("crash after effect requires a receipt and never replays running work", async () => {
  let durable;
  const seen = [], recovered = [];
  const handle = createWorkflow({
    ...config,
    save(next) {
      if (next.revision > 1) throw Error("store unavailable");
      durable = structuredClone(next);
    },
    run({ id }) { seen.push(id); return ok; },
  });
  await assert.rejects(handle.completion, /store unavailable/);
  assert.deepEqual(states(durable), ["running", "pending"]);
  const unknown = await createWorkflow({
    ...config, resume: durable, run({ id }) { seen.push(id); return ok; },
  }).completion;
  assert.deepEqual(states(unknown), ["unconfirmed", "blocked"]);
  const final = await createWorkflow({
    ...config, resume: JSON.parse(JSON.stringify(unknown)),
    reconcile({ operationId }) { recovered.push(operationId); return { ...ok, resultRef: "#receipt" }; },
    run({ id, dependencies }) { seen.push(id); assert.equal(dependencies[0].resultRef, "#receipt"); return ok; },
  }).completion;
  assert.deepEqual(seen, ["a", "b"]);
  assert.deepEqual(recovered, [durable.steps[0].operationId]);
  assert.equal(final.status, "succeeded");
  const next = await createWorkflow({ ...config, resume: final, run() { seen.push("repeat"); } }).completion;
  assert.deepEqual(next, final);
  assert.deepEqual(seen, ["a", "b"]);
});

test("reject snapshots with mismatched ownership, graph, status and dependency proofs", async () => {
  const final = await createWorkflow(config).completion;
  for (const change of [
    s => s.id = "different", s => s.version = "new", s => s.revision = -1,
    s => s.status = "failed", s => s.steps[0].operationId = "stale",
    s => s.steps[1].dependsOn = [], s => s.steps[0].status = "pending",
    s => s.steps[0].status = "blocked", s => s.steps.reverse(),
  ]) {
    const resume = structuredClone(final);
    change(resume);
    assert.throws(() => createWorkflow({ ...config, resume }), TypeError);
  }
});

test("snapshot conflict stops dispatch and a cancellation racing admission skips effects", async () => {
  const seen = [];
  const run = ({ id }) => { seen.push(id); return ok; };
  const lost = createWorkflow({ ...config, run, save: () => false });
  await assert.rejects(lost.completion, /snapshot conflict/);
  assert.equal(lost.snapshot().revision, 0);
  const gate = Promise.withResolvers();
  const handle = createWorkflow({ ...config, run, save: () => gate.promise });
  await setImmediate();
  handle.cancel();
  gate.resolve();
  assert.deepEqual(states(await handle.completion), ["cancelled", "cancelled"]);
  assert.deepEqual(seen, []);
});

test("unresponsive cancellation never claims cleanup and ignores late success", async () => {
  const gate = Promise.withResolvers();
  let signal;
  const handle = createWorkflow({
    ...config, cancelTimeoutMs: 10, run(ctx) { signal = ctx.signal; return gate.promise; },
  });
  await setImmediate();
  handle.cancel();
  handle.cancel();
  assert.equal(signal.aborted, true);
  const final = await handle.completion;
  assert.equal(final.status, "unconfirmed");
  assert.deepEqual(states(final), ["unconfirmed", "cancelled"]);
  gate.resolve(ok);
  await setImmediate();
  assert.equal(handle.snapshot(), final);
});

test("lost or malformed receipts never authorize descendants", async () => {
  for (const run of [() => { throw Error("lost"); }, () => null, () => ({ status: "accepted" })]) {
    const final = await createWorkflow({ ...config, run }).completion;
    assert.deepEqual(states(final), ["unconfirmed", "blocked"]);
  }
});

test("two actual workers complete independently and cancel outstanding approvals", async t => {
  const fast = await setup(t), paused = await setup(t);
  const seen = [];
  const handle = createWorkflow({
    ...config, steps: [...config.steps, { id: "c" }], concurrency: 2,
    run({ id, signal, operationId }) {
      seen.push(id);
      return runWorkflowWorker(signal, (id === "a" ? paused : fast).worker, {
        backend: "acp-v1", workspaceRef: "test", policyRef: "p",
        executionId: operationId, epoch: "1", sessionId: "s", runId: id,
        input: id === "a" ? "permissions" : "hello", requiredCapabilities: [],
      });
    },
  });
  await until(() => paused.events.filter(e => e.type === "approval.requested").length === 2 &&
    handle.snapshot().steps[2].status === "succeeded");
  handle.cancel();
  const final = await handle.completion;
  assert.deepEqual(seen, ["a", "c"]);
  assert.deepEqual(states(final), ["cancelled", "cancelled", "succeeded"]);
  assert.equal(paused.events.filter(e => e.type === "approval.expired").length, 2);
  assert.equal((await paused.worker.completion).data.cleanup, "confirmed");
});

test("late cancellation cannot rewrite terminal snapshots, including during save and recovery", async () => {
  for (const status of ["succeeded", "failed", "cancelled"]) {
    const gate = Promise.withResolvers();
    const saves = [];
    const handle = createWorkflow({
      ...config, run: () => ({ status }),
      save(next) {
        saves.push(next);
        if (next.status === status) return gate.promise;
      },
    });
    await setImmediate();
    assert.equal(saves.at(-1).status, status);
    handle.cancel();
    gate.resolve();
    const final = await handle.completion;
    assert.equal(final.cancelled, false);
    const resumed = createWorkflow({ ...config, resume: final, save: () => false });
    resumed.cancel();
    assert.deepEqual(await resumed.completion, final);
  }
});

test("cancelled workflow can reconcile a lost receipt but never authorizes more work", async () => {
  const job = Promise.withResolvers();
  const handle = createWorkflow({ ...config, run: () => job.promise });
  await setImmediate();
  handle.cancel();
  job.reject(Error("lost"));
  const resume = await handle.completion;
  let dispatched = false;
  const final = await createWorkflow({
    ...config, resume, reconcile: () => ok, run() { dispatched = true; return ok; },
  }).completion;
  assert.equal(dispatched, false);
  assert.deepEqual(states(final), ["succeeded", "cancelled"]);
});

test("worker receipt requires matching identity, confirmed cleanup and a successful close", async () => {
  const execution = { executionId: "e", sessionId: "s", epoch: "1", runId: "r" };
  const event = { ...execution, type: "run.closed", data: { outcome: "succeeded", cleanup: "confirmed" } };
  for (const [changes, closeFails] of [
    [{ sessionId: "other" }], [{ epoch: "2" }], [{ runId: "old" }], [{ executionId: "x" }],
    [{ data: { outcome: "succeeded", cleanup: "unconfirmed" } }],
    [{ data: { outcome: "interrupted", cleanup: "confirmed" } }], [{}, true],
  ]) {
    let closed = 0;
    const client = {
      async start() {}, completion: Promise.resolve({ ...event, ...changes }),
      async close() { closed++; if (closeFails) throw Error("failed"); },
    };
    const receipt = await runWorkflowWorker(new AbortController().signal, client, execution);
    assert.deepEqual(receipt, { status: "unconfirmed" });
    assert.equal(closed, 1);
  }
});
