import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { createKernelClient } from "../bindings/node/index.mjs";
const root = fileURLToPath(new URL("../", import.meta.url)),
  binary = process.env.KERNEL_BIN ?? join(root, "target/debug/agent-kernel");
export async function setup(t, opts = {}) {
  const dir = await mkdtemp(join(tmpdir(), "ak-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const peer = (name, args = []) => ({
    command: process.execPath,
    args: [join(root, "test/fixtures/" + name + ".mjs"), ...args],
  });
  const config = join(dir, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { test: dir },
      policies: {
        p: {
          backends: ["codex", "acp-v1"],
          workspaces: ["test"],
          acpAgents: ["second"],
          capabilities: [
            "stream",
            "native-resume",
            "approval",
            "interaction",
            "callback-tools",
          ],
          tools: {
            lookup: {
              description: "lookup",
              inputSchema: {
                type: "object",
                required: ["word"],
                properties: { word: { type: "string" } },
                additionalProperties: false,
              },
            },
          },
        },
      },
      backends: {
        "acp-v1": peer("acp-peer", opts.peerArgs),
        codex: peer("codex-peer"),
      },
      acpAgents: { second: peer("acp-peer") },
      timeoutSeconds: opts.timeoutSeconds ?? 12,
    }),
  );
  const events = [];
  const worker = await createKernelClient({
    binary: resolve(binary),
    config,
    commitEvent: async (event) => {
      events.push(event);
      await opts.onEvent?.(event, worker);
    },
    invokeTool: opts.invokeTool,
  });
  t.after(() => worker.close());
  const run = (input, overrides = {}) =>
    worker.start({
      backend: "acp-v1",
      workspaceRef: "test",
      policyRef: "p",
      executionId: "ex",
      epoch: "epoch",
      sessionId: "s",
      runId: "r",
      input,
      requiredCapabilities: [],
      ...overrides,
    });
  return { events, worker, run };
}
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
test("capability mismatch fails before model input", async (t) => {
  const { events, worker, run } = await setup(t, { peerArgs: ["no-resume"] });
  await run("hi", { requiredCapabilities: ["native-resume"] });
  assert.equal((await worker.completion).data.outcome, "failed");
  assert.ok(!events.some((e) => e.type === "run.input_accepted"));
});
test("unregistered policies and ACP aliases are rejected", async (t) => {
  const { run } = await setup(t);
  await assert.rejects(run("hi", { agentRef: "other" }));
  await assert.rejects(run("hi", { policyRef: "other" }));
});
test("cancel expires open approvals, reaps the child, and rejects stale replies", async (t) => {
  const { events, worker, run } = await setup(t);
  await run("permissions");
  await until(
    () => events.filter((e) => e.type === "approval.requested").length === 2,
  );
  await worker.cancel();
  const end = await worker.completion;
  assert.deepEqual(end.data, { outcome: "cancelled", cleanup: "confirmed" });
  assert.equal(events.filter((e) => e.type === "approval.expired").length, 2);
  await assert.rejects(
    worker.resolveApproval(
      events.find((e) => e.type === "approval.requested").data.requestId,
      "yes",
    ),
  );
});
test("exit before native completion is a failed run even with confirmed cleanup", async (t) => {
  const { worker, run } = await setup(t);
  await run("crash");
  assert.equal((await worker.completion).data.outcome, "failed");
});
test("deadline interrupts a silent agent", async (t) => {
  const { worker, run } = await setup(t, { timeoutSeconds: 1 });
  await run("wait");
  const end = await worker.completion;
  assert.equal(end.data.outcome, "interrupted");
  assert.match(end.data.reason, /deadline/);
});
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
async function until(predicate) {
  for (let i = 0; i < 700 && !predicate(); i++)
    await new Promise((r) => setTimeout(r, 10));
  assert.ok(predicate(), "timed out waiting for event");
}
test("two independent background workers can wait for approvals while a third conversation completes", async (t) => {
  const first = await setup(t),
    second = await setup(t),
    chat = await setup(t);
  await Promise.all([
    first.run("permissions"),
    second.run("permissions"),
    chat.run("foreground"),
  ]);
  await until(
    () =>
      first.events.some((e) => e.type === "approval.requested") &&
      second.events.some((e) => e.type === "approval.requested"),
  );
  assert.equal((await chat.worker.completion).data.outcome, "succeeded");
  assert.ok(!first.events.some((e) => e.type === "run.closed"));
  await Promise.all([first.worker.cancel(), second.worker.cancel()]);
  assert.equal((await first.worker.completion).data.outcome, "cancelled");
  assert.equal((await second.worker.completion).data.outcome, "cancelled");
});
test("durable store failure before the session barrier prevents prompt execution", async (t) => {
  const { worker, events, run } = await setup(t, {
    onEvent(e) {
      if (e.type === "runtime.session_bound")
        throw Error("simulated database failure");
    },
  });
  await run("hi");
  await assert.rejects(worker.completion, /database failure/);
  assert.ok(!events.some((e) => e.type === "run.input_accepted"));
});
test("same execution accepts identical start and rejects conflicting input", async (t) => {
  const { worker, run } = await setup(t);
  await run("wait");
  await run("wait");
  await assert.rejects(run("different"), (e) => e.kind === "identity_conflict");
  await worker.cancel();
  assert.equal((await worker.completion).data.outcome, "cancelled");
});
test("SIGTERM shuts down the registered process group", async (t) => {
  const { events, worker, run } = await setup(t);
  await run("wait");
  await until(() => events.some((e) => e.type === "runtime.session_bound"));
  const pid = events.find((e) => e.type === "runtime.process_bound").data.pid;
  process.kill(worker.pid, "SIGTERM");
  await until(() => !existsSync("/proc/" + pid));
  await worker.completion.catch(() => {});
});
