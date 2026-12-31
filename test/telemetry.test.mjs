import assert from "node:assert/strict";
import test from "node:test";
import { createKernelTelemetry } from "../bindings/node/dist/index.mjs";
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
  const { timings } = report;
  const offsets = [timings.preparedMs, timings.processBoundMs, timings.sessionBoundMs,
    timings.inputAcceptedMs, timings.firstDeltaMs, timings.nativeEndedMs, timings.closedMs];
  assert.ok(offsets.every((n, i) => Number.isFinite(n) && n >= (offsets[i - 1] ?? 0)));
  assert.equal(timings.firstTextMs, timings.firstDeltaMs);
  await worker.replay("0");
  await until(() => saved.length === report.events * 2);
  assert.deepEqual(trace.snapshot(), report);
});

test("ACP cancellation before acceptance records binding and close without inventing end or text", async (t) => {
  const trace = createKernelTelemetry({ startedAtMs: performance.now() });
  const hooks = trace.wrap({ commitEvent() {} });
  const { worker, run } = await setup(t, {
    onEvent: (e, w, signal) => hooks.commitEvent(e, signal),
  });
  await run("wait");
  await until(() => trace.snapshot().timings.sessionBoundMs != null);
  await worker.cancel();
  await worker.completion;
  const { outcome, timings, firstDeltaMs, cleanupMs } = trace.snapshot();
  assert.equal(outcome, "cancelled");
  assert.ok(Number.isFinite(timings.closedMs) && timings.closedMs >= timings.sessionBoundMs);
  for (const value of [timings.inputAcceptedMs, timings.firstDeltaMs, timings.firstTextMs,
    timings.nativeEndedMs, firstDeltaMs, cleanupMs]) assert.equal(value, null);
});

test("host offsets use the first committed milestone and preserve legacy intervals", () => {
  const trace = createKernelTelemetry({ startedAtMs: 100 });
  const stream = [
    [102, "execution.prepared", { backend: "dsh" }],
    [104, "runtime.process_bound"],
    [105, "runtime.process_bound"],
    [106, "runtime.session_bound"],
    [108, "run.input_accepted"],
    [109, "run.input_accepted"],
    [110, "tool.input.delta", { text: "private" }],
    [111, "reasoning.delta", { text: "private" }],
    [112, "message.delta", { role: "assistant", text: "private", phase: "commentary" }],
    [113, "message.delta", { role: "assistant", text: " \n" }],
    [114, "message.delta", { role: "assistant", text: "private", phase: "final_answer" }],
    [115, "message.completed", { role: "assistant", text: "private" }],
    [116, "run.native_ended"],
    [117, "run.native_ended"],
    [118, "run.closed", { outcome: "succeeded", cleanup: "confirmed" }],
  ];
  stream.forEach(([at, type, data], i) => {
    const e = event(i + 1, type, data);
    assert.equal(trace.observe(e, at), true);
    assert.equal(trace.observe(e, at + 500), false);
  });
  const report = trace.snapshot();
  assert.deepEqual(report.timings, {
    preparedMs: 2, processBoundMs: 4, sessionBoundMs: 6, inputAcceptedMs: 8,
    firstDeltaMs: 12, firstTextMs: 14, nativeEndedMs: 16, closedMs: 18,
  });
  assert.equal(report.firstDeltaMs, 4);
  assert.equal(report.durationMs, 16);
  assert.equal(report.cleanupMs, 2);
  report.timings.closedMs = 42;
  assert.equal(trace.snapshot().timings.closedMs, 18);
  assert.throws(() => trace.observe(event(16, "run.closed")), /after run.closed/);
});

test("completion-only answers are distinct from tools, session messages and incremental output", () => {
  const trace = createKernelTelemetry({ startedAtMs: 0 });
  const assistant = { role: "assistant", text: "private" };
  trace.observe(event(1, "run.input_accepted"), 0);
  trace.observe({ ...event(2, "message.delta", assistant), scope: "session", runId: null }, 1);
  trace.observe(event(3, "message.delta", { ...assistant, role: "tool" }), 2);
  trace.observe(event(4, "message.delta", { ...assistant, text: { output: "private" } }), 3);
  trace.observe(event(5, "tool.completed", { callId: "private", status: "failed", ...assistant }), 4);
  trace.observe(event(6, "message.completed", { ...assistant, phase: "commentary" }), 5);
  trace.observe(event(7, "message.completed", assistant), 6);
  const { timings, firstDeltaMs } = trace.snapshot();
  assert.equal(timings.inputAcceptedMs, 0);
  assert.equal(timings.firstTextMs, 6);
  assert.equal(timings.firstDeltaMs, null);
  assert.equal(firstDeltaMs, null);
});

test("offline replay never borrows a clock or replaces missing and regressing timestamps", () => {
  for (const startedAtMs of [-1, NaN, Infinity, "0", null])
    assert.throws(() => createKernelTelemetry({ startedAtMs }), TypeError);
  const replay = createKernelTelemetry();
  const delta = { role: "assistant", text: "reply" };
  replay.observe(event(1, "run.input_accepted"), 500);
  replay.observe(event(2, "message.delta", delta), 503);
  assert.equal(replay.snapshot().firstDeltaMs, 3);
  assert.ok(Object.values(replay.snapshot().timings).every((v) => v === null));
  const missing = createKernelTelemetry({ startedAtMs: 20 });
  missing.observe(event(1, "runtime.process_bound"), 25);
  missing.observe(event(2, "runtime.session_bound"), 24);
  missing.observe(event(3, "run.input_accepted"));
  missing.observe(event(4, "run.input_accepted"), 29);
  missing.observe(event(5, "message.delta", delta));
  missing.observe(event(6, "message.delta", delta), 30);
  missing.observe(event(7, "run.closed", { outcome: "interrupted" }), 31);
  const { timings, firstDeltaMs } = missing.snapshot();
  assert.deepEqual(timings, {
    preparedMs: null, processBoundMs: 5, sessionBoundMs: null, inputAcceptedMs: null,
    firstDeltaMs: null, firstTextMs: null, nativeEndedMs: null, closedMs: 11,
  });
  assert.equal(firstDeltaMs, null);
});

