import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { setup } from "./support/worker.mjs";
import { createCanonicalEventLog } from "../bindings/node/dist/index.mjs";

const spec = {
  backend: "codex",
  input: "callback",
  workspaceRef: "test",
  policyRef: "p",
  executionId: "ex",
  epoch: "epoch",
  sessionId: "s",
  runId: "r",
  requiredCapabilities: [],
  tools: [{ name: "lookup", transport: "callback" }],
};

for (const [tool, global, success] of [
  [50, 1000, false],
  [1000, 50, false],
  [1000, 1000, true],
]) {
  test(
    "preflight and execution agree on callback deadline " + [tool, global],
    async (t) => {
      let invoked = 0;
      const { worker, events } = await setup(t, {
        toolDescriptor: { kind: "callback", timeoutMs: tool },
        workerToolTimeoutMs: global,
        async invokeTool() {
          invoked++;
          await delay(220);
          return { status: "succeeded", output: "ok" };
        },
      });
      const check = await worker.preview(spec);
      assert.equal(check.valid, true);
      assert.equal(check.tools[0].timeoutMs, Math.min(tool, global));
      const invalid = await worker.preview({ ...spec, policyRef: "untrusted" });
      assert.equal(invalid.valid, false);
      assert.deepEqual(Object.keys(invalid).sort(), ["reason", "valid"]);
      assert.equal(events.length, 0);
      assert.equal(invoked, 0);
      await worker.start(spec);
      const end = await worker.completion;
      assert.equal(end.data.cleanup, "confirmed");
      assert.equal(invoked, 1);
      assert.equal(
        events.find((e) => e.type === "message.completed").data.text,
        String(success),
      );
      const log = createCanonicalEventLog(spec);
      for (const event of events) log.record(event);
      assert.equal(log.snapshot().closed, true);
    },
  );
}
