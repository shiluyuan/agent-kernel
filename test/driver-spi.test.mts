import assert from "node:assert/strict";
import test from "node:test";
import {
  builtinDrivers,
  builtinHarnesses,
  createCanonicalEventLog,
  createDriverRegistry,
  createHarnessRegistry,
} from "../bindings/node/dist/index.mjs";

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

test("harness registry consumes catalog descriptors and keeps legacy aliases", () => {
  const descriptor = builtinHarnesses.find(entry => entry.harnessId === "bridge-v1");
  const catalog = {
    backends: [{ backend: "bridge-v1", agentRef: "opencode", harness: {
      ...descriptor, harnessId: "opencode",
    } }],
  };
  const registry = createHarnessRegistry({ catalog });
  assert.equal(registry.get("opencode").transport, "bridge-v1");
  assert.equal(registry.supports("opencode", "stream"), true);
  assert.equal(registry.get("bridge-v1"), null);
  assert.equal(registry.snapshot().harnesses.length, 1);
  assert.equal(Object.isFrozen(registry.get("opencode")), true);
});

test("harness descriptors fail closed on missing metadata, duplicates and unknown fields", () => {
  const valid = builtinHarnesses[0];
  for (const descriptor of [
    { ...valid, healthProbe: undefined },
    { ...valid, capabilities: [...valid.capabilities, valid.capabilities[0]] },
    { ...valid, unsafeCommand: "/bin/sh" },
  ]) assert.throws(() => createHarnessRegistry({ harnesses: [descriptor] }), TypeError);
  const accessor = { ...valid };
  Object.defineProperty(accessor, "harnessId", { get: () => "unsafe" });
  assert.throws(() => createHarnessRegistry({ harnesses: [accessor] }), TypeError);
  assert.throws(() => createHarnessRegistry({ harnesses: [valid, valid] }), /Duplicate Harness harnessId/);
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

test("generated policy data cannot be mutated by other clients in the same process", async () => {
  const rules = await import("../bindings/node/dist/protocol.generated.mjs");
  assert.equal(builtinDrivers, rules.drivers);
  assert.throws(() => rules.drivers[0].capabilities.push("unsafe"), TypeError);
  assert.throws(() => { rules.serverLimits.maxWorkers.max = 9999; }, TypeError);
  assert.throws(() => { rules.transitions[0][2] = "closed"; }, TypeError);
  assert.throws(() => rules.sessionKinds.push("run.closed"), TypeError);
  assert.throws(() => rules.closeOutcomes.failed.push("succeeded"), TypeError);
});

test("explicit completion metadata agrees with Rust even without a native end", () => {
  const log = createCanonicalEventLog(source);
  log.record(event(1, "run.input_accepted"));
  for (const data of [
    { outcome: "succeeded", cleanup: "unconfirmed" },
    { outcome: "failed", cleanup: "unconfirmed" },
    { outcome: "invalid" }, { outcome: ["failed"] }, { cleanup: "invalid" },
  ]) assert.throws(() => log.record(event(2, "run.closed", data)), /outcome_conflict/);
  assert.equal(log.snapshot().through, "1");
  assert.ok(log.record(event(2, "run.closed", { outcome: "interrupted", cleanup: "unconfirmed" })).accepted);
});

test("driver declarations use the generated host inventory independently of deployment", () => {
  assert.deepEqual(createDriverRegistry().list(), builtinDrivers);
  const custom = {
    backend: "acp-v2", resume: "replay", sessionStrategy: "shared",
    capabilities: ["resume", "stream", "callback-tools"],
  };
  const registry = createDriverRegistry({ drivers: [custom] });
  const driver = registry.get("acp-v2");
  assert.deepEqual(driver, { ...custom, version: 1 });
  assert.deepEqual(Object.keys(driver), ["backend", "version", "sessionStrategy", "resume", "capabilities"]);
  assert.equal(createCanonicalEventLog(source, { driver: custom }).snapshot().driverVersion, 1);
  custom.capabilities.length = 0;
  assert.equal(registry.supports("acp-v2", "resume"), true);
  for (const entry of [registry.list(), driver, driver.capabilities])
    assert.equal(Object.isFrozen(entry), true);
  assert.equal(createCanonicalEventLog(source, {
    driver: { ...custom, version: Number.MAX_SAFE_INTEGER },
  }).snapshot().driverVersion, Number.MAX_SAFE_INTEGER);
});

test("registry and canonical log share fail-closed descriptor validation", () => {
  const valid = builtinDrivers[0];
  for (const [override, message] of [
    [{ command: "/never" }, "Unknown driver field command"],
    [{ backend: " " }, "Invalid driver backend"],
    [{ backend: "other" }, "Unsupported driver backend"],
    [{ version: null }, "Invalid driver version"],
    [{ version: 0 }, "Invalid driver version"],
    [{ version: 1.5 }, "Invalid driver version"],
    [{ version: Number.MAX_SAFE_INTEGER + 1 }, "Invalid driver version"],
    [{ sessionStrategy: "invalid" }, "Unsupported session strategy"],
    [{ resume: "other" }, "Unsupported driver resume mode"],
    [{ capabilities: undefined }, "Invalid driver capabilities"],
    [{ capabilities: Array(1) }, "Invalid driver capabilities"],
    [{ capabilities: Array(33).fill("stream") }, "Invalid driver capabilities"],
    [{ capabilities: ["🚀".repeat(33)] }, "Invalid driver capabilities"],
    [{ capabilities: ["stream", "stream"] }, "Duplicate driver capabilities"],
    [{ capabilities: ["custom"] }, "Unsupported driver capability"],
    [{ capabilities: [{ slot: 0, units: 6 }] }, "Invalid driver capabilities"],
  ]) {
    const driver = { ...valid, ...override };
    for (const invoke of [
      () => createDriverRegistry({ drivers: [driver] }),
      () => createCanonicalEventLog(source, { driver }),
    ]) assert.throws(invoke, { name: "TypeError", message });
  }
  assert.throws(() => createDriverRegistry({ drivers: [valid, valid] }), /Duplicate driver backend/);
  assert.throws(() => createDriverRegistry({ drivers: [...builtinDrivers, valid] }), /Invalid driver registry/);
  assert.throws(() => createDriverRegistry({ drivers: [null] }), /Invalid driver definition/);
  let reads = 0;
  const driver = { ...valid, get backend() { reads++; return "codex"; } };
  assert.throws(() => createDriverRegistry({ drivers: [driver] }), TypeError);
  assert.equal(reads, 0);
});
