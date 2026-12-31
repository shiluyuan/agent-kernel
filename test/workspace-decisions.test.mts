import test from "node:test";
import assert from "node:assert/strict";
import { resolveDecision } from "../bindings/host/dist/decisions.mjs";
import { validateDecision, validateTurn } from "../bindings/host/dist/workspace-validation.mjs";

const input = { runId: "run", requestId: "request", optionId: "allow", clientRequestId: "client" };
const approval = { type: "approval.requested", runId: "run",
  data: { requestId: "request", options: [{ id: "allow" }] } };

test("both admission and dispatch require the same live, published option", async () => {
  const task = { started: true, controls: new Map(), offers: new Map([["request", approval]]) };
  const queued = { ...input, type: "approve" };
  validateDecision(queued, [approval]);
  assert.throws(() => validateDecision({ ...queued, runId: "stale" }, [approval]), { code: "STALE_LEASE" });
  assert.throws(() => validateDecision({ ...queued, optionId: "hidden" }, [approval]), { code: "DENIED" });
  await assert.rejects(resolveDecision(task, { ...input, optionId: "hidden" }), { code: "DENIED" });
  task.offers.clear();
  await assert.rejects(resolveDecision(task, input), { code: "DENIED" });
  assert.equal(task.controls.size, 0);
});

test("lost approval receipts stay pinned across synchronous errors and reentrant retries", async () => {
  let calls = 0, replay;
  const task = {
    started: true, controls: new Map(), offers: new Map([["request", structuredClone(approval)]]),
    client: { resolveApproval() {
      calls++;
      replay = resolveDecision(task, input);
      throw Error("lost receipt");
    } },
  };
  const pending = resolveDecision(task, input);
  await Promise.all([pending, replay].map(p => assert.rejects(p, /lost receipt/)));
  await assert.rejects(resolveDecision(task, { ...input, clientRequestId: "new" }), { code: "BUSY" });
  task.offers.clear();
  await assert.rejects(resolveDecision(task, input), /lost receipt/);
  await assert.rejects(resolveDecision(task, { ...input, optionId: "deny" }), { code: "CONFLICT" });
  assert.equal(calls, 1);
});

test("a pinned request needs a revision, and resumed turns cannot change model or memory", () => {
  const base = { text: "continue", clientRequestId: "c" };
  assert.throws(() => validateTurn({ ...base, required: ["pinnedConfig"] }), { code: "CONFLICT" });
  for (const mix of [{ modelId: "m" }, { useMemory: false }, { mode: "queue" }])
    assert.throws(() => validateTurn({ ...base, resumeRunId: "r", ...mix }), { code: "UNSUPPORTED" });
  const file = { resourceId: "f", version: "1" };
  validateTurn({ ...base, text: "", references: [file] });
  assert.throws(() => validateTurn({ ...base, references: [file, { version: "1", resourceId: "f" }] }),
    { code: "INVALID_INPUT" });
});
