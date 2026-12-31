import test from "node:test";
import assert from "node:assert/strict";
import { createWorkflow } from "../bindings/node/dist/index.mjs";

const ok = { status: "succeeded" };
const first = { id: "route", cost: 1 };
const child = (id, ...dependsOn) => ({ id, cost: 1, dependsOn });
const base = {
  id: "example",
  version: "run",
  planVersion: 2,
  steps: [first],
  maxSteps: 5,
  maxCost: 5,
  deadlineMs: Date.now() + 120000,
  run: () => ok,
  save() {},
};
const next = [first, child("left", "route"), child("right", "route")];
const root = () => createWorkflow(base).completion;

test("extends twice with monotonic CAS, no repeated calls and stable receipt identity", async () => {
  let persisted = await root();
  const origin = persisted.steps[0].operationId;
  const calls = [];
  const host = {
    ...base,
    save(s, expected) {
      assert.equal(persisted.revision, expected);
      assert.equal(s.revision, expected + 1);
      persisted = s;
    },
    run({ id, dependencies }) {
      calls.push(id);
      assert.equal(persisted.steps.find((s) => s.id === id).status, "running");
      if (id !== "join") assert.equal(dependencies[0].resultRef, origin);
      else
        assert.deepEqual(
          dependencies.map((d) => d.resultRef),
          ["out-left", "out-right"],
        );
      return { ...ok, resultRef: "out-" + id };
    },
  };
  const handles = createWorkflow({
    ...host,
    steps: next,
    extendFrom: persisted,
  });
  assert.deepEqual(handles.snapshot(), persisted);
  await handles.completion;
  const steps = [...next, child("join", "left", "right")];
  const end = await createWorkflow({ ...host, steps, extendFrom: persisted })
    .completion;
  assert.equal(end.steps[0].resultRef, origin);
  assert.equal(end.status, "succeeded");
  assert.deepEqual(
    await createWorkflow({ ...host, steps, resume: end }).completion,
    end,
  );
  assert.deepEqual(calls, ["left", "right", "join"]);
});

test("rejects stale inputs, detached branches, cycles, gates and attempts to reset limits", async () => {
  const saved = await root();
  const attempts = [];
  for (const extra of [
    { version: "changed" },
    { id: "another" },
    { planVersion: 1 },
    { deadlineMs: base.deadlineMs + 1 },
    { maxSteps: 6 },
    { maxCost: 6 },
    { steps: [first] },
    { steps: [{ ...first, cost: 0 }, next[1]] },
    { steps: [first, child("x")] },
    { steps: [first, child("x", "x")] },
    { steps: [first, { ...next[1], approval: "manual" }] },
    { steps: [first, { ...next[1], repeat: 2 }] },
    {
      steps: [
        first,
        { ...next[1], when: { stepId: "route", outcome: "succeeded" } },
      ],
    },
    { resume: saved },
    { reconcile() {} },
    { approvalDecision: {} },
    { extendFrom: { ...saved, cancelled: true } },
    { extendFrom: { ...saved, planHash: "bad" } },
    {
      extendFrom: {
        ...saved,
        steps: [{ ...saved.steps[0], operationId: "bad" }],
      },
    },
    {
      extendFrom: await createWorkflow({
        ...base,
        run: () => ({ status: "failed" }),
      }).completion,
    },
  ])
    assert.throws(() =>
      createWorkflow({
        ...base,
        steps: next,
        extendFrom: saved,
        ...extra,
        run: () => attempts.push(1),
        save: () => attempts.push(2),
      }),
    );
  assert.deepEqual(attempts, []);
});

test("shares cost across phases, rejects an overlong plan and blocks effects on competing saves", async () => {
  const calls = [];
  const opts = { ...base, maxCost: 2, maxSteps: 3 };
  const saved = await createWorkflow(opts).completion;
  const extended = {
    ...opts,
    steps: next,
    extendFrom: saved,
    run({ id }) {
      calls.push(id);
      return ok;
    },
  };
  assert.throws(() =>
    createWorkflow({ ...extended, steps: [...next, child("join", "left")] }),
  );
  await assert.rejects(
    createWorkflow({ ...extended, save: () => false }).completion,
    /conflict/,
  );
  assert.deepEqual(calls, []);
  const end = await createWorkflow(extended).completion;
  assert.equal(end.stopReason, "cost-limit");
  assert.deepEqual(calls, ["left"]);
  assert.deepEqual(
    end.steps.map((s) => s.status),
    ["succeeded", "succeeded", "cancelled"],
  );
});

test("cancellation during the extension commit cannot start the new branch", async () => {
  const saved = await root();
  let called = false;
  const h = createWorkflow({
    ...base,
    steps: next,
    extendFrom: saved,
    save() {
      h.cancel();
    },
    run() {
      called = true;
      return ok;
    },
  });
  const end = await h.completion;
  assert.equal(end.status, "cancelled");
  assert.equal(end.steps[0].status, "succeeded");
  assert.equal(called, false);
});

test("two schedulers propose different next stages at the same revision, only one starts", async () => {
  let current = await root();
  const prior = current;
  const calls = [];
  const propose = (id) =>
    createWorkflow({
      ...base,
      extendFrom: prior,
      steps: [first, child(id, "route")],
      async save(snapshot, expected) {
        await Promise.resolve();
        if (current.revision !== expected) return false;
        current = snapshot;
      },
      run({ id }) {
        calls.push(id);
        return ok;
      },
    }).completion;
  const outcomes = await Promise.allSettled([propose("one"), propose("two")]);
  assert.equal(outcomes.filter((o) => o.status === "fulfilled").length, 1);
  assert.match(
    outcomes.find((o) => o.status === "rejected").reason.message,
    /conflict/,
  );
  assert.deepEqual(calls, [current.steps[1].id]);
  assert.equal(current.status, "succeeded");
});

test("lost extension acknowledgement reconciles the recorded operation before dependent work", async () => {
  const saved = await root();
  let current = saved;
  const steps = [first, child("work", "route"), child("check", "work")];
  const calls = [];
  const host = {
    ...base,
    steps,
    run({ id }) {
      calls.push(id);
      return ok;
    },
  };
  const failed = createWorkflow({
    ...host,
    extendFrom: saved,
    save(snapshot) {
      current = structuredClone(snapshot);
      throw Error("ack lost");
    },
  });
  await assert.rejects(failed.completion, /ack lost/);
  assert.deepEqual(calls, []);
  const id = current.steps[1].operationId;
  assert.equal(current.steps[1].status, "running");
  const check = createWorkflow({
    ...host,
    resume: current,
    reconcile(ctx) {
      assert.equal(ctx.operationId, id);
      calls.push("lookup");
      return { status: "unconfirmed" };
    },
  });
  const pending = await check.completion;
  assert.deepEqual(calls, ["lookup"]);
  assert.equal(pending.status, "unconfirmed");
  const done = await createWorkflow({
    ...host,
    resume: pending,
    reconcile(ctx) {
      assert.equal(ctx.operationId, id);
      return { ...ok, resultRef: "receipt" };
    },
  }).completion;
  assert.equal(done.status, "succeeded");
  assert.deepEqual(calls, ["lookup", "check"]);
});
