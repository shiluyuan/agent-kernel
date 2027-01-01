import test from "node:test";
import assert from "node:assert/strict";
import { createContextController, validateContextSnapshot, ContextControllerError } from "../bindings/node/dist/context-controller.mjs";
import { createContextManifest } from "../bindings/node/dist/context-manifest.mjs";

const manifest = {
  conversationId: "conv-1",
  sourceSessionId: "session-1",
  summary: "保留当前任务上下文",
  eventWatermark: 9,
  decisions: [{ id: "d1", text: "保持原始事件" }],
};

const nativeCapabilities = {
  nativeSession: true,
  nativeCompaction: true,
  asyncCompaction: true,
  contextUsage: true,
  checkpointExport: true,
  checkpointImport: true,
  transcriptReadable: true,
};

test("context controller prefers native checkpoints and keeps hybrid portable fallback", async () => {
  let exported = 0;
  const controller = createContextController({
    mode: "hybrid",
    adapter: {
      capabilities: nativeCapabilities,
      async exportCheckpoint() { exported++; return { ref: "native/checkpoint-1", provider: "codex" }; },
      async compact() { return { provider: "codex", checkpoint: { ref: "native/checkpoint-2" } }; },
    },
  });
  const snapshot = await controller.snapshot({ conversationId: "conv-1", sourceSessionId: "session-1", manifest });
  assert.equal(snapshot.mode, "hybrid");
  assert.equal(snapshot.nativeCheckpoint?.ref, "native/checkpoint-1");
  assert.equal(snapshot.manifest?.eventWatermark, 9);
  assert.equal(exported, 1);
  const compacted = await controller.compact({ conversationId: "conv-1", sessionId: "session-1", usage: { used: 90, limit: 100 }, manifest });
  assert.equal(compacted.status, "compacted");
  assert.equal(compacted.mode, "hybrid");
});

test("portable mode works without native Harness support and validates migration snapshot", async () => {
  const capabilities = { ...nativeCapabilities, nativeSession: false, nativeCompaction: false, checkpointExport: false, checkpointImport: false };
  const controller = createContextController({ mode: "portable", adapter: { capabilities } });
  const snapshot = await controller.snapshot({ conversationId: "conv-1", sourceSessionId: "session-1", manifest });
  assert.equal(snapshot.mode, "portable");
  assert.ok(snapshot.manifest?.checksum);
  const restored = await controller.restore({ snapshot, targetSessionId: "session-2" });
  assert.equal(restored.restored, true);
  assert.equal(restored.usedPortableFallback, false);
});

test("background compaction stays blocked by active work and native mode reports unsupported Harness", async () => {
  const controller = createContextController({
    mode: "native",
    adapter: { capabilities: { ...nativeCapabilities, nativeSession: false, checkpointExport: false, nativeCompaction: false } },
  });
  const blocked = controller.shouldCompact({ usage: { used: 90, limit: 100 }, safety: { activeWorkers: 1 } });
  assert.equal(blocked.eligible, false);
  assert.ok(blocked.reasons.includes("workers_active"));
  await assert.rejects(controller.snapshot({ conversationId: "conv-1", sourceSessionId: "session-1" }), /portable context requires a manifest/);
});

test("native restore uses checkpoint and rejects tampered snapshots", async () => {
  let imported;
  const controller = createContextController({
    mode: "native",
    adapter: {
      capabilities: nativeCapabilities,
      async exportCheckpoint() { return { ref: "native/checkpoint-restore", provider: "codex" }; },
      async importCheckpoint(input) { imported = input; return { sessionId: "session-2" }; },
    },
  });
  const snapshot = await controller.snapshot({ conversationId: "conv-1", sourceSessionId: "session-1" });
  const restored = await controller.restore({ snapshot, targetSessionId: "session-2" });
  assert.equal(restored.restored, true);
  assert.equal(restored.usedPortableFallback, false);
  assert.equal(imported.checkpoint.ref, "native/checkpoint-restore");
  assert.equal(imported.targetSessionId, "session-2");
  assert.doesNotThrow(() => validateContextSnapshot(snapshot));
  const tampered = { ...snapshot, sourceSessionId: "session-attacker" };
  assert.throws(() => validateContextSnapshot(tampered), (error) =>
    error instanceof ContextControllerError && error.code === "INVALID_SNAPSHOT");
});

test("compaction policy allows a forced portable fallback and preserves safety reasons", async () => {
  const controller = createContextController({ mode: "portable", adapter: { capabilities: { ...nativeCapabilities, nativeSession: false, nativeCompaction: false, checkpointExport: false, checkpointImport: false } } });
  const blocked = controller.shouldCompact({ usage: { used: 90, limit: 100 }, safety: { turnActive: true, queueDepth: 1, waitingForInput: true } });
  assert.deepEqual(blocked.reasons, ["turn_active", "queue_not_idle", "waiting_for_input"]);
  const forced = await controller.compact({ conversationId: "conv-1", sessionId: "session-1", usage: { used: 90, limit: 100 }, force: true, manifest });
  assert.equal(forced.status, "compacted");
  assert.equal(forced.mode, "portable");
  assert.equal(forced.manifest?.checksum.length, 64);
});

test("native compaction without a checkpoint requires a portable fallback", async () => {
  const controller = createContextController({
    mode: "hybrid",
    adapter: {
      capabilities: nativeCapabilities,
      async compact() { return { compacted: true }; },
    },
  });
  await assert.rejects(
    controller.compact({ conversationId: "conv-1", sessionId: "session-1", usage: { used: 90, limit: 100 }, force: true }),
    (error: unknown) => error instanceof ContextControllerError && error.code === "COMPACTION_UNAVAILABLE",
  );
});

test("native compaction can build a portable fallback when the Harness exposes one", async () => {
  const controller = createContextController({
    mode: "hybrid",
    adapter: {
      capabilities: nativeCapabilities,
      async compact() { return { compacted: true }; },
      async buildManifest(input) { return createContextManifest({ ...input, summary: "generated fallback", eventWatermark: 3 }); },
    },
  });
  const result = await controller.compact({ conversationId: "conv-1", sessionId: "session-1", usage: { used: 90, limit: 100 }, force: true });
  assert.equal(result.snapshot?.source, "portable");
  assert.equal(result.snapshot?.manifest?.eventWatermark, 3);
  assert.doesNotThrow(() => validateContextSnapshot(result.snapshot));
});
