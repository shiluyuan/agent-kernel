// Explicit opt-in. Each scenario starts a real model request against the configured Codex account.
import { createKernelClient } from "../bindings/node/dist/index.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
const config = process.env.KERNEL_LIVE_CONFIG,
  model = process.env.KERNEL_MODEL,
  binary = resolve(process.env.KERNEL_BIN ?? "target/release/agent-kernel");
if (!config || !model)
  throw Error("KERNEL_LIVE_CONFIG and KERNEL_MODEL required");
async function turn(input, extra = {}, invokeTool) {
  const events = [],
    client = await createKernelClient({
      binary,
      config: resolve(config),
      commitEvent: (e) => events.push(e),
      invokeTool,
    });
  try {
    await client.start({
      executionId: randomUUID(),
      epoch: "1",
      sessionId: "live-test",
      runId: randomUUID(),
      input,
      backend: "codex",
      model,
      workspaceRef: "project",
      policyRef: "default",
      requiredCapabilities: [],
      ...extra,
    });
    const end = await client.completion;
    assert.equal(end.data.outcome, "succeeded", String(end.data.reason));
    assert.equal(end.data.cleanup, "confirmed");
    const answer = events
      .filter((e) => e.type === "message.completed")
      .map((e) => e.data.text)
      .join("\n");
    return {
      answer,
      nativeSessionId: events.find((e) => e.type === "runtime.session_bound")
        .data.nativeSessionId,
      events: events.length,
    };
  } finally {
    await client.close();
  }
}
const marker = "K-" + randomUUID().slice(0, 8);
const first = await turn(
  "Remember this reference for the next turn: " +
    marker +
    ". Reply only with ACK. Use no tools.",
);
assert.match(first.answer, /ACK/i);
const second = await turn(
  "Return the exact reference I gave you in my previous turn. No other text.",
  {
    nativeSessionId: first.nativeSessionId,
    requiredCapabilities: ["native-resume"],
  },
);
assert.equal(second.nativeSessionId, first.nativeSessionId);
assert.ok(second.answer.includes(marker));
console.log("Same-session recall and verified cleanup passed", model);
if (process.env.KERNEL_TRY_CALLBACK === "1") {
  const token = randomUUID();
  let calls = 0;
  const result = await turn(
    "Call the lookup tool with word=peach. Return the exact token it gives you.",
    {
      tools: [{ name: "lookup", transport: "callback" }],
      requiredCapabilities: ["callback-tools"],
    },
    (p) => {
      assert.equal(p.tool, "lookup");
      assert.equal(p.input.word, "peach");
      calls++;
      return { status: "succeeded", output: token };
    },
  );
  assert.equal(calls, 1);
  assert.ok(result.answer.includes(token));
  console.log("Native dynamic tool round trip passed", model);
}
