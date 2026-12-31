import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { setup, until } from "./support/worker.mjs";
import { contextBlocks } from "./support/attachments.mjs";

test("Codex native reverse RPC validates offered answers before forwarding", async (t) => {
  const { events, worker, run } = await setup(t);
  await run("ask", { backend: "codex" });
  await until(() => events.some((e) => e.type === "interaction.requested"));
  const req = events.find((e) => e.type === "interaction.requested").data;
  await assert.rejects(worker.answer(req.requestId, { topic: "Other" }));
  await worker.answer(req.requestId, { topic: "Docs" });
  assert.equal((await worker.completion).data.outcome, "succeeded");
  assert.equal(
    events.find((e) => e.type === "message.completed").data.text,
    "Docs",
  );
});
test("host tool dispatch returns through the right native call", async (t) => {
  const calls = [];
  const { events, worker, run } = await setup(t, {
    invokeTool: (p) => {
      calls.push(p);
      return { status: "succeeded", output: "OK" };
    },
  });
  await run("callback", {
    backend: "codex",
    tools: [{ name: "lookup", transport: "callback" }],
  });
  assert.equal((await worker.completion).data.outcome, "succeeded");
  assert.equal(
    events.find((e) => e.type === "usage.observed").data.counts.input,
    "40",
  );
  assert.ok(
    events.some(
      (e) =>
        e.type === "reasoning.completed" &&
        e.data.text === "Checked the result",
    ),
  );
  assert.ok(!JSON.stringify(events).includes("private"));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].callId, "c1");
  assert.equal(
    events.find((e) => e.type === "message.completed").data.text,
    "true",
  );
});
test("Codex uses the policy sandbox and registered native skill blocks, preserving message phase and child states", async (t) => {
  const { worker, events, run, dir } = await setup(t, { skills: true });
  await assert.rejects(
    run("skills", { backend: "codex", skills: ["../foreign"] }),
    /not permitted/,
  );
  await run("skills", {
    backend: "codex",
    skills: ["receipt-note"],
    requiredCapabilities: ["skills"],
  });
  assert.equal((await worker.completion).data.outcome, "succeeded");
  assert.deepEqual(
    events
      .filter((e) => e.type === "delegation.observed")
      .map((e) => e.data.status),
    ["running", "succeeded"],
  );
  assert.equal(
    events.find((e) => e.type === "message.delta").data.phase,
    "commentary",
  );
  const final = events.find(
    (e) => e.type === "message.completed" && e.data.phase === "final_answer",
  );
  assert.deepEqual(JSON.parse(final.data.text), {
    sandbox: "workspace-write",
    roots: [join(dir, "catalog", "receipt-note")],
    skills: [
      {
        type: "skill",
        name: "receipt-note",
        path: join(dir, "catalog", "receipt-note", "SKILL.md"),
      },
    ],
  });
});
test("Codex defaults to read-only and rejects mixing injected history with native resume", async (t) => {
  const { worker, events, run } = await setup(t);
  await assert.rejects(
    run("skills", {
      backend: "codex",
      nativeSessionId: "thread-A",
      history: [{ role: "user", content: "earlier" }],
    }),
    /resume or supplied history/,
  );
  await run("skills", { backend: "codex" });
  await worker.completion;
  assert.equal(
    JSON.parse(
      events.filter((e) => e.type === "message.completed").at(-1).data.text,
    ).sandbox,
    "read-only",
  );
});
test("Codex resumes by ID, keeps partial answers non-final and projects each sub-agent activity once", async (t) => {
  const { worker, events, run } = await setup(t);
  await run("resume with activity", {
    backend: "codex",
    nativeSessionId: "thread-A",
    requiredCapabilities: ["native-resume"],
  });
  assert.equal((await worker.completion).data.outcome, "succeeded");
  assert.deepEqual(
    events.filter((e) => e.type.startsWith("message."))
      .map(({ type, data }) => [type, data.phase, data.text]),
    [
      ["message.delta", "commentary", "Draft"],
      ["message.completed", "commentary", "Draft"],
      ["message.completed", "final_answer", "Final"],
    ],
  );
  assert.deepEqual(
    events.filter((e) => e.type === "delegation.observed")
      .map(({ data }) => [data.nativeChildId, data.phase, data.status]),
    [
      ["A", "started", "running"],
      ["B", "started", "running"],
      ["A", "updated", "running"],
      ["B", "ended", "interrupted"],
      ["A", "ended", "succeeded"],
    ],
  );
});
test("Codex projects final command output and both per-file and turn-wide patches; validates attachment content", async (t) => {
  const { worker, events, run } = await setup(t);
  await assert.rejects(run("", { backend: "codex", attachments: [] }));
  await assert.rejects(
    run("workspace", {
      backend: "codex",
      attachments: [{ ...contextBlocks[1], mediaType: "image/jpeg" }],
    }),
  );
  await assert.rejects(
    run("workspace", { backend: "codex", modeId: "review" }),
  );
  await run("workspace", {
    backend: "codex",
    attachments: contextBlocks,
    requiredCapabilities: ["image-input", "file-diffs", "terminal-output"],
  });
  assert.equal((await worker.completion).data.outcome, "succeeded");
  assert.deepEqual(
    JSON.parse(events.find((e) => e.type === "message.completed").data.text),
    ["Selection\nselected lines", "data:image/png;base64"],
  );
  assert.deepEqual(
    events
      .filter((e) => e.type === "terminal.output")
      .map((e) => [e.data.mode, e.data.text]),
    [
      ["delta", "part"],
      ["snapshot", "whole"],
    ],
  );
  assert.deepEqual(
    events
      .filter((e) => e.type === "diff.updated")
      .map((e) => [e.data.path, e.data.patch]),
    [
      ["note", "-old\n+new"],
      [undefined, "@@ unified @@"],
    ],
  );
});
test("Codex projects Tower-compatible web searches and public summaries without an index", async t => {
  const { worker, events, run } = await setup(t);
  await run("search and summary", { backend: "codex" });
  assert.equal((await worker.completion).data.outcome, "succeeded");
  assert.deepEqual(events.filter(e => e.type.startsWith("reasoning."))
    .map(e => [e.type, e.data.messageId, e.data.text]), [
      ["reasoning.delta", "reason:0", "Checking"], ["reasoning.completed", "reason:0", "Checked"],
    ]);
  assert.deepEqual(events.filter(e => e.type === "tool.completed").map(e => e.data), [
    { callId: "web", name: "webSearch", status: "succeeded", output: { resultCount: 1 } },
    { callId: "retry", name: "webSearch", status: "failed", output: { resultCount: 0 } },
  ]);
  assert.equal(events.find(e => e.type === "tool.started").data.input, "example");
});
test("Codex closes a completed native plan with a monotonic activity revision", async (t) => {
  const { worker, events, run } = await setup(t);
  await run("plan", { backend: "codex" });
  assert.equal((await worker.completion).data.outcome, "succeeded");
  assert.deepEqual(
    events.filter((e) => e.type === "activity.snapshot").map((e) => [e.data.revision, e.data.status, e.data.steps.map((step) => step.status)]),
    [[1, "running", ["running", "pending"]], [2, "running", ["succeeded", "succeeded"]]],
  );
  assert.deepEqual(events.filter((e) => e.type === "activity.delta").map((e) => e.data), [
    { activityId: "turn-plan", baseRevision: 2, revision: 3, changes: { status: "succeeded" } },
  ]);
});
