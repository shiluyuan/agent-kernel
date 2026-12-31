import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createWorkflow } from "../bindings/node/dist/workflow.mjs";

// Generated with the pre-migration JS scheduler at d905cc6. Preserve byte-for-
// byte operation identities across unordered DAGs, repeats and manual approval.
const before = JSON.parse(await readFile(new URL("./fixtures/workflow-before-rust.json", import.meta.url)));
const steps = [{id:"publish", dependsOn:["review"]}, {id:"review", dependsOn:["read"]}, {id:"read"}];
const common = { id: "upgrade", version: "frozen", steps, save() {},
  run() { assert.fail("old receipt replayed"); } };

test("resumes JS v1 receipts and v2 pending gates without changing operation IDs", async () => {
  const old = await createWorkflow({ ...common, resume: before.legacy }).completion;
  assert.deepEqual(old, before.legacy);
  const opts = {
    ...common, planVersion: 2, maxSteps: 4, maxCost: 8,
    steps: steps.map(s => ({...s, cost:2, ...(s.id === "review" && {approval:"manual", repeat:2})})),
  };
  let durable = await createWorkflow({ ...opts, resume: before.controlled }).completion;
  assert.deepEqual(durable, before.controlled);
  const ran = [];
  for (const id of ["review#1", "review"]) {
    const gate = durable.steps.find(s => s.approval === "pending");
    assert.equal(gate.id, id);
    durable = await createWorkflow({
      ...opts, resume: durable,
      approvalDecision: { operationId: gate.operationId, revision: durable.revision, decision: "approve" },
      run({id}) { ran.push(id); return {status:"succeeded"}; },
    }).completion;
  }
  assert.equal(durable.status, "succeeded");
  assert.equal(durable.planHash, before.controlled.planHash);
  assert.deepEqual(ran, ["review#1", "review", "publish"]);
});

test("maximum reverse chain and cost larger than 32 bits are not truncated in Wasm", async () => {
  const cost = 2 ** 40;
  const steps = Array.from({length:512}, (_, i) => ({
    id: String(i), dependsOn: i === 511 ? [] : [String(i+1)], cost,
  }));
  const ran = [];
  const done = await createWorkflow({
    ...common, planVersion: 2, steps, maxCost: 2 * cost - 1,
    run({id}) { ran.push(id); return {status:"succeeded"}; },
  }).completion;
  assert.deepEqual(ran, ["511"]);
  assert.equal(done.stopReason, "cost-limit");
});

test("recovery reconciles previously charged work before enforcing either limit", async () => {
  for (const [key, reason] of [["maxSteps", "step-limit"], ["maxCost", "cost-limit"]]) {
    const opts = { ...common, planVersion: 2, [key]: 1,
      steps: [{ id: "a", cost: 1 }, { id: "b", cost: 1 }] };
    let resume;
    await assert.rejects(createWorkflow({ ...opts, save(snapshot) {
      resume = snapshot;
      throw Error("lost save response");
    } }).completion, /lost save response/);
    assert.deepEqual(resume.steps.map(s => s.status), ["running", "pending"]);
    const calls = [];
    const done = await createWorkflow({ ...opts, resume,
      run({ id }) { calls.push("run:" + id); },
      reconcile({ id }) { calls.push("query:" + id); return { status: "succeeded", resultRef: "existing" }; },
    }).completion;
    assert.deepEqual(calls, ["query:a"]);
    assert.equal(done.steps[0].resultRef, "existing");
    assert.deepEqual(done.steps.map(s => s.status), ["succeeded", "cancelled"]);
    assert.equal(done.stopReason, reason);
  }
});
