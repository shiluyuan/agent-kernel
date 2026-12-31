import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createWorkflow } from "../bindings/node/dist/index.mjs";

const ok = { status: "succeeded" };
const flow = {
  id: "batch07", version: "review-p1", planVersion: 2,
  steps: [
    { id: "left" }, { id: "right" },
    { id: "review", dependsOn: ["left", "right"], approval: "manual" },
    { id: "check", dependsOn: ["review"], when: { stepId: "review", outcome: "succeeded" }, repeat: 2 },
    { id: "recover", dependsOn: ["review"], when: { stepId: "review", outcome: "failed" } },
    { id: "write", dependsOn: ["check"] },
  ],
  run: () => ok, save() {},
};
function decide(resume, decision = "approve") {
  return {
    revision: resume.revision, decision,
    operationId: resume.steps.find(step => step.approval === "pending").operationId,
  };
}
const states = snapshot => snapshot.steps.map(step => step.status);

test("untyped workflow imports reject controls on the entire plan before any effects", async () => {
  const calls = [];
  const base = {
    ...flow, planVersion: undefined,
    run() { calls.push("dispatch"); return ok; }, save() { calls.push("save"); },
  };
  const draft = { id: "draft", dependsOn: ["collect"] };
  const steps = [{ id: "collect" }, { ...draft, condition: false, approvalRequired: true }];
  assert.throws(() => createWorkflow({ ...base, steps }), /draft.*condition/);
  for (const extra of [
    { steps: [draft], budget: 4 }, { planVersion: 3 }, { steps: [{ id: "a", approval: "manual" }] },
    { planVersion: 2, steps }, { planVersion: 2, steps: [{ id: "a", repeat: 513 }] },
    { planVersion: 2, steps: [{ id: "a", approval: true }] },
    { planVersion: 2, steps: [{ id: "a", when: { stepId: "a", outcome: "succeeded" } }] },
    { planVersion: 2, steps: [{ id: "a" }, { id: "b", dependsOn: ["a"],
      when: { stepId: "a", outcome: "succeeded", or: true } }] },
    { planVersion: 2, steps: [{ id: "a#1" }, { id: "a", repeat: 2 }] },
    { planVersion: 2, maxCost: 10 }, { planVersion: 2, maxSteps: -1 }, { planVersion: 2, deadlineMs: NaN },
    { steps: [Object.assign(Object.create({ approvalRequired: true }), { id: "a" })] },
    { steps: [Object.defineProperty({ id: "a" }, "condition", { value: false })] },
    { steps: [{ id: "a", get dependsOn() { calls.push("getter"); return []; } }] },
  ]) assert.throws(() => createWorkflow({ ...base, ...extra }), TypeError);
  await setImmediate();
  assert.deepEqual(calls, []);
});

test("approval survives a restart and is committed with admission before executing the branch", async () => {
  let durable;
  const calls = [], opts = {
    ...flow, save(next, expected) {
      if ((durable?.revision ?? 0) !== expected) return false;
      durable = structuredClone(next);
    },
    run({ id, sourceId, iteration, operationId }) {
      calls.push([id, sourceId, iteration, operationId]);
      if (id === "review") {
        assert.equal(durable.steps[2].approval, "approved");
        assert.equal(durable.steps[2].status, "running");
      }
      return ok;
    },
  };
  const waiting = await createWorkflow(opts).completion;
  assert.equal(waiting.steps[2].approval, "pending");
  assert.equal(waiting.status, "running");
  assert.deepEqual(calls.map(c => c[0]), ["left", "right"]);
  assert.deepEqual(await createWorkflow({ ...opts, resume: durable }).completion, waiting);
  const approvalDecision = decide(waiting);
  const resume = structuredClone(durable);
  const approved = createWorkflow({ ...opts, resume, approvalDecision });
  const raced = createWorkflow({ ...opts, resume, approvalDecision });
  await assert.rejects(raced.completion, /snapshot conflict/);
  const done = await approved.completion;
  assert.equal(done.status, "succeeded");
  assert.equal(done.steps.find(s => s.id === "recover").status, "skipped");
  assert.deepEqual(calls.map(c => c[0]), ["left", "right", "review", "check#1", "check", "write"]);
  assert.deepEqual(calls.slice(3, 5).map(c => c.slice(1, 3)), [["check", 1], ["check", 2]]);
  assert.equal(new Set(calls.map(c => c[3])).size, 6);
  assert.deepEqual(await createWorkflow({ ...opts, resume: durable }).completion, done);
  assert.throws(() => createWorkflow({ ...opts, resume: done, approvalDecision }), TypeError);
  assert.equal(calls.length, 6);
});

