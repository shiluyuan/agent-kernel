import assert from "node:assert/strict";
import test from "node:test";
import { createKernelTelemetry } from "../bindings/node/dist/index.mjs";
import { setup, until } from "./support/worker.mjs";

const start = (toolCallId, data = {}) => ({
  sessionUpdate: "tool_call", toolCallId, name: "read_file",
  title: "Reading", status: "in_progress", ...data,
});
const patch = (toolCallId, data) => ({
  sessionUpdate: "tool_call_update", toolCallId, ...data,
});
const finish = (id, data = {}) => patch(id, { status: "completed", ...data });
const ofType = (events, type) =>
  events.filter((e) => e.type === type).map((e) => e.data);

async function project(t, frames, result = {}, outcome = "succeeded") {
  const { events, worker, run } = await setup(t, { peerArgs: ["frames"] });
  await run(JSON.stringify({ frames, result }));
  const closed = await worker.completion;
  assert.equal(closed.data.outcome, outcome);
  assert.equal(closed.data.cleanup, "confirmed");
  const live = structuredClone(events);
  await worker.replay("0");
  await until(() => events.length === live.length * 2);
  assert.deepEqual(events.slice(live.length), live);
  return live;
}

test("ACP keeps programmatic identity and separates live titles from ready input", async (t) => {
  const rawInput = { path: "note.md" };
  const events = await project(t, [
    start("a", { rawInput }), start("b"),
    patch("a", { title: "Read note.md", status: "in_progress", rawInput }),
    patch("b", { rawInput: { path: "late-private" } }),
    patch("a", { rawInput: { path: "revised-private" } }),
    patch("a", { rawInput: null }),
    finish("b", { title: "Read other file" }), finish("a"),
  ]);
  assert.deepEqual(ofType(events, "tool.input.ready"), [
    { callId: "a", name: "read_file", input: rawInput },
  ]);
  for (const type of ["tool.started", "tool.completed"]) {
    const tools = ofType(events, type);
    assert.deepEqual(tools.map((e) => e.callId).sort(), ["a", "b"]);
    assert.ok(tools.every((e) => e.name === "read_file"));
  }
  assert.deepEqual(ofType(events, "tool.progress").slice(-2), [
    { callId: "a", message: "Read note.md" },
    { callId: "b", message: "Read other file" },
  ]);
  assert.deepEqual(ofType(events, "diagnostic").map((d) => d.code),
    ["acp_late_tool_input", "acp_late_tool_input"]);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test("ACP seals pending parameters at approval even before the first input frame", async (t) => {
  const { events, worker, run } = await setup(t, { peerArgs: ["approval-first"] });
  await run("approve");
  await until(() => ofType(events, "approval.requested").length === 1);
  const [request] = ofType(events, "approval.requested");
  await worker.resolveApproval(request.requestId, "allow");
  assert.equal((await worker.completion).data.outcome, "succeeded");
  assert.deepEqual(ofType(events, "tool.input.ready"), []);
  assert.equal(ofType(events, "approval.resolved").length, 1);
  assert.equal(ofType(events, "tool.completed")[0].output, "allow");
  assert.equal(ofType(events, "diagnostic")[0].code, "acp_late_tool_input");
  assert.doesNotMatch(JSON.stringify(events), /late-private/);
});

test("ACP fallback name stays fixed and late names are checked independently", async (t) => {
  const events = await project(t, [
    start("old", { name: null }), patch("old", { name: "reader", title: "Opening" }),
    finish("old", { name: "reader", title: "Opened" }),
    start("pending", { name: null, status: "pending" }),
    patch("pending", { name: "reader", status: "in_progress" }), finish("pending"),
  ]);
  for (const type of ["tool.started", "tool.completed"])
    assert.deepEqual(ofType(events, type).map((e) => e.name), ["Reading", "reader"]);
  assert.deepEqual(ofType(events, "diagnostic"), []);
});

test("ACP sparse frames retain non-null raw output or the latest structured content", async (t) => {
  const content = [{ type: "content", content: { type: "text", text: "result" } }];
  const events = await project(t, [
    start("a", { rawOutput: "early" }),
    start("b"), patch("b", { content }),
    start("c"), patch("c", { rawOutput: { ok: true } }),
    finish("b", { content: null }), finish("c", { rawOutput: null }), finish("a"),
    start("d", { rawOutput: 1 }), patch("d", { rawOutput: false }),
    finish("d", { content }),
  ]);
  assert.deepEqual(ofType(events, "tool.completed").map((e) => e.output),
    [content, { ok: true }, "early", false]);
});

test("ACP rejects conflicting identity and result without replaying a terminal or diff", async (t) => {
  const content = [{ type: "diff", path: "/work/note", newText: "changed" }];
  const events = await project(t, [
    start("x"),
    finish("x", { name: "write_file", rawOutput: "private", content }),
    finish("x", { rawOutput: "published", content }),
    finish("x", { rawOutput: "published", content }),
    finish("x"), finish("x", { rawOutput: "private" }),
    patch("x", { status: "failed" }),
  ]);
  assert.deepEqual(ofType(events, "tool.completed"), [
    { callId: "x", name: "read_file", status: "succeeded", output: "published" },
  ]);
  assert.equal(ofType(events, "diff.updated").length, 1);
  assert.deepEqual(ofType(events, "diagnostic").map((e) => e.code), [
    "acp_tool_identity_conflict", "acp_tool_terminal_conflict", "acp_tool_terminal_conflict",
  ]);
  assert.doesNotMatch(JSON.stringify(events), /private|write_file/);
});

test("ACP full catalog replacement explicitly removes absent model and mode lists", async (t) => {
  const model = {
    id: "agent_model", category: "model", type: "select", name: "Model",
    currentValue: "fast", options: [{ value: "fast", name: "Fast" }],
  };
  const events = await project(t, [
    { sessionUpdate: "config_option_update", configOptions: [model] },
    { sessionUpdate: "config_option_update", configOptions: [] },
  ]);
  assert.deepEqual(ofType(events, "run.options").slice(-2), [
    { modes: [], models: [{ id: "fast", label: "Fast" }], currentModelId: "fast" },
    { models: [], modes: [] },
  ]);
});

test("ACP session context and cost never become billable turn counts", async (t) => {
  const events = await project(t, [
    { sessionUpdate: "usage_update", size: 128000, used: 9000, cost: { amount: 0.02, currency: "USD" } },
    { sessionUpdate: "usage_update", size: 128000, used: 5000 },
  ]);
  const context = ofType(events, "usage.observed");
  assert.deepEqual(context, ["9000", "5000"].map((contextUsed, i) => ({
    observationId: "acp-context", revision: i + 1, scope: "session", mode: "snapshot",
    counts: { contextUsed, contextLimit: "128000" },
  })));
  const costs = ofType(events, "diagnostic").filter((d) => d.code === "acp_session_cost");
  assert.equal(costs.length, 1);
  assert.match(costs[0].message, /0\.02 USD/);
  const telemetry = createKernelTelemetry();
  events.forEach((event) => telemetry.observe(event));
  assert.equal(telemetry.snapshot().costIssue, "missing_usage");
  assert.equal(telemetry.snapshot().usage.observations, 0);
});

test("ACP context alone does not confirm prompt acceptance or enable session options", async (t) => {
  const { events, worker, run } = await setup(t, { peerArgs: ["usage-error"] });
  await run("not accepted");
  assert.equal((await worker.completion).data.outcome, "failed");
  assert.equal(ofType(events, "usage.observed").length, 1);
  assert.deepEqual(ofType(events, "run.input_accepted"), []);
  assert.ok(!ofType(events, "capabilities.updated").at(-1).enabled.includes("session-options"));
});

test("a context gauge before or after billable usage leaves the meter unchanged", () => {
  const gauge = {
    scope: "session", mode: "snapshot", observationId: "gauge",
    revision: 1, counts: { contextUsed: "12", contextLimit: "1000" },
  };
  const usage = {
    scope: "run", mode: "snapshot", observationId: "prompt",
    revision: 1, counts: { input: "9", output: "3" },
  };
  const telemetry = createKernelTelemetry();
  [gauge, usage, { ...gauge, revision: 2 }].forEach((data, i) => telemetry.observe({
    eventVersion: 1, executionId: "e", epoch: "one", sessionId: "s", runId: "r",
    runtimeSequence: String(i + 1), type: "usage.observed", scope: "run", data,
  }));
  const report = telemetry.snapshot().usage;
  assert.equal(report.issue, null);
  assert.equal(report.observations, 1);
  assert.equal(report.counts.input, "9");
  assert.equal(report.counts.output, "3");
});

for (const [stopReason, status, outcome, expected] of [
  ["end_turn", "completed", "succeeded", "succeeded"],
  ["end_turn", "pending", "succeeded", undefined],
  ["cancelled", "in_progress", "cancelled", "cancelled"],
  ["max_tokens", "in_progress", "interrupted", "interrupted"],
  ["refusal", "pending", "failed", "failed"],
]) {
  test("ACP plan " + status + " at " + stopReason + " preserves the reported step", async (t) => {
    const events = await project(t, [{
      sessionUpdate: "plan", entries: [{ content: "Summarize", priority: "high", status }],
    }], { stopReason }, outcome);
    const plan = ofType(events, "activity.snapshot").at(-1);
    const steps = { completed: "succeeded", pending: "pending", in_progress: "running" };
    assert.equal(plan.steps[0].status, steps[status]);
    const changes = ofType(events, "activity.delta");
    assert.deepEqual(changes, expected ? [{
      activityId: "agent-plan", baseRevision: 1, revision: 2, changes: { status: expected },
    }] : []);
  });
}
