import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createKernelClient } from "../bindings/node/dist/index.mjs";

const root = resolve(import.meta.dirname, "..");
const binary = resolve(
  process.env.KERNEL_BIN ?? join(root, "target/debug/agent-kernel"),
);
for (const [code, outcome, expected, secret = true] of [
  ["answer.incomplete.length", "succeeded", "interrupted"],
  ["answer.incomplete.budget", "succeeded", "interrupted"],
  ["answer.incomplete.context", "succeeded", "interrupted"],
  ["answer.incomplete.turns", "succeeded", "interrupted"],
  ["answer.incomplete.length", "failed", "failed"],
  ["answer.incomplete.length", "cancelled", "cancelled"],
  ["answer.incomplete.length.draft", "succeeded", "succeeded", false],
]) {
  test(
    "Rust bridge " + code + " then " + outcome + " closes as " + expected,
    async (t) => {
      const dir = await mkdtemp(join(tmpdir(), "kernel-limits-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const config = join(dir, "kernel.json");
      const program = {
        command: process.execPath,
        args: [join(root, "test/fixtures/result-limits.mjs")],
      };
      await writeFile(
        config,
        JSON.stringify({
          workspaces: { test: dir },
          policies: {
            p: {
              backends: ["bridge-v1"],
              workspaces: ["test"],
              bridgeAgents: ["peer"],
              capabilities: ["stream"],
            },
          },
          backends: {},
          bridgeAgents: { peer: { program, capabilities: ["stream"] } },
          timeoutSeconds: 10,
        }),
      );
      const events = [];
      const client = await createKernelClient({
        binary,
        config,
        commitEvent: (e) => events.push(e),
      });
      t.after(() => client.close());
      await client.start({
        executionId: "e",
        epoch: "1",
        sessionId: "s",
        runId: "r",
        backend: "bridge-v1",
        agentRef: "peer",
        workspaceRef: "test",
        policyRef: "p",
        requiredCapabilities: [],
        input: JSON.stringify({ code, outcome, secret }),
      });
      const result = await client.completion;
      assert.equal(result.data.outcome, expected);
      assert.equal(result.data.cleanup, "confirmed");
      assert.equal(
        events.find((e) => e.type === "run.native_ended")?.data.outcome,
        expected === "cancelled" ? undefined : expected,
      );
      assert.equal(
        events.find((e) => e.type === "message.completed")?.data.text,
        "A partial answer.",
      );
      assert.equal(events.filter((e) => e.type === "run.closed").length, 1);
      assert.ok(
        events.some((e) => e.type === "diagnostic" && e.data.code === code),
      );
      assert.ok(!JSON.stringify(events).includes("PRIVATE_PROVIDER_DETAIL"));
    },
  );
}
