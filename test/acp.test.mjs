import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { setup, until } from "./support/worker.mjs";
import { contextBlocks } from "./support/attachments.mjs";

test("external ACP stdio supports named agents, final text, process identity and exact replay", async (t) => {
  const { events, worker, run } = await setup(t);
  await run("hi", { agentRef: "second" });
  assert.equal((await worker.completion).data.outcome, "succeeded");
  const visible = events.filter((e) => e.type === "message.completed");
  assert.equal(visible.length, 1);
  assert.equal(visible[0].data.text, "echo hi");
  const pid = events.find((e) => e.type === "runtime.process_bound").data.pid;
  assert.equal(existsSync("/proc/" + pid), false);
  const original = structuredClone(events);
  await worker.replay("0");
  await until(() => events.length === 2 * original.length);
  assert.deepEqual(events.slice(original.length), original);
});
test("resuming filters replayed history and foreign sessions", async (t) => {
  const { events, worker, run } = await setup(t);
  await run("again", { nativeSessionId: "acp-fixture-session" });
  assert.equal((await worker.completion).data.outcome, "succeeded");
  assert.equal(
    events
      .filter((e) => e.type === "message.delta")
      .map((e) => e.data.text)
      .join(""),
    "echo again",
  );
});
test("ACP permissions correlate per call, reject unoffered options, and allow idempotent retry", async (t) => {
  const { events, worker, run } = await setup(t);
  await run("permissions");
  await until(
    () => events.filter((x) => x.type === "approval.requested").length === 2,
  );
  const requests = events
    .filter((e) => e.type === "approval.requested")
    .reverse();
  for (const { data } of requests) {
    assert.deepEqual(
      data.options.map((x) => x.id),
      ["yes", "no"],
    );
    await assert.rejects(worker.resolveApproval(data.requestId, "always"));
    const id = randomUUID(),
      option = data.callId === "a" ? "yes" : "no";
    await worker.resolveApproval(data.requestId, option, id);
    await worker.resolveApproval(data.requestId, option, id);
  }
  assert.equal((await worker.completion).data.outcome, "succeeded");
  assert.equal(events.filter((e) => e.type === "approval.resolved").length, 2);
  assert.equal(
    events.find((e) => e.type === "message.completed").data.text,
    "a=yes,b=no",
  );
});
for (const version of ["catalog", "modern"])
  test(
    "ACP negotiates pictures and selects the advertised " +
      version +
      " mode before prompting",
    async (t) => {
      const { worker, events, run } = await setup(t, { peerArgs: [version] });
      await assert.rejects(run("workspace", { modeId: "full-access" }));
      await run("workspace", {
        modeId: "review",
        requiredCapabilities: ["image-input", "session-options", "file-diffs"],
        attachments: contextBlocks,
      });
      assert.equal(
        (await worker.completion).data.outcome,
        "succeeded",
        JSON.stringify(events.filter((x) => x.type === "diagnostic")),
      );
      assert.deepEqual(
        JSON.parse(
          events.find((e) => e.type === "message.completed").data.text,
        ),
        ["review", "Selection\nselected lines", "image/png"],
      );
      const options = events
        .filter((e) => e.type === "run.options")
        .map((e) => e.data);
      assert.ok(
        options.some(
          (o) => o.currentModeId === "review" && o.modes.length === 2,
        ),
      );
      assert.ok(options.some((o) => o.commands?.[0].id === "review"));
      assert.deepEqual(events.find((e) => e.type === "diff.updated").data, {
        callId: "edit",
        changeId: "change-0-edit",
        path: "/work/note",
        newText: "revised",
        oldText: "original",
        truncated: false,
      });
    },
  );

test("ACP refuses an image before sending a prompt when the peer does not advertise images", async (t) => {
  const { worker, events, run } = await setup(t, { peerArgs: ["no-image"] });
  await run("", { attachments: [contextBlocks[1]] });
  assert.equal((await worker.completion).data.outcome, "failed");
  assert.equal(
    events.some((e) => e.type === "run.input_accepted"),
    false,
  );
});
