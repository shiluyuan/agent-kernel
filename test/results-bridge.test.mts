import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import { runProjection } from "./fixtures/bridge-projection.mjs";

const fixture = resolve(import.meta.dirname, "fixtures/claude-projection.mjs");
const bridge = resolve(import.meta.dirname, "../bridges/sdk-node/dist/bridge.mjs");
const args = ["--import", fixture, bridge];
const run = (t, input) => runProjection(t, input, "claude", args);

test("Rust maps Claude child state, tool names and final usage once per execution", async (t) => {
  const { events, outcome } = await run(t, "end_turn");
  assert.equal(outcome, "succeeded");
  const data = (type) => events.filter((e) => e.type === type).map((e) => e.data);
  assert.deepEqual(data("delegation.observed"), [
    { nativeChildId: "child", phase: "started", status: "running", agentId: "research", background: true },
    { nativeChildId: "child", phase: "updated", status: "running" },
    { nativeChildId: "child", phase: "ended", status: "interrupted" },
  ]);
  assert.deepEqual(data("tool.progress"), [
    { callId: "activity", message: "checking" },
    { callId: "call", message: "lookup · 3s" },
  ]);
  assert.deepEqual(data("tool.input.ready"), [{ callId: "call", name: "lookup", input: {} }]);
  assert.deepEqual(data("tool.started"), []);
  assert.deepEqual(data("tool.completed"), [
    { callId: "call", name: "lookup", status: "succeeded", output: [{ type: "text", text: "ok" }] },
  ]);
  assert.deepEqual(data("usage.observed"), [
    {
      observationId: "claude-turn", revision: 1, mode: "snapshot", scope: "run",
      counts: { input: "21", output: "0", cacheRead: "9", cacheWrite: "4" },
    },
  ]);
  assert.deepEqual(data("diagnostic"), []);
  assert.equal(data("message.completed")[0].text, "Visible");
});

test("only explicit final Claude limits interrupt an otherwise successful result", async (t) => {
  for (const [input, code] of [
    ["max_tokens", "length"],
    ["length", "length"],
    ["model_context_window_exceeded", "context"],
    ["error_max_turns", "turns"],
    ["error_max_budget_usd", "budget"],
  ]) {
    const { events, outcome } = await run(t, input);
    assert.equal(outcome, "interrupted", input);
    assert.deepEqual(
      events.filter((e) => e.type === "diagnostic").map((e) => e.data.code),
      ["answer.incomplete." + code],
    );
    assert.equal(events.filter((e) => e.type === "run.closed").length, 1);
    assert.equal(events.find((e) => e.type === "run.native_ended").data.outcome, outcome);
  }
  const retry = await run(t, "retry");
  assert.equal(retry.outcome, "succeeded");
  assert.equal(retry.events.find((e) => e.type === "diagnostic").data.code, "claude.rate_limit");
  const other = await run(t, "unknown-code");
  assert.doesNotMatch(JSON.stringify(other.events), /not_a_public_code/);
  assert.equal(other.events.find((e) => e.type === "diagnostic").data.code, "claude.unknown");
  assert.equal((await run(t, "failed")).outcome, "failed");
  assert.equal((await run(t, "error_unknown")).outcome, "failed");
});

test("Claude adapter sends only selected fields and requires a compatible worker", () => {
  function packets(claudeProjection, input = "unsafe") {
    const prepare = {
      op: "prepare", version: 1, backend: "claude", claudeProjection,
      cwd: process.cwd(), capabilities: [], tools: [],
    };
    const child = spawnSync(process.execPath, args, {
      input: [prepare, { op: "run", input }]
        .map((p) => JSON.stringify(p) + "\n").join(""),
      env: {}, encoding: "utf8", timeout: 10000,
    });
    assert.equal(child.status, 0, child.stderr);
    assert.doesNotMatch(child.stdout, /PRIVATE|xxxxxx/);
    return child.stdout.trim().split("\n").map((s) => JSON.parse(s));
  }
  assert.deepEqual(packets().map((p) => p.op), ["error"]);
  const unknown = packets(1, "unknown-code").find((f) => f.type === "api_error");
  assert.deepEqual(unknown.data, { code: "unknown" });
  const frames = packets(1);
  assert.equal(frames[0].op, "ready");
  const notices = frames.filter((p) => p.op === "claude.notice");
  assert.ok(notices.length);
  assert.ok(notices.every((p) => p.sessionId === frames[0].sessionId));
  assert.deepEqual(frames.at(-1).outcome.usage, {
    input_tokens: 21, output_tokens: 0, cache_read_input_tokens: 9,
  });
  assert.ok(!frames.some((p) => p.type === "delegation.observed" || p.type === "usage.observed"));
});

test("legacy Claude peers work, mismatched or malformed private frames fail closed", async (t) => {
  const legacy = await runProjection(t, "legacy", "claude", [fixture]);
  assert.equal(legacy.outcome, "succeeded");
  assert.ok(legacy.events.some((e) => e.type === "delegation.observed"));
  for (const mode of ["foreign", "large", "private", "bad-result", "wrong-backend"]) {
    const backend = mode === "wrong-backend" ? "dsh" : "claude";
    const { events, outcome } = await runProjection(t, mode, backend, [fixture]);
    assert.equal(outcome, "failed", mode);
    assert.ok(!events.some((e) => e.type === "delegation.observed" || e.type === "usage.observed"));
  }
});
