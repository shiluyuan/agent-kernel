import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createKernelClient } from "../bindings/node/index.mjs";

const fixture = resolve(import.meta.dirname, "fixtures/dsh-projection.mjs");
const bridge = resolve(import.meta.dirname, "../bridges/sdk-node/bridge.mjs");
const args = ["--import", fixture, bridge];

async function run(t, input, backend = "dsh", peer = args) {
  const root = await mkdtemp(join(tmpdir(), "kernel-dsh-projection-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { w: root },
      backends: { [backend]: { command: process.execPath, args: peer } },
      policies: { p: { backends: [backend], workspaces: ["w"] } },
      timeoutSeconds: 10,
    }),
  );
  const events = [];
  const client = await createKernelClient({
    binary: resolve(process.env.KERNEL_BIN ?? "target/debug/agent-kernel"),
    config,
    commitEvent(e) {
      events.push(e);
    },
  });
  t.after(() => client.close());
  await client.start({
    executionId: "e",
    runId: "r",
    epoch: "1",
    sessionId: "s",
    workspaceRef: "w",
    policyRef: "p",
    requiredCapabilities: [],
    input,
    backend,
  });
  const end = await client.completion;
  assert.equal(end.data.cleanup, "confirmed");
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|xxxxxx/);
  return { events, outcome: end.data.outcome };
}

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

test("Rust owns DSH finish reasons and explicit length diagnostics", async (t) => {
  const { events, outcome } = await run(t, "max_tokens");
  assert.equal(outcome, "interrupted");
  assert.deepEqual(
    events.filter((e) => e.type === "diagnostic").map((e) => e.data.code),
    ["answer.incomplete.length"],
  );
  assert.equal((await run(t, "aborted")).outcome, "cancelled");
});

test("a new DSH bridge rejects an old worker and keeps raw SDK payloads private", () => {
  function packets(dshProjection) {
    const prepare = {
      op: "prepare",
      version: 1,
      backend: "dsh",
      dshProjection,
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
