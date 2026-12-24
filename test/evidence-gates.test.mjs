import assert from "node:assert/strict";
import test from "node:test";
import {
  assertEvidenceGate,
  evaluateEvidenceGate,
  normalizeEvidence,
} from "../bindings/node/evidence-gates.mjs";

const evidence = (id, status) => ({
  schemaVersion: 1,
  id,
  kind: "test",
  status,
  summary: `${id} result`,
  source: "ci",
  recordedAtMs: 1,
});

test("evidence gate reports missing, pending and failed records", () => {
  const result = evaluateEvidenceGate(
    { schemaVersion: 1, id: "quality", requiredEvidence: ["tests", "review", "security"] },
    { tests: evidence("tests", "passed"), review: evidence("review", "pending"), security: evidence("security", "failed") },
  );
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.pending, ["review"]);
  assert.deepEqual(result.failed, ["security"]);
  assert.equal(result.passed, false);
});

test("evidence gate passes only when all records pass", () => {
  const gate = { schemaVersion: 1, id: "deliver", requiredEvidence: ["tests", "review"] };
  const records = new Map([["tests", evidence("tests", "passed")], ["review", evidence("review", "passed")]]);
  assert.equal(assertEvidenceGate(gate, records).passed, true);
});

test("evidence records are strict and bounded", () => {
  assert.throws(() => normalizeEvidence({ ...evidence("x", "passed"), details: "x".repeat(64 * 1024) }), /64 KiB/);
  assert.throws(() => normalizeEvidence({ ...evidence("x", "passed"), status: "done" }), /schema, kind or status/);
  assert.throws(() => evaluateEvidenceGate(
    { schemaVersion: 1, id: "q", requiredEvidence: ["tests", "tests"] },
    {},
  ), /Duplicate evidence/);
});

