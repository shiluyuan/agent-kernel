import assert from "node:assert/strict";
import test from "node:test";
import { createKernelTelemetry } from "../bindings/node/telemetry.mjs";
import { setup, until } from "./support/worker.mjs";

const price = {
  model: "fixture", version: "v1", currency: "USD",
  perMillion: { input: "1.5", output: "5" },
};
const config = { model: "fixture", price };
const event = (seq, type, data = {}) => ({
  eventVersion: 1, executionId: "private", epoch: "private", sessionId: "private",
  runId: "private", scope: "run", runtimeSequence: String(seq), type, data,
});
const usage = (seq, counts, extra) => event(seq, "usage.observed", {
  observationId: "private", revision: 1, scope: "run", mode: "snapshot", counts, ...extra,
});

test("codex worker commits replays without repeating metrics or callback effects", async (t) => {
  const trace = createKernelTelemetry({ ...config, sessionBaseline: { input: "0", output: "0" } });
  const saved = [];
  const hooks = trace.wrap({
    commitEvent: (e) => saved.push(e),
    invokeTool: () => ({ status: "succeeded", output: "OK" }),
  });
  const { worker, run } = await setup(t, {
    onEvent: (e, w, signal) => hooks.commitEvent(e, signal),
    invokeTool: hooks.invokeTool,
  });
  await run("callback", { backend: "codex", tools: [{ name: "lookup", transport: "callback" }] });
  await worker.completion;
  const report = trace.snapshot();
  assert.equal(report.outcome, "succeeded");
  assert.equal(report.cleanup, "confirmed");
  assert.equal(report.backend, "codex");
  assert.equal(report.incomplete, false);
  assert.equal(report.events, saved.length);
  assert.equal(report.callbacks.succeeded, 1);
  assert.equal(report.callbacks.timed, 1);
  assert.equal(report.cost, "0.000085");
  assert.equal(report.usage.counts.input, "40");
  assert.equal(report.usage.counts.cacheRead, null);
  assert.ok(Number.isFinite(report.firstDeltaMs));
  await worker.replay("0");
  await until(() => saved.length === report.events * 2);
  assert.deepEqual(trace.snapshot(), report);
});

test("event projection retains no raw diagnostics and isolates mutable snapshots", () => {
  const trace = createKernelTelemetry();
  [
    ["execution.prepared", { backend: "private" }],
    ["run.input_accepted"],
    ["message.delta", { role: "user", text: "private" }],
    ["message.delta", { role: "assistant", text: "" }],
    ["message.delta", { role: "assistant", text: "private" }],
    ["tool.started", { callId: "private", input: "private" }],
    ["diagnostic", { severity: "error", code: "private", message: "private" }],
    ["tool.completed", { callId: "private", status: "failed", error: "private" }],
    ["tool.started", { callId: "private2" }],
    ["run.native_ended"],
    ["run.closed", { outcome: "interrupted", cleanup: "unconfirmed", reason: "private" }],
  ].forEach(([type, data], i) => trace.observe(event(i + 1, type, data), i));
  const result = trace.snapshot();
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.equal(result.firstDeltaMs, 3);
  assert.equal(result.cleanupMs, 1);
  assert.equal(result.durationMs, 10);
  assert.equal(result.tools.totalMs, 2);
  assert.equal(result.tools.unknown, 1);
  assert.equal(result.tools.active, 0);
  assert.equal(result.tools.failed, 1);
  assert.equal(result.diagnostics.error, 1);
  result.tools.failed = 0;
  assert.equal(trace.snapshot().tools.failed, 1);
  assert.throws(() => trace.observe({ ...event(1, "diagnostic"), epoch: "foreign" }), /lease/);
  assert.throws(() => trace.observe(event(13, "diagnostic")), /Missing/);
  assert.equal(trace.observe(event(11, "run.closed")), false);
});

test("durable failure propagates, malformed telemetry never blocks a commit", async () => {
  const trace = createKernelTelemetry();
  const fail = Error("private");
  const hooks = trace.wrap({ commitEvent: () => { throw fail; } });
  await assert.rejects(hooks.commitEvent(event(1, "diagnostic")), (e) => e === fail);
  assert.equal(trace.snapshot().events, 0);
  assert.equal(trace.snapshot().commitFailures, 1);
  const retry = trace.wrap({ commitEvent: () => "ok" });
  assert.equal(await retry.commitEvent(event(2, "diagnostic")), "ok");
  assert.equal(trace.snapshot().incomplete, true);
  assert.equal(trace.snapshot().costIssue, "incomplete");
});

test("explicit model spans count failures, aborted host calls settle once as unknown", async () => {
  const trace = createKernelTelemetry();
  const controller = new AbortController();
  const delayed = Promise.withResolvers();
  const hooks = trace.wrap({ commitEvent() {}, invokeTool: () => delayed.promise });
  const pending = hooks.invokeTool({}, controller.signal);
  assert.equal(trace.snapshot().callbacks.active, 1);
  controller.abort();
  assert.equal(trace.snapshot().callbacks.unknown, 1);
  delayed.resolve({ status: "succeeded" });
  await pending;
  assert.equal(trace.snapshot().callbacks.completed, 1);
  assert.equal(await trace.measureModel(async () => 42), 42);
  await assert.rejects(trace.measureModel(() => { throw Error("private"); }), /private/);
  const { models } = trace.snapshot();
  assert.deepEqual([models.succeeded, models.failed, models.timed], [1, 1, 2]);
  assert.ok(models.totalMs >= models.maxMs);
});

