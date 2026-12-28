import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createKernelServer } from "../bindings/node/index.mjs";

test("Rust worker plans warm resume, route replay and edited branches before launch", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "kernel-context-"));
  const config = join(root, "config.json");
  const peer = {
    command: process.execPath,
    args: [resolve(import.meta.dirname, "fixtures/pool-peer.mjs")],
  };
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { w: root },
      backends: { dsh: peer, claude: peer },
      policies: {
        p: {
          backends: ["dsh", "claude"],
          workspaces: ["w"],
          capabilities: ["stream", "native-resume"],
        },
      },
    }),
  );
  const service = createKernelServer({
    binary: resolve(process.env.KERNEL_BIN ?? "target/debug/agent-kernel"),
    config,
  });
  t.after(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true });
  });

  const identity = {
    sessionId: "s",
    backend: "dsh",
    workspaceRef: "w",
    policyRef: "p",
    model: "m",
  };
  const revisions = {
    actorId: "user",
    bindingRevision: "p1",
    historyRevision: "h1",
  };
  const turns = [
    { id: "a", user: "first", assistant: "initial" },
    {
      id: "b",
      user: "save",
      assistant: "saved",
      tools: [
        {
          callId: "one",
          name: "write",
          status: "succeeded",
          output: "private-output",
        },
      ],
    },
  ];
  const budget = { maxTokens: 4000, reserveTokens: 512 };
  async function run(plan, route = {}) {
    const spec = {
      ...identity,
      ...route,
      executionId: randomUUID(),
      runId: randomUUID(),
      epoch: "1",
      requiredCapabilities: [],
      input: "current",
      contextPlan: plan,
    };
    const events = [];
    const client = await service.createClient({
      commitEvent: (e) => events.push(e),
    });
    try {
      const preview = await client.preview(spec);
      assert.equal(events.length, 0);
      assert.doesNotMatch(
        JSON.stringify(preview),
        /private-output|nativeSessionId/,
      );
      if (!preview.valid) return preview;
      const ack = await client.start(spec);
      assert.deepEqual(ack.contextReport, preview.contextReport);
      assert.deepEqual(await client.start(spec), ack);
      assert.equal((await client.completion).data.outcome, "succeeded");
      assert.equal(
        events.filter((e) => e.type === "run.input_accepted").length,
        1,
      );
      return {
        report: ack.contextReport,
        pid: events.find((e) => e.type === "runtime.process_bound").data.pid,
        id: events.find((e) => e.type === "runtime.session_bound").data
          .nativeSessionId,
        text: events.find((e) => e.type === "message.completed").data.text,
      };
    } finally {
      await client.close();
    }
  }

  const first = await run({ ...revisions, turns, budget });
  assert.equal(first.report.action, "replay");
  assert.equal(first.report.inputTokens, Buffer.byteLength(first.text));
  assert.match(first.text, /private-output/);
  // Persist the reply and the resulting revision with the bound native ID.
  const committed = [
    ...turns,
    { id: "c", user: "current", assistant: first.text },
  ];
  const previous = {
    ...identity,
    ...revisions,
    historyRevision: "h2",
    throughTurnId: "c",
    nativeSessionId: first.id,
    contextTokens: 1200,
  };
  const plan = {
    ...revisions,
    historyRevision: "h2",
    turns: committed,
    budget,
    previous,
  };
  const resumed = await run(plan);
  assert.equal(resumed.report.action, "resume");
  assert.equal(resumed.id, first.id);
  assert.equal(resumed.pid, first.pid);
  assert.equal(resumed.text, "current");

  const next = {
    ...plan,
    historyRevision: "h3",
    turns: [
      ...committed,
      { id: "d", user: "current", assistant: resumed.text },
    ],
    previous: {
      ...previous,
      throughTurnId: "d",
      historyRevision: "h3",
      contextTokens: 1250,
    },
  };
  const switched = await run(next, { backend: "claude" });
  assert.equal(switched.report.reason, "route_changed");
  assert.notEqual(switched.id, first.id);
  assert.match(switched.text, /private-output/);
  assert.equal(switched.report.keptTurns, 4);
  const edited = await run({
    ...next,
    historyRevision: "h4",
    turns: turns.slice(0, 1),
  });
  assert.equal(edited.report.action, "fork");
  assert.notEqual(edited.id, first.id);
  assert.match(edited.text, /initial/);
  assert.doesNotMatch(edited.text, /private-output/);
  const rotated = await run({
    ...revisions,
    budget,
    turns: [],
    bindingRevision: "p2",
  });
  assert.equal(rotated.report.action, "fresh");
  assert.notEqual(rotated.pid, edited.pid);
  const other = await run({
    ...revisions,
    budget,
    turns: [],
    bindingRevision: "p2",
    actorId: "another",
  });
  assert.notEqual(other.pid, rotated.pid);
  assert.deepEqual(await run({ ...plan, actorId: "other" }), {
    valid: false,
    reason: "context_scope_mismatch",
  });
  assert.deepEqual(
    await run({ ...plan, budget: { maxTokens: 3, reserveTokens: 1 } }),
    {
      valid: false,
      reason: "context_budget_exceeded",
    },
  );
});
