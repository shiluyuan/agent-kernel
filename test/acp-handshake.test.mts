import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setup } from "./support/worker.mjs";

const sid = "acp-fixture-session";
const features = (events) =>
  events.filter((e) => e.type === "capabilities.updated").at(-1)?.data.enabled;
const projected = (events) =>
  events.filter((e) => e.type === "run.options").map((e) => e.data);

for (const [peer, input] of [
  ["trace-prompt", { requiredCapabilities: ["session-options"] }],
  ["empty-options", { requiredCapabilities: ["session-options"] }],
  ["foreign-options", { requiredCapabilities: ["session-options"] }],
  ["denied-mode", { modeId: "review" }],
  ["misreported-mode", { modeId: "review" }],
  ["overflow", {}],
]) {
  test("ACP does not submit input on negotiation failure: " + peer, async (t) => {
    const { dir, events, worker, run } = await setup(t, { peerArgs: [peer] });
    await run("input", input);
    assert.equal((await worker.completion).data.outcome, "failed");
    assert.ok(!existsSync(join(dir, "received-prompt")));
    assert.ok(!events.some((e) => e.type === "run.input_accepted"));
    if (input.requiredCapabilities)
      assert.ok(!features(events).includes("session-options"));
  });
}

for (const action of ["new", "load"]) {
  test("ACP preserves scoped metadata across " + action + " and the binding ACK", async (t) => {
    const { events, worker, run } = await setup(t, {
      peerArgs: ["early"],
      onEvent: async (e) => {
        if (e.type === "runtime.session_bound")
          await new Promise((resolve) => setTimeout(resolve, 80));
      },
    });
    await run("again", {
      ...(action === "load" ? { nativeSessionId: sid } : {}),
      modeId: "review",
      requiredCapabilities: ["session-options", "stream", "approval"],
    });
    const final = await worker.completion;
    assert.equal(final.data.outcome, "succeeded", JSON.stringify(final));
    assert.deepEqual(
      events.filter((e) => e.type === "message.completed").map((e) => e.data.text),
      ["echo again"],
    );
    assert.ok(!events.some((e) => e.type.startsWith("tool.") || e.type.startsWith("approval.")));
    assert.ok(features(events).includes("session-options"));
    const options = Object.assign({}, ...projected(events));
    assert.equal(options.currentModeId, "review");
    assert.deepEqual(options.commands.map((v) => v.id), ["latest"]);
    const pos = (type) => events.findIndex((e) => e.type === type);
    assert.ok(pos("runtime.session_bound") < pos("run.options"));
    assert.ok(pos("run.options") < pos("run.input_accepted"));
    assert.ok(!JSON.stringify(events).includes("foreign-command"));
  });
}

test("ACP session metadata alone is not a prompt receipt", async (t) => {
  const { events, worker, run } = await setup(t, { peerArgs: ["metadata-error"] });
  await run("again");
  assert.equal((await worker.completion).data.outcome, "failed");
  assert.ok(features(events).includes("session-options"));
  assert.equal(projected(events)[0].commands[0].id, "latest");
  assert.ok(!events.some((e) => e.type === "run.input_accepted"));
});

test("ACP messages complete in observed order, even after ten tool boundaries", async (t) => {
  const { events, worker, run } = await setup(t, { peerArgs: ["segments"] });
  await run("again");
  assert.equal((await worker.completion).data.outcome, "succeeded");
  const expected = Array.from({ length: 12 }, (_, i) => String(i));
  for (const type of ["message.delta", "message.completed"])
    assert.deepEqual(
      events.filter((e) => e.type === type).map((e) => e.data.text),
      expected,
    );
});

test("ACP accepts an advertised mode beyond the host preview limit", async (t) => {
  const { events, worker, run } = await setup(t, { peerArgs: ["large-catalog"] });
  await run("again", { modeId: "review", requiredCapabilities: ["session-options"] });
  assert.equal((await worker.completion).data.outcome, "succeeded");
  const snapshot = projected(events)[0];
  assert.equal(snapshot.modes.length, 256);
  assert.equal(snapshot.currentModeId, "review");
});
