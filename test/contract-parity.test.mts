import assert from "node:assert/strict";
import test from "node:test";
import { openSqliteStore } from "../bindings/host/dist/storage/store.mjs";
import { createToolHandler } from "../bindings/host/dist/tools.mjs";
import { checkAnswers } from "../bindings/host/dist/decisions.mjs";
import { dispatchHostTool } from "../bindings/node/dist/host-tool.mjs";
import { validateSource } from "../bindings/node/dist/event-scope.mjs";
import { createCanonicalEventLog } from "../bindings/node/dist/driver-spi.mjs";
import { normalizeEvidence, evaluateEvidenceGate } from "../bindings/node/dist/evidence-gates.mjs";
import { validateAgentBundle, previewAgentBundle } from "../bindings/node/dist/agent-bundle.mjs";
import { createSessionResourceManager } from "../bindings/node/dist/resource-manager.mjs";

const source = { sessionId: "s", runId: "r", executionId: "e", epoch: "1" };
async function open(t) {
  const store = await openSqliteStore(":memory:");
  t.after(() => store.close());
  const { lease } = await store.begin({
    ...source, ownerId: "owner", clientRequestId: "start", input: "hello",
  });
  return { store, lease };
}

test("a malformed host RPC reply cannot be persisted or replayed as successful", async (t) => {
  const { store, lease } = await open(t);
  let calls = 0;
  const signal = new AbortController().signal;
  const replies = [
    { status: "succeeded", extra: true },
    { status: "succeeded", error: 42 },
    { status: "succeeded", output: "x".repeat(512 * 1024), extra: true },
    { status: "succeeded", toJSON: () => ({ status: "succeeded", error: null }) },
  ];
  for (const [i, reply] of replies.entries()) {
    const op = String(i);
    const handle = createToolHandler(store, lease, () => { calls++; return reply; });
    const call = { ...source, operationId: op, callId: op, tool: "save", input: {} };
    const first = await handle(call, signal);
    assert.equal(first.status, "unknown");
    assert.deepEqual(await store.toolReceipt(lease, op), { status: "unknown", result: first });
    assert.equal((await handle(call, signal)).status, "unknown");
  }
  assert.equal(calls, replies.length);
});

test("explicit cancellation survives replay, while an aborted write requires a receipt", async (t) => {
  const { store, lease } = await open(t);
  const call = { ...source, operationId: "a", callId: "a", tool: "write", input: {} };
  const reply = { status: "cancelled", error: "cancelled by service" };
  const ctrl = new AbortController();
  let writes = 0;
  const handle = createToolHandler(store, lease, (request) => {
    writes++;
    if (request.operationId === "b") ctrl.abort();
    return reply;
  });
  const line = await dispatchHostTool({ id: "k:1", params: call }, {
    signal: ctrl.signal, owns: () => true, invokeTool: handle, writeLine: value => value,
  });
  assert.deepEqual(JSON.parse(line).result, reply);
  assert.deepEqual(await handle(call, ctrl.signal), reply);
  assert.equal((await store.toolReceipt(lease, "a")).status, "cancelled");
  const other = { ...call, callId: "b", operationId: "b" };
  assert.equal((await handle(other, ctrl.signal)).status, "unknown");
  assert.equal((await store.toolReceipt(lease, "b")).status, "unknown");
  assert.ok(await store.reconcileTool(lease, "b", "cancelled", reply));
  assert.deepEqual(await handle(other, new AbortController().signal), reply);
  assert.equal(writes, 2);
});

test("a synchronous abort and throw leaves only one uncertain receipt", async (t) => {
  const { store, lease } = await open(t);
  const controller = new AbortController();
  let writes = 0;
  const handle = createToolHandler(store, lease, () => {
    writes++;
    controller.abort();
    throw Error("private failure");
  });
  const call = { ...source, operationId: "write", callId: "a", tool: "save", input: {} };
  const first = await handle(call, controller.signal);
  assert.equal(first.status, "unknown");
  assert.doesNotMatch(JSON.stringify(first), /private/);
  assert.deepEqual(await handle(call, new AbortController().signal), first);
  assert.equal(writes, 1);
});

test("host commit and client reject the same bad envelopes before advancing the cursor", async (t) => {
  const { store, lease } = await open(t);
  const event = {
    ...source, eventVersion: 1, scope: "run", type: "diagnostic", runtimeSequence: "1", data: {},
  };
  for (const patch of [
    { eventVersion: 2 }, { scope: undefined }, { scope: "other" },
    { scope: "session", runId: null, type: "run.closed" }, { type: "session.state_observed" },
    { runtimeSequence: "18446744073709551616" }, { runtimeSequence: "01" },
    { runtimeSequence: "0" }, { epoch: "other" },
  ]) {
    const invalid = { ...event, ...patch };
    assert.throws(() => validateSource(invalid, source));
    await assert.rejects(store.commit(lease, invalid));
  }
  assert.equal(validateSource({ ...event, runtimeSequence: "18446744073709551615" }, source),
    18446744073709551615n);
  assert.equal(await store.commit(lease, event), true);
  assert.equal(await store.commit(lease, event), false);
  const legacy = { ...source, type: "private.fact", data: {}, runtimeSequence: "2" };
  assert.equal(await store.commit(lease, legacy), true);
  assert.throws(() => validateSource(legacy, source), /version/);
});