test("completion-only tools count once by call ID without timing or invalidating usage", async () => {
  const trace = createKernelTelemetry(config);
  const reply = { status: "succeeded", output: { ok: false, status: "rejected", error: "private" } };
  const hooks = trace.wrap({ commitEvent() {}, invokeTool: () => reply });
  assert.equal(await hooks.invokeTool({}), reply);
  trace.observe(event(1, "tool.started", { callId: "a" }), 10);
  trace.observe(event(2, "tool.completed", { callId: "b", ...reply }), 11);
  trace.observe(event(3, "tool.completed", { callId: "b", ...reply }), 12);
  assert.equal(trace.snapshot().tools.active, 1);
  trace.observe(event(4, "tool.completed", { callId: "a", status: "denied" }), 13);
  trace.observe(event(5, "tool.completed", { callId: "a", status: "denied" }), 14);
  trace.observe(event(6, "tool.completed", { callId: "c", status: "failed" }), 15);
  trace.observe(usage(7, { input: "1", output: "1" }), 16);
  const report = trace.snapshot();
  assert.equal(report.incomplete, false);
  assert.equal(report.cost, "0.0000065");
  assert.equal(report.callbacks.succeeded, 1);
  assert.deepEqual(report.tools, {
    started: 1, active: 0, completed: 3, succeeded: 1, denied: 1, failed: 1,
    cancelled: 0, unknown: 0, timed: 1, totalMs: 3, maxMs: 3,
  });
  assert.doesNotMatch(JSON.stringify(report), /private|rejected/);
  trace.observe(event(8, "tool.completed", { callId: "a", status: "failed" }));
  assert.equal(trace.snapshot().incomplete, true);
  trace.observe(event(9, "tool.completed", { status: "succeeded" }));
  assert.deepEqual(trace.snapshot().tools, report.tools);
});

test("source replay stays idempotent beyond the bounded tool ID window", () => {
  const trace = createKernelTelemetry();
  const result = (seq, callId) => event(seq, "tool.completed", { callId, status: "failed" });
  for (let i = 1; i <= 1025; i++) trace.observe(result(i, String(i)));
  assert.equal(trace.observe(result(1, "1")), false);
  assert.equal(trace.observe(result(1026, "2")), true);
  const { tools, incomplete } = trace.snapshot();
  assert.equal(incomplete, false);
  assert.equal(tools.failed, 1025);
  assert.equal(tools.completed, 1025);
  assert.equal(tools.started, 0);
  assert.equal(tools.timed, 0);
  assert.equal(tools.totalMs, null);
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

test("offline usage binds a run after session metadata and rejects foreign or invalid envelopes", () => {
  const trace = createKernelTelemetry(config);
  const session = (e) => ({ ...e, scope: "session", runId: null });
  const metadata = session(event(1, "session.state_observed", { state: "running" }));
  assert.equal(trace.observe(metadata, 2), true);
  const first = usage(2, { input: "1", output: "2" });
  assert.throws(() => trace.observe({ ...first, sessionId: "elsewhere" }), /lease/);
  assert.throws(() => trace.observe({ ...first, runId: null }));
  assert.throws(() => trace.observe({ ...first, runtimeSequence: "18446744073709551616" }), /sequence/);
  assert.throws(() => trace.observe({ ...first, runtimeSequence: "4", runId: "other" }), /Missing/);
  assert.equal(trace.observe(first, 8), true);
  const before = trace.snapshot();
  const next = usage(3, { input: "999", output: "999" }, { revision: 2 });
  for (const bad of [
    { ...next, runId: "other" }, { ...first, runId: "other" },
    { ...next, scope: "session" }, { ...next, scope: "invalid" },
    session(event(3, "run.closed")), event(3, "session.state_observed"),
  ]) assert.throws(() => trace.observe(bad), /scope/);
  assert.deepEqual(trace.snapshot(), before);
  assert.equal(trace.observe(session(next), 50), true);
  assert.deepEqual(trace.snapshot().usage, before.usage);
  trace.observe(event(4, "run.closed", { outcome: "succeeded", cleanup: "confirmed" }), 12);
  assert.equal(trace.snapshot().durationMs, 4);
  assert.equal(trace.snapshot().events, 4);
  assert.equal(trace.snapshot().through, "4");
});

test("a committed cross-run observation marks telemetry incomplete without contaminating counts", async () => {
  const trace = createKernelTelemetry(config);
  const hooks = trace.wrap({ commitEvent() { return "committed"; } });
  await hooks.commitEvent(usage(1, { input: "1", output: "0" }));
  const wrong = { ...usage(2, { input: "99", output: "8" }, { revision: 2 }), runId: "other" };
  assert.equal(await hooks.commitEvent(wrong), "committed");
  const snapshot = trace.snapshot();
  assert.equal(snapshot.incomplete, true);
  assert.equal(snapshot.through, "1");
  assert.equal(snapshot.usage.counts.input, "1");
  assert.equal(snapshot.costIssue, "incomplete");
});
