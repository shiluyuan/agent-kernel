// Opt-in real model smoke. The model account and workspace come from the supplied deployment policy.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { createKernelClient } from "../bindings/node/dist/index.mjs";
const backend = process.argv[2],
  config = process.env.KERNEL_LIVE_CONFIG,
  model = process.env.KERNEL_MODEL;
if (!["codex", "dsh"].includes(backend) || !config || !model)
  throw Error("Set KERNEL_LIVE_CONFIG and KERNEL_MODEL; select codex or dsh.");
const facts = [],
  code = randomUUID().slice(0, 8),
  token = randomUUID().slice(0, 12),
  followup = randomUUID();
let turn,
  calls = 0;
const client = await createKernelClient({
  config: resolve(config),
  binary: resolve(process.env.KERNEL_BIN ?? "target/release/agent-kernel"),
  commitEvent(e) {
    facts.push(e);
    if (e.type === "run.input_accepted") turn = e.data.nativeTurnId;
  },
  async invokeTool(p) {
    assert.equal(p.tool, "lookup");
    assert.equal(p.input.word, "orchid");
    calls++;
    if (backend === "codex") {
      const text =
        "Also append the exact code " + code + " to the final answer.";
      assert.equal(
        (await client.steerAndWait(turn, text, followup)).state,
        "accepted",
      );
      assert.equal(
        (await client.steer(turn, text, followup)).state,
        "accepted",
      );
    }
    return { status: "succeeded", output: token };
  },
});
try {
  await client.start({
    executionId: randomUUID(),
    epoch: "1",
    runId: randomUUID(),
    sessionId: randomUUID(),
    backend,
    workspaceRef: "project",
    policyRef: "default",
    model,
    requiredCapabilities: [
      "stream",
      "system-prompt",
      "callback-tools",
      ...(backend === "codex" ? ["steer"] : []),
    ],
    tools: [{ name: "lookup", transport: "callback" }],
    history:
      backend === "dsh"
        ? [{ role: "user", content: "My reference code is " + code }]
        : [],
    systemPrompt:
      "Use the lookup tool when requested, report its actual result and honor user updates.",
    input:
      "Call lookup exactly once with word orchid. Return its receipt" +
      (backend === "dsh" ? " and my earlier reference code." : "."),
  });
  const end = await client.completion;
  assert.equal(end.data.outcome, "succeeded", JSON.stringify(end.data));
  assert.equal(end.data.cleanup, "confirmed");
  assert.equal(calls, 1);
  const final = facts
    .filter((e) => e.type === "message.completed")
    .at(-1)?.data;
  assert.ok(final?.text.includes(token) && final.text.includes(code));
  assert.ok(
    facts.some(
      (e) => e.type === "message.delta" && e.data.messageId === final.messageId,
    ),
  );
  if (backend === "codex")
    assert.equal(facts.filter((e) => e.type === "input.receipt").length, 1);
  if (backend === "dsh") {
    const opened = facts.filter((e) => e.type === "activity.snapshot");
    const closed = facts.filter((e) => e.type === "activity.delta");
    const started = facts.filter((e) => e.type === "tool.started" && e.data.name === "lookup");
    console.log({ snapshots: opened.length, updates: closed.length, starts: started.length });
    assert.ok(opened.some((e) => e.data.kind === "plan"), "Missing native DSH turn");
    assert.ok(opened.some((e) => e.data.kind === "step"), "Missing native DSH step");
    assert.equal(new Set(opened.map((e) => e.data.activityId)).size, opened.length);
    assert.equal(closed.length, opened.length);
    for (const {data, runtimeSequence} of opened) {
      const end = closed.find((e) => e.data.activityId === data.activityId);
      assert.ok(end && BigInt(end.runtimeSequence) > BigInt(runtimeSequence));
      assert.equal(end.data.baseRevision, data.revision);
      assert.equal(end.data.changes.status, "succeeded");
    }
    assert.equal(started.length, 1);
    const results = facts.filter((e) =>
      e.type === "tool.completed" && e.data.callId === started[0].data.callId);
    assert.equal(results.length, 1);
    assert.equal(results[0].data.status, "succeeded");
  }
  console.log(
    backend,
    model,
    "passed real tool, public stream and input checks",
  );
} finally {
  await client.close();
}
