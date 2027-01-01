import test from "node:test";
import assert from "node:assert/strict";
import {
  createContextManifest,
  validateContextManifest,
} from "../bindings/node/dist/context-manifest.mjs";

const input = {
  conversationId: "conv-1",
  sourceSessionId: "session-1",
  provider: "codex",
  model: "deepseek-flash",
  summary: "继续处理发布校验。",
  decisions: [{ id: "d1", text: "保留原始历史。", sourceEventId: "evt-1", revision: 2 }],
  openTasks: [{ id: "task-1", text: "验证归档", status: "open" }],
  constraints: ["只读工作区"],
  activeFiles: [{ key: "docs/release.md", checksum: "abc", revision: "7" }],
  toolResultRefs: [{ key: "objects/result.json", checksum: "def", contentType: "application/json", bytes: 32 }],
  memoryRefs: [{ memoryId: "memory-1", revision: 3, checksum: "ghi", provider: "kernel" }],
  eventWatermark: 42,
  nativeCheckpointRef: "objects/checkpoint-1",
  createdAt: "2027-01-01T00:00:00.000Z",
};

test("context manifests are deterministic and self-authenticating", () => {
  const a = createContextManifest(input);
  const b = createContextManifest({ ...input, decisions: [...input.decisions] });
  assert.deepEqual(a, b);
  assert.match(a.checksum, /^[0-9a-f]{64}$/);
  assert.deepEqual(validateContextManifest(JSON.parse(JSON.stringify(a))), a);
  assert.throws(() => {
    a.decisions.push({ id: "late", text: "不能修改已签名快照。" });
  }, TypeError);
});

test("manifest validation rejects tampering and malformed references", () => {
  const manifest = createContextManifest(input);
  const tampered = { ...manifest, summary: "被篡改" };
  assert.throws(() => validateContextManifest(tampered), /checksum mismatch/);
  assert.throws(() => validateContextManifest({ ...manifest, eventWatermark: -1 }), /safe integer/);
  assert.throws(() => createContextManifest({ ...input, memoryRefs: [{ ...input.memoryRefs[0], revision: -1 }] }), /safe integer/);
});

test("manifest preserves optional sections as explicit empty collections", () => {
  const manifest = createContextManifest({
    conversationId: "conv-1",
    sourceSessionId: "session-1",
    summary: "empty",
    eventWatermark: 0,
  });
  assert.deepEqual(manifest.decisions, []);
  assert.deepEqual(manifest.openTasks, []);
  assert.deepEqual(manifest.memoryRefs, []);
  assert.equal(validateContextManifest(manifest).eventWatermark, 0);
});
