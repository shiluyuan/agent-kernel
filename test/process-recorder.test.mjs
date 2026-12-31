import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  createProcessRecorder,
  runtimeEventTypes,
  runtimeEventFilter,
} from "../bindings/node/dist/index.mjs";
const lease = { executionId: "e", epoch: "1", runId: "r", sessionId: "s" };
const frame = (n, type, data = {}) => ({
  ...lease,
  eventVersion: 1,
  scope: "run",
  runtimeSequence: String(n),
  type,
  data,
});
test("the runtime catalog matches the worker contract; selection never changes sequencing", () => {
  const schema = JSON.parse(
    readFileSync(
      new URL("../docs/contracts/runtime-event.schema.json", import.meta.url),
    ),
  );
  assert.deepEqual(
    [...runtimeEventTypes].sort(),
    schema.properties.type.enum.sort(),
  );
  assert.throws(() => runtimeEventFilter(["unknown"]));
  for (const n of [10, 20, 30])
    assert.equal(
      runtimeEventTypes
        .map((type) => ({ type }))
        .filter(runtimeEventFilter(runtimeEventTypes.slice(0, n))).length,
      n,
    );
});
test("parallel spans use observation times, not parameter streaming; replays are idempotent", () => {
  const rec = createProcessRecorder(lease);
  const events = [
    [0, "run.input_accepted"],
    [10, "tool.input.ready", { callId: "a", input: "SECRET" }],
    [
      35,
      "reasoning.delta",
      { visibility: "public-summary", messageId: "m", text: "SECRET" },
    ],
    [
      202,
      "reasoning.completed",
      { visibility: "public-summary", messageId: "m", text: "SECRET" },
    ],
    [203, "tool.started", { callId: "a" }],
    [400, "tool.started", { callId: "b" }],
    [
      1100,
      "tool.completed",
      { callId: "b", status: "failed", output: "SECRET" },
    ],
    [1300, "tool.completed", { callId: "a", status: "succeeded" }],
    [1390, "run.native_ended"],
    [1420, "run.closed"],
  ];
  for (const [i, [at, t, d]] of events.entries()) {
    const e = frame(i + 1, t, d);
    assert.equal(rec.observe(e, at), true);
    assert.equal(rec.observe(e, at), false);
  }
  const s = rec.snapshot();
  assert.equal(s.durationMs, 1390);
  assert.deepEqual(
    s.spans.map((r) => r.durationMs),
    [167, 1097, 700],
  );
  assert.doesNotMatch(JSON.stringify(s), /SECRET/);
  s.spans[0].durationMs = 1;
  assert.equal(rec.snapshot().spans[0].durationMs, 167);
});
test("missing clocks, scope, sequence gaps, completion-only, retraction and bounds", () => {
  const rec = createProcessRecorder(lease, { limit: 2 });
  assert.throws(() => rec.observe(frame(2, "run.closed")));
  assert.throws(() =>
    rec.observe({ ...frame(1, "run.closed"), epoch: "other" }),
  );
  const pub = { visibility: "public-summary", messageId: "m", text: "check" };
  rec.observe(frame(1, "reasoning.delta", { ...pub, visibility: "private" }));
  assert.equal(rec.snapshot().spans.length, 0);
  rec.observe(frame(2, "reasoning.delta", pub));
  rec.observe(frame(3, "reasoning.completed", { ...pub, text: "" }));
  rec.observe(
    frame(4, "tool.completed", { callId: "x", status: "unknown" }),
    100,
  );
  rec.observe(frame(5, "tool.started", { callId: "y" }), 110);
  rec.observe(frame(6, "tool.started", { callId: "z" }), 120);
  rec.observe(frame(7, "run.closed"), 115);
  const s = rec.snapshot();
  assert.equal(s.durationMs, null);
  assert.equal(s.truncated, true);
  assert.deepEqual(
    s.spans.map((r) => [r.id, r.durationMs, r.status]),
    [
      ["x", null, "unknown"],
      ["y", null, "interrupted"],
    ],
  );
});
