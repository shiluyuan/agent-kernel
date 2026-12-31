import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createKernelServer, createSessionContext } from "../bindings/node/dist/index.mjs";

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
  await t.test("Wasm and native keep the same whole JSON turns", async () => {
    const history = [
      { id: "0", user: "起点", assistant: "工具" },
      { id: "1", user: '引号"\\\n', assistant: "回复🔬", agentId: "peer" },
      { id: "2", user: "最后", assistant: "终点" },
    ];
    const sdk = createSessionContext({
      ...identity,
      tenantId: "tenant",
      subjectId: revisions.actorId,
    });
    for (const turn of history) sdk.append(turn);
    const spec = {
      ...identity,
      executionId: randomUUID(),
      runId: randomUUID(),
      epoch: "1",
      requiredCapabilities: [],
      input: "current",
    };
    const full = (await sdk.prepare(spec)).execution.history;
    const cutoff = Buffer.byteLength(JSON.stringify(full.slice(2)));
    const client = await service.createClient({ commitEvent: () => assert.fail() });
    try {
      for (const [maxBytes, maxMessages, kept] of [
        [cutoff, 6, 2],
        [cutoff - 1, 6, 1],
        [cutoff, 3, 1],
        [2, 0, 0],
      ]) {
        const { stats } = await sdk.prepare(spec, { maxBytes, maxMessages });
        const preview = await client.preview({
          ...spec,
          contextPlan: {
            ...revisions,
            turns: history,
            budget: { ...budget, maxHistoryBytes: maxBytes, maxMessages },
          },
        });
        assert.equal(preview.valid, true);
        const report = preview.contextReport;
        assert.equal(stats.keptTurns, kept);
        assert.equal(report.keptTurns, stats.keptTurns);
        assert.equal(report.messages, stats.messages);
        assert.equal(report.omittedTurns, stats.omittedTurns);
        // Empty history is omitted by the worker, serialized as [] by the SDK.
        assert.equal(report.historyBytes, kept ? stats.bytes : 0);
      }
    } finally {
      await client.close();
    }
  });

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
