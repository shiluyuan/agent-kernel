// Opt-in, billable. Run in an isolated workspace with the same default/project
// configuration as live-server and a callback tool named lookup. No real data.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  createCanonicalEventLog, createKernelServer, createProviderCircuit,
  createWorkflow, assertEvidenceGate,
} from "../bindings/node/dist/index.mjs";
import { createToolHandler } from "../bindings/host/dist/core.mjs";
import { openSqliteStore } from "../bindings/host/dist/storage/store.mjs";
import { recallRanker } from "../bindings/host/dist/recall.mjs";
import { buildTaskContext } from "../bindings/node/dist/task-context/index.mjs";

const { KERNEL_LIVE_CONFIG: config, KERNEL_MODEL: model } = process.env;
assert.ok(config && model, "Set KERNEL_LIVE_CONFIG and KERNEL_MODEL");
const service = createKernelServer({
  binary: resolve(process.env.KERNEL_BIN ?? "target/release/agent-kernel"),
  config, maxWorkers: 2,
});
const store = await openSqliteStore();
const sessionId = randomUUID();
const provider = createProviderCircuit();
const reference = "K-" + randomUUID().slice(0, 8);
const receipt = "R-" + randomUUID().slice(0, 8);
const privateRef = "P-" + randomUUID().slice(0, 8);
const question = "release checklist";
const ranker = recallRanker(question, 1);
for (const [key, content] of [
  ["other", "unrelated travel " + privateRef],
  ["release", question + " project reference " + reference],
]) {
  ranker.add([{ id: key, content, learning: { hints: [] }, createdAt: new Date().toISOString() }]);
}
const recalled = ranker.finish().memories;
assert.deepEqual(recalled.map(m => m.id), ["release"]);
const records = new Map();
const evidence = new Map();
let durable, calls = 0;
const gate = { schemaVersion: 1, id: "review", requiredEvidence: ["collect", "verify"] };

async function run({ id, operationId, dependencies }) {
  const collect = id === "collect";
  const backend = collect ? "codex" : "dsh";
  assert.equal(durable.steps.find(s => s.id === id)?.status, "running");
  const selection = buildTaskContext({
    query: question, maxChars: 180,
    sources: [
      { id: "release", kind: "memory", text: recalled[0].content, required: true, whole: true },
      { id: "travel", kind: "memory", text: privateRef.repeat(32), whole: true },
    ],
  });
  assert.deepEqual(selection.sources.map(s => s.id), ["release"]);
  const source = collect ? selection.sources[0].text : records.get(dependencies[0].resultRef);
  assert.ok(source && !source.includes(privateRef));
  const input = source + (collect
    ? "\nCall lookup exactly once with word hello. Reply with the exact K- project reference and the complete R- tool receipt, one per line. No other tools."
    : "\nRepeat the K- and R- references from this record exactly. No other text or tools.");
  const spec = {
    backend, model, sessionId, runId: randomUUID(), executionId: randomUUID(), epoch: collect ? "1" : "2",
    workspaceRef: "project", policyRef: "default", input,
    requiredCapabilities: collect ? ["stream", "callback-tools"] : ["stream"],
    tools: collect ? [{ name: "lookup", transport: "callback" }] : [],
  };
  const { lease } = await store.begin({ ...spec, ownerId: "synthetic", clientRequestId: operationId });
  const log = createCanonicalEventLog(spec);
  const events = [];
  let toolId;
  const client = await service.createClient({
    async commitEvent(event) {
      const terminal = event.type === "run.closed" ? { status: event.data.outcome } : undefined;
      assert.equal(await store.commit(lease, event, [], terminal), true);
      assert.ok(log.record(event).accepted);
      events.push(event);
    },
    invokeTool: createToolHandler(store, lease, async call => {
      calls++;
      assert.ok(collect && call.tool === "lookup" && call.input.word === "hello");
      toolId = call.operationId;
      return { status: "succeeded", output: receipt };
    }),
  });
  try {
    const admission = provider.admit();
    assert.ok(admission.allowed);
    try {
      await client.start(spec);
      const terminal = await client.completion;
      assert.equal(terminal.data.outcome, "succeeded");
      assert.equal(terminal.data.cleanup, "confirmed");
      admission.finish("completed");
    } catch (err) {
      admission.finish("TRANSPORT");
      throw err;
    }
    const answer = events.filter(e => e.type === "message.completed" && e.data.phase !== "commentary")
      .map(e => e.data.text).join("\n");
    assert.ok(answer.includes(reference) && answer.includes(receipt) && !answer.includes(privateRef));
    if (collect) {
      assert.equal((await store.toolReceipt(lease, toolId)).status, "succeeded");
      assert.equal(events.filter(e => e.type === "tool.completed" && e.data.status === "succeeded").length, 1);
    }
    const rebuilt = createCanonicalEventLog(spec);
    for (const e of events) assert.ok(rebuilt.record(e).accepted);
    assert.equal(rebuilt.record(events.at(-1)).duplicate, true);
    assert.equal(rebuilt.snapshot().state, "closed");
    records.set(operationId, answer);
    evidence.set(id, { schemaVersion:1, id, kind:"test", status:"passed", source:backend,
      summary:"Verified both synthetic references and terminal replay", recordedAtMs:Date.now() });
    console.log(JSON.stringify({ id, backend, model, events:events.length, verified:true }));
    return { status:"succeeded", resultRef:operationId };
  } finally {
    await client.close();
  }
}

const options = {
  id: sessionId, version: "live", planVersion: 2, maxCost: 2, maxSteps: 2,
  steps: [{ id:"collect", cost:1 }, { id:"verify", cost:1, approval:"manual", dependsOn:["collect"] }],
  save(next, revision) {
    if ((durable?.revision ?? 0) !== revision) return false;
    durable = structuredClone(next);
  },
  run,
};
try {
  const waiting = await createWorkflow(options).completion;
  assert.equal(waiting.steps[1].approval, "pending");
  assert.equal(provider.snapshot().completed, 1);
  const done = await createWorkflow({ ...options, resume: durable, approvalDecision:{
    operationId:waiting.steps[1].operationId, revision:waiting.revision, decision:"approve",
  }}).completion;
  assert.equal(done.status, "succeeded");
  assertEvidenceGate(gate, evidence);
  assert.deepEqual(await createWorkflow({ ...options, resume: durable }).completion, done);
  assert.equal(calls, 1);
  assert.equal(provider.snapshot().completed, 2);
  assert.equal(provider.snapshot().failed, 0);
  console.log(JSON.stringify({ approval:true, replay:true, callbacks:calls, verified:true }));
} finally {
  await service.close();
  await store.close();
}
