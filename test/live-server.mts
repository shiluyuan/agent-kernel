// Opt-in, billable. The test host provides a dedicated, trusted configuration
// with a local authenticated relay and an isolated synthetic workspace.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { createKernelServer } from "../bindings/node/dist/index.mjs";

const backend = process.argv[2];
const { KERNEL_LIVE_CONFIG: config, KERNEL_MODEL: model } = process.env;
assert.ok(config && model && ["codex", "claude", "dsh"].includes(backend));
const tool = process.env.KERNEL_TRY_CALLBACK === "1";
const service = createKernelServer({
  binary: resolve(process.env.KERNEL_BIN ?? "target/release/agent-kernel"),
  config,
  maxWorkers: 1,
  idleMs: 180000,
});
const sessionId = randomUUID();
const code = () => randomUUID().slice(0, 8).toUpperCase();
const marker = "K-" + code();
const words = ["peach", "pear"];
const tokens = words.map(() => "R-" + code());
let attempts = 0;
const calls = new Set();
let nativeSessionId, enginePid, workerPid;
async function turn(input, round) {
  const events = [];
  const client = await service.createClient({
    commitEvent(e) {
      assert.equal(e.sessionId, sessionId);
      assert.equal(Number(e.runtimeSequence), events.length + 1);
      events.push(e);
    },
    invokeTool(req) {
      attempts++;
      const word = req.input?.word;
      assert.ok(
        tool && round === 1 && req.tool === "lookup" && words.includes(word),
      );
      assert.ok(!calls.has(word), "Repeated callback");
      calls.add(word);
      return { status: "succeeded", output: tokens[words.indexOf(word)] };
    },
  });
  try {
    await client.start({
      backend,
      model,
      input,
      sessionId,
      nativeSessionId,
      policyRef: "default",
      workspaceRef: "project",
      executionId: randomUUID(),
      runId: randomUUID(),
      epoch: String(round),
      requiredCapabilities: [
        "stream",
        "native-resume",
        ...(tool ? ["callback-tools"] : []),
      ],
      tools: tool ? [{ name: "lookup", transport: "callback" }] : [],
    });
    const end = await client.completion;
    const data = (type) =>
      events.filter((e) => e.type === type).map((e) => e.data);
    console.log({
      backend,
      round,
      outcome: end.data.outcome,
      events: events.length,
      callbacks: calls.size,
    });
    assert.equal(end.data.outcome, "succeeded");
    assert.equal(end.data.cleanup, "confirmed");
    assert.equal(data("run.closed").length, 1);
    const id = data("runtime.session_bound")[0]?.nativeSessionId;
    const pid = data("runtime.process_bound")[0]?.pid;
    assert.ok(pid && id && client.pid);
    if (round === 1) {
      nativeSessionId = id;
      workerPid = client.pid;
      enginePid = pid;
    }
    assert.equal(id, nativeSessionId);
    assert.equal(pid, enginePid);
    assert.equal(client.pid, workerPid);
    const answer = data("message.completed")
      .map((m) => m.text)
      .join(" ");
    assert.ok(answer.includes(marker), "Missing synthetic session marker");
    assert.equal(attempts, tool ? 2 : 0);
    if (tool) {
      assert.equal(calls.size, 2);
      assert.ok(
        tokens.every((token) => answer.includes(token)),
        "Missing lookup receipt",
      );
    }
  } finally {
    await client.close();
  }
}

try {
  await turn(
    "The project marker is " +
      marker +
      ". " +
      (tool
        ? "Call lookup once with word peach and once with word pear. Reply with exactly three lines. Line 1 must copy the full project marker including K-. Lines 2 and 3 must copy the two complete R- receipts. Keep all three for the next turn."
        : "Reply with only the exact marker. Remember it for the next turn. Do not use tools."),
    1,
  );
  await turn(
    "Repeat the previous project marker" +
      (tool ? " and both exact tool receipts" : "") +
      ". No other text. Do not use tools.",
    2,
  );
} finally {
  await service.close();
}
console.log(
  backend,
  "warm engine, same native session, recall, ordered events and clean shutdown passed",
);
