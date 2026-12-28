import assert from "node:assert/strict";
import test from "node:test";
import { createDshActivityProjector } from "../bridges/sdk-node/dsh.mjs";

test("DSH turn and step events become revisioned canonical activities", () => {
  const events = [];
  const projector = createDshActivityProjector({
    event: (type, data) => events.push({ type, data }),
  });
  projector.observe("turn/start", { turn: 7 });
  projector.observe("step/start", { turn: 7, step: 1, title: "inspect workspace" });
  projector.observe("step/end", { turn: 7, step: 1, reason: "completed" });
  projector.observe("turn/end", { turn: 7, reason: "completed" });
  projector.observe("step/start", { turn: 8, step: 1, title: "same step number" });

  assert.equal(events[0].type, "activity.snapshot");
  assert.equal(events[0].data.activityId, "dsh-plan-7");
  assert.equal(events[1].data.activityId, "dsh-step-7:1");
  assert.equal(events[1].data.steps[0].label, "inspect workspace");
  assert.equal(events[2].data.baseRevision, 1);
  assert.equal(events[2].data.changes.status, "succeeded");
  assert.equal(events[3].data.baseRevision, 1);
  assert.equal(events[4].data.activityId, "dsh-step-8:1");
});

test("DSH activity projector ignores unknown notifications", () => {
  const events = [];
  const projector = createDshActivityProjector({ event: (type, data) => events.push({ type, data }) });
  projector.observe("assistant/attempt", { turn: 1, step: 1 });
  projector.observe("turn/end", { turn: 1, reason: "completed" });
  assert.deepEqual(events, []);
});

test("DSH structured end reasons, nested step vocabulary and duplicate replay", () => {
  for (const [kind, expected] of [["completed", "succeeded"], ["error", "failed"],
    ["aborted", "cancelled"], ["blocked", "failed"], ["max-tokens", "interrupted"]]) {
    const events = [];
    const projector = createDshActivityProjector({ event: (type, data) => events.push({ type, data }) });
    for (let i = 0; i < 2; i++) {
      projector.observe("turn/start", { turn: 1 });
      projector.observe("step/start", { turn: 1, step: 1 });
      projector.observe("step/end", { turn: 1, step: 1, reason: "timeout" });
      projector.observe("turn/end", { turn: 1, reason: { kind } });
    }
    assert.equal(events.length, 4);
    assert.equal(events[2].data.changes.status, "interrupted");
    assert.equal(events[2].data.changes.steps[0].status, "cancelled");
    assert.equal(events[3].data.changes.status, expected);
  }
});
