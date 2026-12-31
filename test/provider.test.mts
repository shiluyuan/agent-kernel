import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyProviderFailure as classify,
  createProviderCircuit,
} from "../bindings/node/dist/index.mjs";

test("unambiguous HTTP failures never inspect diagnostic bodies", () => {
  const body = { get response() { throw new Error("unexpected access"); } };
  for (const [status, failure] of [[401, "AUTH"], [402, "QUOTA"], [403, "AUTH"], [404, "UNKNOWN_MODEL"]]) {
    assert.equal(classify(status, body), failure);
  }
});

test("quota, auth and context errors do not trigger a transient fallback", () => {
  for (const [status, code, expected] of [
    [429, "insufficient_quota", "QUOTA"],
    [429, "rate_limit_exceeded", "RATE_LIMIT"],
    [429, "custom", "UNCLASSIFIED_LIMIT"],
    [503, "billing_hard_limit_reached", "QUOTA"],
    [402, "", "QUOTA"],
    [401, "rate_limit", "AUTH"],
    [403, "", "AUTH"],
    [404, "", "UNKNOWN_MODEL"],
    [422, "context_length_exceeded", "CONTEXT_WINDOW_EXCEEDED"],
    [500, "", "SERVER"],
    [504, "", "TIMEOUT"],
    [0, "permission_error", "AUTH"],
  ]) {
    assert.equal(classify(status, { error: { code } }), expected);
  }
  assert.equal(
    classify(429, {
      error: { type: "rate_limit", message: "You exceeded your current quota" },
    }),
    "QUOTA",
  );
  assert.equal(
    classify(0, { response: { error: { code: "insufficient_quota" } } }),
    "QUOTA",
  );
  assert.equal(classify(0, { error: { message: "账户额度已用完" } }), "QUOTA");
  assert.equal(classify(429), "UNCLASSIFIED_LIMIT");
});
test("shares cooldown without replaying work and admits only one live recovery attempt", () => {
  let t = 0;
  const c = createProviderCircuit({ now: () => t });
  const older = c.admit(),
    denied = c.admit();
  denied.finish("RATE_LIMIT", "12");
  older.finish("completed");
  older.finish("completed");
  assert.deepEqual(c.admit(), { allowed: false, failure: "RATE_LIMIT" });
  t = 11999;
  assert.equal(c.snapshot().state, "open");
  t++;
  assert.equal(c.snapshot().state, "half-open");
  const probe = c.admit();
  assert.equal(probe.allowed, true);
  assert.equal(c.admit().allowed, false);
  probe.finish("cancelled");
  const next = c.admit();
  next.finish("SERVER");
  assert.equal(c.snapshot().retryAt, new Date(16000).toISOString());
  t = 16000;
  c.admit().finish("completed");
  assert.deepEqual(c.snapshot(), {
    state: "closed",
    retryAt: null,
    lastFailure: null,
    consecutiveFailures: 0,
    inFlight: 0,
    completed: 2,
    failed: 2,
    blocked: 2,
    meanMs: 0,
  });
});
test("caps Retry-After and keeps independent circuits for different provider configurations", () => {
  let time = Date.UTC(2026, 0, 1);
  const c = createProviderCircuit({ now: () => time });
  for (const failure of ["SERVER", "TRANSPORT", "TIMEOUT"])
    c.admit().finish(failure);
  assert.equal(c.snapshot().state, "open");
  time += 2000;
  c.admit().finish("RATE_LIMIT", new Date(time + 30000).toUTCString());
  assert.equal(c.snapshot().retryAt, new Date(time + 30000).toISOString());
  time += 30000;
  c.admit().finish("QUOTA", "3600");
  assert.equal(c.snapshot().retryAt, new Date(time + 300000).toISOString());
  assert.equal(c.admit().failure, "QUOTA");
  assert.equal(createProviderCircuit().snapshot().state, "closed");
});
test("late billing denial overrides a recoverable cause and never leaks raw diagnostics", () => {
  const c = createProviderCircuit();
  const a = c.admit(),
    b = c.admit();
  a.finish("RATE_LIMIT");
  b.finish("QUOTA");
  assert.equal(c.admit().failure, "QUOTA");
  const d = createProviderCircuit();
  d.admit().finish("unsafe diagnostic");
  assert.equal(d.snapshot().lastFailure, "INVALID_REQUEST");
});

test("late hard errors fence a concurrent probe and timestamps remain precise beyond u32", () => {
  let now = 2 ** 40;
  const c = createProviderCircuit({ now: () => now });
  const late = c.admit();
  c.admit().finish("RATE_LIMIT");
  now += 2000;
  const probe = c.admit();
  late.finish("QUOTA", "600");
  probe.finish("completed");
  probe.finish("AUTH");
  assert.equal(c.snapshot().lastFailure, "QUOTA");
  assert.equal(c.snapshot().retryAt, new Date(now + 300000).toISOString());
  assert.equal(c.snapshot().completed, 1);
  assert.equal(c.snapshot().inFlight, 0);
});

test("all public failure codes round trip across the Rust policy boundary", () => {
  for (const code of ["AUTH", "QUOTA", "UNKNOWN_MODEL", "CONTEXT_WINDOW_EXCEEDED", "RATE_LIMIT",
      "UNCLASSIFIED_LIMIT", "TIMEOUT", "SERVER", "TRANSPORT", "INVALID_REQUEST"]) {
    const c = createProviderCircuit();
    c.admit().finish(code);
    assert.equal(c.snapshot().lastFailure, code);
  }
});

test("fractional clocks do not open the probe early and cancellation never consults the clock", () => {
  let time = 100.9;
  const circuit = createProviderCircuit({ now: () => {
    assert.notEqual(time, null, "unexpected clock read");
    return time;
  } });
  const success = circuit.admit();
  time = 101.1;
  success.finish("completed");
  assert.equal(circuit.snapshot().meanMs, 0);
  time = 102.9;
  circuit.admit().finish("RATE_LIMIT");
  time = 2102.1;
  assert.equal(circuit.admit().allowed, false);
  time = 2102.9;
  const probe = circuit.admit();
  time = null;
  probe.finish("cancelled");
  probe.finish("completed");
  success.finish("SERVER");
  time = 2103;
  assert.equal(circuit.snapshot().inFlight, 0);
  assert.equal(circuit.admit().allowed, true);
});
