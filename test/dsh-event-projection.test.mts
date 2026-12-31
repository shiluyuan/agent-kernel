import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import { runProjection } from "./fixtures/bridge-projection.mjs";

const fixture = resolve(import.meta.dirname, "fixtures/dsh-projection.mjs");
const bridge = resolve(import.meta.dirname, "../bridges/sdk-node/dist/bridge.mjs");
const args = ["--import", fixture, bridge];

const run = (t, input, backend = "dsh", peer = args) =>
  runProjection(t, input, backend, peer);

test("DSH SDK notifications pass through the real bridge and Rust projection once", async (t) => {
  const { events, outcome } = await run(t, "completed");
  assert.equal(outcome, "succeeded");
  const activity = events.filter((e) => e.type.startsWith("activity."));
  assert.deepEqual(
    activity.map((e) => [e.data.activityId, e.data.revision]),
    [
      ["dsh-plan-7", 1],
      ["dsh-step-7:1", 1],
      ["dsh-step-7:1", 2],
      ["dsh-plan-7", 2],
      ["dsh-step-8:1", 1],
      ["dsh-step-8:1", 2],
    ],
  );
  assert.equal(activity[1].data.steps[0].label, "inspect workspace");
  assert.equal(activity[2].data.baseRevision, 1);
  assert.equal(activity[2].data.changes.status, "interrupted");
  assert.equal(activity[2].data.changes.steps[0].status, "cancelled");
  assert.equal(activity[3].data.changes.status, "failed");
  assert.equal(activity[4].data.title, "second");
  assert.equal(activity[5].data.changes.status, "succeeded");

  const states = events.filter((e) => e.type === "session.state_observed");
  assert.deepEqual(
    states.map((e) => [e.scope, e.runId, e.data.state]),
    [
      ["session", null, "running"],
      ["session", null, "idle"],
    ],
  );
  assert.deepEqual(
    events.filter((e) => e.type === "delegation.observed").map((e) => e.data),
    [
      { nativeChildId: "child", phase: "started", status: "running" },
      { nativeChildId: "child", phase: "ended", status: "succeeded" },
    ],
  );
});

test("DSH steps follow loop advancement and the terminal turn reason", async (t) => {
  for (const [reason, status] of [
    ["completed", "succeeded"],
    ["aborted", "cancelled"],
    ["error", "failed"],
    ["blocked", "failed"],
    ["max-tokens", "interrupted"],
  ]) {
    const { events, outcome } = await run(t, "native-" + reason);
    assert.equal(outcome, status);
    const activity = events.filter((e) => e.type.startsWith("activity."));
    assert.deepEqual(
      activity.map(({ data: d }) => [
        d.activityId,
        d.changes?.status ?? d.status,
      ]),
      [
        ["dsh-plan-1", "running"],
        ["dsh-step-1:1", "running"],
        ["dsh-step-1:1", "succeeded"],
        ["dsh-step-1:2", "running"],
        ["dsh-step-1:2", status],
        ["dsh-plan-1", status],
      ],
    );
    assert.equal(
      activity[4].data.changes.steps[0].status,
      status === "interrupted" ? "cancelled" : status,
    );
    assert.deepEqual(
      events.filter((e) => e.type === "diagnostic").map((e) => e.data.code),
      status === "interrupted" ? ["answer.incomplete.length"] : [],
    );
  }
});

test("DSH unqualified ends fall back to the run outcome, including length aliases", async (t) => {
  for (const reason of [
    "max_tokens",
    "length",
    "max-tokens",
    "aborted",
    "error",
  ]) {
    const { events, outcome } = await run(t, reason);
    const expected =
      reason === "aborted"
        ? "cancelled"
        : reason === "error"
          ? "failed"
          : "interrupted";
    assert.equal(outcome, expected);
    assert.equal(
      events.filter((e) => e.type === "activity.delta").at(-1).data.changes
        .status,
      expected,
    );
    assert.deepEqual(
      events.filter((e) => e.type === "diagnostic").map((e) => e.data.code),
      expected === "interrupted" ? ["answer.incomplete.length"] : [],
    );
  }
});

test("a new DSH bridge rejects an old worker and keeps raw SDK payloads private", () => {
  function packets(dshProjection, toolProjection = 1) {
    const prepare = {
      op: "prepare",
      version: 1,
      backend: "dsh",
      dshProjection,
      toolProjection,
      cwd: process.cwd(),
      capabilities: [],
      tools: [],
    };
    const child = spawnSync(process.execPath, args, {
      input: [prepare, { op: "run", input: "completed" }]
        .map((x) => JSON.stringify(x) + "\n")
        .join(""),
      env: {},
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(child.status, 0, child.stderr);
    assert.doesNotMatch(child.stdout, /PRIVATE|xxxxxx/);
    return child.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  }
  assert.deepEqual(
    packets().map((p) => p.op),
    ["error"],
  );
  assert.deepEqual(
    packets(1, 0).map((p) => p.op),
    ["error"],
  );
  const frames = packets(1);
  assert.equal(frames[0].op, "ready");
  assert.ok(frames.some((p) => p.op === "dsh.notice" && p.type === "step/end"));
  assert.ok(!frames.some((p) => p.op === "event"));
});

test("old DSH bridge events still work and malformed or non-DSH notices fail", async (t) => {
  const legacy = await run(t, "legacy", "dsh", [fixture]);
  assert.equal(legacy.outcome, "succeeded");
  assert.ok(legacy.events.some((e) => e.type === "session.state_observed"));
  for (const [backend, input] of [
    ["dsh", "foreign"],
    ["dsh", "large"],
    ["claude", "invalid"],
  ]) {
    const { events, outcome } = await run(t, input, backend, [fixture]);
    assert.equal(outcome, "failed");
    assert.ok(!events.some((e) => e.type === "session.state_observed"));
  }
});
