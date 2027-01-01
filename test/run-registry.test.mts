import test from "node:test";
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { createBotRuntime, createRunRegistry } from "../bindings/node/dist/run-registry.mjs";

const binary = process.env.AGENT_KERNEL_HOST || "agent-kernel-host";
let available = Boolean(process.env.AGENT_KERNEL_HOST);
try {
  if (binary.includes("/")) await access(binary);
} catch {
  available = false;
}

test("Rust Run Registry owns lifecycle, lane events and parent join", { skip: !available }, async () => {
  const registry = await createRunRegistry({ binary });
  const input = {
    runId: "node-test-parent",
    idempotencyKey: "node-test-parent-key",
    tenantId: "tenant",
    botId: "bot",
    botRevision: "rev",
    sessionId: "session",
    taskId: "task",
    harnessId: "codex",
    laneKind: "foregroundChat",
    runtimeRevision: "runtime",
    resourceBudget: { maxChildRuns: 2 },
  };
  try {
    const { run: parent } = await registry.createRun(input);
    const { snapshot: rootSnapshot } = await registry.createContextSnapshot({
      snapshotId: "node-test-context-root", runId: parent.runId,
      runtimeRevision: "runtime", digest: "digest-root",
    });
    const { run: child } = await registry.spawnRun({
      ...input,
      runId: "node-test-child",
      idempotencyKey: "node-test-child-key",
      taskId: "child-task",
      parentRunId: parent.runId,
      laneKind: "backgroundTask",
    });
    assert.equal(child.rootRunId, parent.runId);
    assert.equal(child.laneKind, "backgroundTask");
    const { snapshot: childSnapshot } = await registry.forkContextSnapshot({
      sourceSnapshotId: rootSnapshot.snapshotId, snapshotId: "node-test-context-child",
      runId: child.runId, runtimeRevision: "runtime", digest: "digest-child",
    });
    await registry.mergeContextSnapshot({
      parentSnapshotId: rootSnapshot.snapshotId, childSnapshotId: childSnapshot.snapshotId,
      runId: parent.runId, runtimeRevision: "runtime", expectedRevision: 1,
    });
    const lease = (await registry.acquireWorkspaceLease({
      leaseId: "node-test-lease", workspaceRef: "node-test-workspace", runId: parent.runId,
      runtimeRevision: "runtime", mode: "writeExclusive", ttlMs: 1000,
    })).lease;
    await registry.admitRun({ runId: parent.runId, runtimeRevision: "runtime" });
    await registry.startRun({ runId: parent.runId, runtimeRevision: "runtime" });
    await registry.appendLaneEvent({ laneId: parent.laneId, runtimeRevision: "runtime", payload: { type: "delta" } });
    const page = await registry.nextLaneEvent({ laneId: parent.laneId, runtimeRevision: "runtime", after: 0, limit: 10 });
    assert.equal(page.events.length, 1);
    const recovered = await registry.recoverRun({ runId: parent.runId, runtimeRevision: "runtime", reason: "node-test-recovery" });
    assert.equal(recovered.run.state, "interrupted");
    const replayed = await registry.recoverRun({ runId: parent.runId, runtimeRevision: "runtime" });
    assert.equal(replayed.run.reason, "node-test-recovery");
    await registry.ackLaneEvent({ laneId: parent.laneId, runtimeRevision: "runtime", sequence: 1 });
    await assert.rejects(
      registry.appendLaneEvent({ laneId: parent.laneId, runtimeRevision: "runtime", payload: { type: "late" } }),
      { code: "LANE_CLOSED" },
    );
    await registry.releaseWorkspaceLease({ leaseId: lease.leaseId, runId: parent.runId, runtimeRevision: "runtime", generation: lease.generation });
    assert.equal((await registry.joinRuns({ parentRunId: parent.runId, strategy: "all" })).join.status, "pending");
  } finally {
    await registry.close();
  }
});

test("BotRuntime exposes fenced heartbeat and terminal finish", { skip: !available }, async () => {
  const runtime = await createBotRuntime({ binary });
  const suffix = Date.now().toString(36);
  const run = await runtime.start({
    runId: `node-bot-${suffix}`,
    idempotencyKey: `node-bot-key-${suffix}`,
    tenantId: "tenant",
    botId: "single-bot",
    botRevision: "bot-rev-1",
    sessionId: `session-${suffix}`,
    taskId: `task-${suffix}`,
    harnessId: "codex",
    modelRef: "deepseek-v4.1-flash",
    runtimeRevision: "runtime-1",
    laneKind: "foregroundChat",
  });
  try {
    assert.equal(run.run.state, "active");
    const heartbeat = await run.heartbeat();
    assert.equal(heartbeat.run.state, "active");
    const finished = await run.finish("succeeded");
    assert.equal(finished.run.state, "completed");
    assert.equal((await runtime.registry.getRun(run.run.runId)).run.state, "completed");
    await assert.rejects(run.heartbeat(), { code: "RUN_NOT_LIVE" });
  } finally {
    await run.close();
    await runtime.close();
  }
});
