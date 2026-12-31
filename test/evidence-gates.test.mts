import assert from "node:assert/strict";
import test from "node:test";
import {
  assertEvidenceGate,
  evaluateEvidenceGate,
  normalizeEvidence,
} from "../bindings/node/dist/evidence-gates.mjs";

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


test("portable evidence uses Rust UTF-8 byte limits, control checks and status buckets", () => {
  const record = evidence("test", "unknown");
  const gate = { schemaVersion: 1, id: "ship", requiredEvidence: ["test"] };
  assert.deepEqual(evaluateEvidenceGate(gate, { test: record }).pending, ["test"]);
  assert.throws(() => evaluateEvidenceGate(gate, { test: evidence("other", "passed") }), /map key/);
  assert.equal(normalizeEvidence({ ...record, id: "验".repeat(85) }).id.length, 85);
  for (const id of ["验".repeat(86), "T\u007f", "T\u0085"])
    assert.throws(() => normalizeEvidence({ ...record, id }), /evidence.id/);
  for (const status of ["__proto__", "constructor", ["passed"]])
    assert.throws(() => normalizeEvidence({ ...record, status }), /kind or status/);
});

test("invalid envelopes never serialize details and input map changes cannot add records mid-evaluation", () => {
  let reads = 0;
  const records = new Map();
  const row = {
    ...evidence("first", "passed"),
    details: { toJSON() {
      reads++;
      records.set("added", evidence("added", "passed"));
      return "valid";
    } },
  };
  assert.throws(() => normalizeEvidence({ ...row, status: "invalid" }), /kind or status/);
  assert.equal(reads, 0);
  records.set("first", row);
  const gate = { schemaVersion: 1, id: "review", requiredEvidence: ["first", "added"] };
  assert.deepEqual(evaluateEvidenceGate(gate, records).missing, ["added"]);
  assert.equal(reads, 1);
});