test("rejected approval changes do not consume a sequence or mutate pending approvals", () => {
  const log = createCanonicalEventLog(source);
  const record = (n, type) => log.record({
    ...source, eventVersion: 1, runtimeSequence: String(n), scope: "run", type,
    data: { requestId: "approval" },
  });
  record(1, "approval.requested");
  assert.throws(() => record(2, "approval.requested"), /duplicate/);
  assert.equal(log.snapshot().through, "1");
  assert.deepEqual(log.snapshot().pendingApprovals, ["approval"]);
  record(2, "approval.expired");
  assert.throws(() => record(3, "approval.resolved"), /missing/);
  assert.deepEqual(log.snapshot().pendingApprovals, []);
});

test("interactive answer policy handles Unicode whitespace and checks the published subset", () => {
  const options = [{ id: "yes" }, { id: "no" }];
  const questions = [
    { id: "q", kind: "text", required: true },
    { id: "s", kind: "single", options, required: false },
    { id: "m", kind: "multiple", options, required: true },
  ];
  const ok = { q: "answer", m: ["no", "yes"] };
  checkAnswers(questions, ok);
  checkAnswers(questions, { ...ok, s: "no" });
  for (const patch of [{ q: "\u0085" }, { q: ["x"] }, { m: [] }, { m: ["no", "no"] }, { s: ["yes"] }])
    assert.throws(() => checkAnswers(questions, { ...ok, ...patch }), { code: "INVALID" });
  for (const patch of [{ other: true }, { m: ["hidden"] }, { s: "hidden" }])
    assert.throws(() => checkAnswers(questions, { ...ok, ...patch }), { code: "DENIED" });
});

test("evidence rejects unknown fields and malformed IDs, then reports 64 ordered outcomes", () => {
  const row = { schemaVersion: 1, id: "r", kind: "test", status: "passed", summary: "ok",
    source: "ci", recordedAtMs: Number.MAX_SAFE_INTEGER };
  for (const patch of [{ digest: null }, { extra: true }, { id: "\ud800" },
    { recordedAtMs: Number.MAX_SAFE_INTEGER + 1 }])
    assert.throws(() => normalizeEvidence({ ...row, ...patch }));
  const requiredEvidence = Array.from({ length: 64 }, (_, i) => String(i));
  const gate = { schemaVersion: 1, id: "g", requiredEvidence };
  const records = new Map(requiredEvidence.map(id => [id, { ...row, id }]));
  assert.ok(evaluateEvidenceGate(gate, records).passed);
  records.delete("0");
  records.get("1").status = "unknown";
  records.get("2").status = "pending";
  records.get("63").status = "failed";
  assert.deepEqual(evaluateEvidenceGate(gate, records), {
    gateId: "g", passed: false, missing: ["0"], pending: ["1", "2"], failed: ["63"],
  });
  assert.throws(() => evaluateEvidenceGate({ ...gate, requiredEvidence: Array(1) }, {}));
  assert.throws(() => evaluateEvidenceGate({ ...gate, requiredEvidence: [...requiredEvidence, "64"] }, {}));
  assert.deepEqual(evaluateEvidenceGate({ ...gate, requiredEvidence: ["1"] }, {}).missing, ["1"]);
});

test("bundle imports and session resources agree on logical references and duplicates", () => {
  const file = { kind: "file", ref: "report" };
  const bundle = { kind: "agent-kernel.agent-bundle", schemaVersion: "agent.bundle/v1",
    id: "a", version: "1", displayName: "Review",
    profile: { backend: "dsh", workspaceRef: "ws", policyRef: "p" } };
  const manager = createSessionResourceManager();
  for (const resources of [
    [file, file], Array(1),
    ...["/tmp/demo", " ../draft", "C:\\work", "file:///tmp/a", "https://example.test"]
      .map(ref => [{ ...file, ref }]),
  ]) {
    assert.throws(() => manager.update(resources));
    assert.throws(() => validateAgentBundle({ ...bundle, resources }));
    assert.equal(previewAgentBundle({ ...bundle, resources }).valid, false);
  }
  const custom = { ...file, kind: "archive" };
  assert.equal(validateAgentBundle({ ...bundle, resources: [custom] }).resources[0].kind, "archive");
  assert.throws(() => manager.update([custom]));
  const normalized = validateAgentBundle({ ...bundle, resources: [file] });
  assert.deepEqual(normalized.resources, manager.openSession("session", [file]).resources);
});

test("the receipt belongs to the original operation even if the caller changes its request during claim", async (t) => {
  const { store, lease } = await open(t);
  const call = { ...source, operationId: "op", callId: "c", tool: "write", input: { n: 1 } };
  const expected = structuredClone(call);
  let dispatched;
  const handle = createToolHandler(store, lease, (request) => {
    dispatched = structuredClone(request);
    return { status: "succeeded", output: request.input.n };
  });
  const result = handle(call, new AbortController().signal);
  call.operationId = "other";
  call.input.n = 2;
  assert.equal((await result).output, 1);
  assert.deepEqual(dispatched, expected);
  assert.equal((await store.toolReceipt(lease, "op")).status, "succeeded");
  assert.equal(await store.toolReceipt(lease, "other"), null);
});