test("tampering with plan, gate, version or decision fails synchronously", async () => {
  const resume = await createWorkflow(flow).completion, approvalDecision = decide(resume);
  for (const patch of [
    { resume: undefined }, { version: "v2" }, { maxSteps: 30 }, { deadlineMs: 42 },
    { planVersion: undefined, steps: resume.steps.map(({ id, dependsOn }) => ({ id, dependsOn })) },
    { steps: flow.steps.map(({ approval, ...step }) => step) },
    { approvalDecision: { ...approvalDecision, revision: resume.revision - 1 } },
    { approvalDecision: { ...approvalDecision, operationId: resume.steps[0].operationId } },
    { approvalDecision: { ...approvalDecision, decision: true } },
    { approvalDecision: { ...approvalDecision, extra: "arg" } },
  ]) assert.throws(() => createWorkflow({ ...flow, resume, approvalDecision, ...patch }), TypeError);
  for (const change of [
    s => delete s.planVersion, s => delete s.planHash, s => delete s.steps[2].approval,
    s => s.steps[2].approval = "approved", s => s.steps[2].status = "running",
    s => s.steps[3].when.outcome = "failed", s => s.steps[2].condition = false,
    s => s.steps[0].approval = "pending", s => s.steps[0].iteration = 2,
  ]) {
    const altered = structuredClone(resume);
    change(altered);
    assert.throws(() => createWorkflow({ ...flow, resume: altered }), TypeError);
  }
  assert.throws(() => { resume.steps[3].when.outcome = "failed"; }, TypeError);
});

test("denial and cancellation dispatch neither branch, even after reopening", async () => {
  const resume = await createWorkflow(flow).completion;
  const calls = [];
  for (const deny of [true, false]) {
    const opts = { ...flow, resume, run({ id }) { calls.push(id); return ok; } };
    const h = createWorkflow({ ...opts, approvalDecision: deny ? decide(resume, "deny") : undefined });
    if (!deny) h.cancel();
    const done = await h.completion;
    assert.equal(done.status, "cancelled");
    assert.equal(done.steps[2].approval, deny ? "denied" : undefined);
    assert.deepEqual(await createWorkflow({ ...opts, resume: done }).completion, done);
  }
  assert.deepEqual(calls, []);
});

test("lost approved receipt is reconciled once and only an explicit failure chooses recovery", async () => {
  const resume = await createWorkflow(flow).completion;
  let durable;
  const calls = [];
  const opts = {
    ...flow, resume, approvalDecision: decide(resume),
    save(s) {
      if (durable) throw Error("crash before commit");
      durable = structuredClone(s);
    },
    run({ id }) { calls.push(id); return { status: "failed" }; },
  };
  await assert.rejects(createWorkflow(opts).completion, /crash before commit/);
  const lost = await createWorkflow({ ...flow, resume: durable, run: opts.run }).completion;
  assert.equal(lost.status, "unconfirmed");
  assert.deepEqual(calls, ["review"]);
  const checked = [];
  const failed = await createWorkflow({
    ...flow, resume: lost, run: opts.run,
    reconcile({ operationId }) { checked.push(operationId); return { status: "failed" }; },
  }).completion;
  assert.deepEqual(checked, [resume.steps[2].operationId]);
  assert.deepEqual(calls, ["review", "recover"]);
  assert.deepEqual(states(failed), ["succeeded", "succeeded", "failed", "skipped", "skipped", "failed", "skipped"]);
  assert.equal(failed.status, "failed");
  assert.deepEqual(await createWorkflow({ ...flow, resume: failed }).completion, failed);
});