test("usage revisions replace earlier data, preserve zero and exact integer precision", () => {
  const trace = createKernelTelemetry(config);
  trace.observe(usage(1, { input: "0" }));
  assert.equal(trace.snapshot().costIssue, "missing_count");
  trace.observe(usage(2, { input: "0", output: "0" }, { revision: 2 }));
  assert.equal(trace.snapshot().cost, "0");
  trace.observe(usage(3, { input: "100", output: "5" }));
  assert.equal(trace.snapshot().cost, "0");
  trace.observe(usage(4, { input: "9007199254740993", output: "0" }, { observationId: "b" }));
  assert.equal(trace.snapshot().cost, "13510798882.1114895");
  assert.equal(trace.snapshot().durationMs, null);
});

test("delta aggregation refuses mixed units, missing prices or mixed models", () => {
  const trace = createKernelTelemetry(config);
  const counts = { input: "1", output: "1" };
  const delta = { mode: "delta", scope: "request" };
  trace.observe(usage(1, counts, delta));
  trace.observe(usage(2, counts, { ...delta, observationId: "b" }));
  assert.equal(trace.snapshot().cost, "0.000013");
  trace.observe(usage(3, counts, { ...delta, observationId: "c", model: "other" }));
  assert.equal(trace.snapshot().costIssue, "unmatched_model");
  trace.observe(usage(4, counts, { observationId: "d" }));
  assert.equal(trace.snapshot().costIssue, "mixed_usage");
  const free = createKernelTelemetry();
  free.observe(usage(1, counts));
  assert.equal(free.snapshot().costIssue, "missing_price");
  assert.throws(() => createKernelTelemetry({ price: { ...price, version: "" } }), TypeError);
});

test("session cumulative billing requires a fixed baseline and stops after a counter reset", () => {
  const cumulative = { scope: "session", mode: "cumulative" };
  const first = usage(1, { input: "101", output: "20" }, cumulative);
  const missing = createKernelTelemetry(config);
  missing.observe(first);
  assert.equal(missing.snapshot().costIssue, "missing_baseline");
  const trace = createKernelTelemetry({ ...config, sessionBaseline: { input: "100", output: "20" } });
  trace.observe(first);
  assert.equal(trace.snapshot().cost, "0.0000015");
  trace.observe(usage(2, { input: "100", output: "20" }, { ...cumulative, revision: 2 }));
  assert.equal(trace.snapshot().costIssue, "counter_reset");
  assert.equal(trace.snapshot().cost, null);
});

test("tool reply accessors are not evaluated and errors reach the client unchanged", async () => {
  const trace = createKernelTelemetry();
  const fail = Error("private");
  let reads = 0;
  const reply = { get status() { reads++; throw fail; } };
  const hooks = trace.wrap({
    commitEvent() {},
    invokeTool(request) {
      if (request.reject) throw fail;
      return reply;
    },
  });
  assert.equal(await hooks.invokeTool({}), reply);
  assert.equal(reads, 0);
  await assert.rejects(hooks.invokeTool({ reject: true }), (e) => e === fail);
  const { callbacks } = trace.snapshot();
  assert.deepEqual([callbacks.failed, callbacks.unknown, callbacks.active], [1, 1, 0]);
});

test("unknown fields, invalid counters and observation overflow never masquerade as zero", () => {
  const trace = createKernelTelemetry(config);
  for (let n = 1; n <= 1025; n++) {
    trace.observe(usage(n, { input: "1", output: "1" }, { mode: "delta", observationId: String(n) }));
  }
  assert.equal(trace.snapshot().costIssue, "observation_limit");
  assert.equal(trace.snapshot().usage.observations, 1024);
  assert.equal(trace.snapshot().cost, null);
  const invalid = createKernelTelemetry(config);
  invalid.observe(usage(1, { input: "100.1", output: "0" }));
  assert.equal(invalid.snapshot().costIssue, "invalid_usage");
  assert.throws(() => createKernelTelemetry({
    price: { ...price, perMillion: { input: "1", output: "0", other: "0" } },
  }), TypeError);
});

test("explicit price options are pinned and per-million fractions remain exact", () => {
  const perMillion = { input: "0.000000000001", output: "0", cacheRead: "1" };
  const trace = createKernelTelemetry({ ...config, price: { ...price, perMillion } });
  perMillion.input = "10";
  trace.observe(usage(1, { input: "1", output: "0" }));
  assert.equal(trace.snapshot().costIssue, "missing_count");
  trace.observe(usage(2, { input: "1", output: "0", cacheRead: "0" }, { revision: 2 }));
  assert.equal(trace.snapshot().cost, "0.000000000000000001");
});
