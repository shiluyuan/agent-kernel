import assert from "node:assert/strict";
import test from "node:test";
import {
  builtinDrivers,
  createCanonicalEventLog,
  createDriverRegistry,
} from "../bindings/node/index.mjs";

const source = {
  sessionId: "session-1",
  runId: "run-1",
  executionId: "execution-1",
  epoch: "epoch-1",
};
function event(runtimeSequence, type, data = {}) {
  return {
    eventVersion: 1,
    ...source,
    runtimeSequence: String(runtimeSequence),
    scope: "run",
    type,
    data,
  };
}

test("driver registry describes harness lifecycle without exposing launch details", () => {
  const registry = createDriverRegistry();
  assert.equal(registry.get("codex").sessionStrategy, "shared");
  assert.equal(registry.get("claude").sessionStrategy, "session");
  assert.equal(registry.get("dsh").resume, "native");
  assert.equal(registry.supports("codex", "approval"), true);
  assert.equal(registry.get("missing"), null);
  assert.equal(Object.keys(registry.snapshot().drivers[0]).includes("command"), false);
  assert.equal(builtinDrivers.length, 6);
});

test("canonical event log enforces ordered replay and approval pairing", () => {
  const log = createCanonicalEventLog(source, {
    driver: {
      backend: "codex",
      sessionStrategy: "shared",
      resume: "native",
      capabilities: ["stream"],
    },
  });
  assert.equal(log.record(event(1, "run.input_accepted")).through, "1");
  assert.equal(
    log.record(
      event(2, "approval.requested", { requestId: "approval-1", prompt: "secret" }),
    ).accepted,
    true,
  );
  assert.deepEqual(log.snapshot().pendingApprovals, ["approval-1"]);
  assert.equal(
    log.record(
      event(2, "approval.requested", { requestId: "approval-1", prompt: "secret" }),
    ).duplicate,
    true,
  );
  assert.equal(
    log.record(
      event(3, "approval.resolved", { requestId: "approval-1", optionId: "allow" }),
    ).accepted,
    true,
  );
  assert.equal(log.record(event(4, "run.native_ended")).accepted, true);
  assert.equal(log.record(event(5, "run.closed")).accepted, true);
  assert.equal(log.snapshot().state, "closed");
  assert.throws(() => log.record(event(6, "diagnostic")), /after_close/);
});

test("canonical event log rejects gaps, conflicting replay and invalid approval transitions", () => {
  const log = createCanonicalEventLog(source);
  assert.throws(() => log.record(event(2, "run.input_accepted")), /gap/);
  assert.equal(log.record(event(1, "run.input_accepted")).accepted, true);
  assert.throws(
    () => log.record(event(1, "run.input_accepted", { changed: true })),
    /runtime_event_conflict/,
  );
  assert.throws(
    () => log.record(event(2, "approval.resolved", { requestId: "missing" })),
    /missing/,
  );
  assert.equal(log.requestCancel("turn").scope, "turn");
  assert.throws(() => log.requestCancel("run"), /cancellation scope/);
});

test("early termination is allowed only for non-success outcomes, with no synthetic acceptance", () => {
  for (const outcome of ["failed", "interrupted", "cancelled"]) {
    const log = createCanonicalEventLog(source);
    const end = event(1, "run.closed", { outcome, cleanup: "confirmed" });
    assert.equal(log.record(end).accepted, true);
    assert.equal(log.record(end).duplicate, true);
    assert.equal(log.snapshot().state, "closed");
  }
  const log = createCanonicalEventLog(source);
  for (const data of [{}, { outcome: "succeeded" }, { outcome: "invalid" }])
    assert.throws(() => log.record(event(1, "run.closed", data)), /close_before_input/);
  assert.throws(() => log.record(event(1, "run.native_ended")), /native_end_before_input/);
  for (const key of ["epoch", "executionId"])
    assert.throws(
      () => log.record({ ...event(1, "run.input_accepted"), [key]: "stale" }),
      /scope/,
    );
  log.record(event(1, "run.input_accepted"));
  assert.throws(() => log.record(event(2, "run.input_accepted")), /invalid_transition/);
  assert.equal(log.snapshot().through, "1");
});

test("a failed native result cannot become a success, and closed approvals are never actionable", () => {
  const log = createCanonicalEventLog(source);
  log.record(event(1, "run.input_accepted"));
  log.record(event(2, "approval.requested", { requestId: "q" }));
  log.record(event(3, "run.native_ended", { outcome: "failed" }));
  assert.throws(
    () =>
      log.record(event(4, "run.closed", { outcome: "succeeded", cleanup: "confirmed" })),
    /outcome_conflict/,
  );
  log.record(event(4, "run.closed", { outcome: "interrupted", cleanup: "unconfirmed" }));
  assert.deepEqual(log.snapshot().pendingApprovals, []);
});