test("budgets cover parallel admissions, resumed work, and expiry during a save", async () => {
  const steps = [{ id: "a", cost: 2 }, { id: "b", cost: 3 }, { id: "c", cost: 1 }];
  for (const [limits, reason] of [[{ maxSteps: 1 }, "step-limit"], [{ maxCost: 4 }, "cost-limit"]]) {
    const seen = [];
    const opts = { ...flow, ...limits, steps, run({ id }) { seen.push(id); return ok; } };
    const result = await createWorkflow(opts).completion;
    assert.equal(result.stopReason, reason);
    assert.deepEqual(states(result), ["succeeded", "cancelled", "cancelled"]);
    assert.deepEqual(await createWorkflow({ ...opts, resume: result }).completion, result);
    assert.deepEqual(seen, ["a"]);
  }
  const opts = { ...flow, maxSteps: 3 };
  const resume = await createWorkflow(opts).completion;
  const capped = await createWorkflow({ ...opts, resume, approvalDecision: decide(resume) }).completion;
  assert.equal(capped.stopReason, "step-limit");
  assert.equal(capped.steps[2].status, "succeeded");
  const gate = Promise.withResolvers(), calls = [];
  const expired = createWorkflow({
    ...flow, steps, deadlineMs: Date.now() + 15,
    save: () => gate.promise, run({ id }) { calls.push(id); return ok; },
  });
  await new Promise(resolve => setTimeout(resolve, 25));
  gate.resolve();
  const stopped = await expired.completion;
  assert.equal(stopped.stopReason, "deadline");
  assert.deepEqual(calls, []);
});

test("an interrupted admission with no external receipt is never retried or authorized again", async () => {
  const waiting = await createWorkflow(flow).completion;
  const approvalDecision = decide(waiting);
  let durable;
  const calls = [];
  const opts = { ...flow, run(ctx) { calls.push(ctx.id); return ok; } };
  const lost = createWorkflow({
    ...opts, resume: waiting, approvalDecision,
    save(s) { durable = structuredClone(s); throw Error("lost commit response"); },
  });
  await assert.rejects(lost.completion, /lost commit response/);
  assert.throws(() => createWorkflow({ ...opts, resume: durable, approvalDecision }), TypeError);
  const receipts = [];
  const recover = resume => createWorkflow({
    ...opts, resume, reconcile({ operationId }) {
      receipts.push(operationId);
      return { status: "unconfirmed" };
    },
  }).completion;
  const first = await recover(durable);
  assert.deepEqual(await recover(first), first);
  assert.equal(first.status, "unconfirmed");
  assert.deepEqual(receipts, [approvalDecision.operationId, approvalDecision.operationId]);
  assert.deepEqual(calls, []);
});

test("each iteration requests fresh approval and an earlier decision cannot authorize another", async () => {
  const calls = [];
  const steps = [{ id: "review", repeat: 2, approval: "manual" }];
  const opts = { ...flow, steps, run({ operationId }) { calls.push(operationId); return ok; } };
  const waiting = createWorkflow(opts);
  delete steps[0].approval;
  const first = await waiting.completion;
  assert.equal(calls.length, 0);
  assert.throws(() => createWorkflow({ ...opts, resume: first }), TypeError);
  steps[0].approval = "manual";
  const firstDecision = decide(first);
  const next = await createWorkflow({ ...opts, resume: first, approvalDecision: firstDecision }).completion;
  assert.deepEqual(calls, [firstDecision.operationId]);
  assert.throws(() => createWorkflow({ ...opts, resume: next,
    approvalDecision: { ...firstDecision, revision: next.revision } }), TypeError);
  const lastDecision = decide(next);
  const done = await createWorkflow({ ...opts, resume: next, approvalDecision: lastDecision }).completion;
  assert.equal(done.status, "succeeded");
  assert.deepEqual(calls, [firstDecision.operationId, lastDecision.operationId]);
});
