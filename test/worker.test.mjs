import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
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
  const skillDir = join(dir, "catalog", "receipt-note");
  if (opts.skills) {
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, "SKILL.md"), "# Receipt");
  }
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { test: dir },
      policies: {
        p: {
          backends: ["codex", "acp-v1", ...(opts.custom ? ["bridge-v1"] : [])],
          bridgeAgents: opts.custom ? ["desk"] : [],
          sessionModes: ["review"],
          workspaces: ["test"],
          acpAgents: ["second"],
          ...(opts.skills
            ? {
                codexSandbox: "workspace-write",
                skills: { "receipt-note": join(skillDir, "SKILL.md") },
              }
            : {}),
          capabilities: [
            "stream",
            "native-resume",
            "approval",
            "interaction",
            "callback-tools",
            "steer",
            "skills",
            "file-diffs",
            "terminal-output",
            "session-options",
            "image-input",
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
      bridgeAgents: opts.custom
        ? {
            desk: {
              program: peer("custom-bridge"),
              capabilities: [
                "stream",
                "terminal-output",
                "callback-tools",
                ...(opts.customApproval ? ["approval"] : []),
              ],
            },
            hidden: {
              program: peer("custom-bridge"),
              capabilities: ["stream"],
            },
          }
        : {},
      timeoutSeconds: opts.timeoutSeconds ?? 12,
    }),
  );
  const events = [];
  const worker = await createKernelClient({
    binary: resolve(binary),
    config,
    closeTimeoutMs: opts.closeTimeoutMs,
    commitEvent: async (event, signal) => {
      events.push(event);
      await opts.onEvent?.(event, worker, signal);
    },
    invokeTool: opts.invokeTool,
  });
  t.after(() => (opts.afterClose ? opts.afterClose(worker) : worker.close()));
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
  return { events, worker, run, dir };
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

test("in-turn input is idempotent and only native receipts can confirm delivery", async (t) => {
  const { worker, run, events } = await setup(t);
  await run("hold", { backend: "codex", requiredCapabilities: ["steer"] });
  await until(() => events.some((e) => e.type === "run.input_accepted"));
  await assert.rejects(
    worker.steer("old-turn", "hello", "one"),
    (e) => e.kind === "stale_turn",
  );
  for (const [id, text, state] of [
    ["one", "hello", "accepted"],
    ["two", "reject", "rejected"],
    ["three", "wrong reply", "unconfirmed"],
    ["four", "finish", "accepted"],
  ]) {
    assert.equal((await worker.steer("turn-A", text, id)).state, "submitted");
    await until(() =>
      events.some(
        (e) => e.type === "input.receipt" && e.data.clientRequestId === id,
      ),
    );
    assert.equal((await worker.steer("turn-A", text, id)).state, state);
    await assert.rejects(
      worker.steer("turn-A", "conflicting input", id),
      (e) => e.kind === "identity_conflict",
    );
  }
  assert.equal((await worker.completion).data.outcome, "succeeded");
  assert.equal(events.filter((e) => e.type === "input.receipt").length, 4);
  assert.deepEqual(await worker.steerAndWait("turn-A", "finish", "four"), {
    state: "accepted",
  });
  await assert.rejects(
    worker.steer("turn-A", "late", "five"),
    (e) => e.kind === "turn_closed",
  );
});
test("transport loss during native steering records uncertainty before closure", async (t) => {
  const { worker, run, events } = await setup(t);
  await run("hold", { backend: "codex" });
  await until(() => events.some((e) => e.type === "run.input_accepted"));
  await worker.steer("turn-A", "lose connection", "lost");
  assert.equal((await worker.completion).data.outcome, "failed");
  assert.equal(
    events.find((e) => e.type === "input.receipt").data.state,
    "unconfirmed",
  );
  assert.equal(
    (await worker.steer("turn-A", "lose connection", "lost")).state,
    "unconfirmed",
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

const contextBlocks = [
  { kind: "text", label: "Selection", text: "selected lines" },
  {
    kind: "image",
    mediaType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGNkYPjPQApgIkn1qIZRDUNKAwA+MAEfWiW9ygAAAABJRU5ErkJggg==",
  },
];

test("policy catalog and custom bridge isolate aliases and invoke a registered host tool", async (t) => {
  const { worker, events, run, dir } = await setup(t, {
    custom: true,
    invokeTool: (p) => ({
      status: "succeeded",
      output: p.input.word + " result",
    }),
  });
  const { backends } = await worker.catalog("p", "test");
  assert.deepEqual(
    backends.map((x) => [x.backend, x.agentRef]),
    [
      ["codex", undefined],
      ["acp-v1", undefined],
      ["acp-v1", "second"],
      ["bridge-v1", "desk"],
    ],
  );
  assert.ok(!JSON.stringify(backends).includes(dir));
  assert.equal(backends.at(-1).available, true);
  assert.deepEqual(backends.at(-1).capabilities.sort(), [
    "callback-tools",
    "stream",
    "terminal-output",
  ]);
  await assert.rejects(worker.catalog("p", "unlisted"));
  await assert.rejects(
    run("custom", { backend: "bridge-v1", agentRef: "hidden" }),
  );
  await assert.rejects(
    run("custom", {
      backend: "bridge-v1",
      agentRef: "desk",
      requiredCapabilities: ["image-input"],
    }),
  );
  await run("custom", {
    backend: "bridge-v1",
    agentRef: "desk",
    tools: [{ name: "lookup", transport: "callback" }],
  });
  assert.equal((await worker.completion).data.outcome, "succeeded");
  assert.equal(
    events.find((e) => e.type === "message.completed").data.text,
    "custom result",
  );
  assert.equal(
    events.find((e) => e.type === "terminal.output").data.text,
    "done",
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

for (const [burst, action] of [
  ["burst-count", "recover"],
  ["burst-bytes", "recover"],
  ["burst-count", "cancel"],
  ["burst-bytes", "timeout"],
]) {
  test(
    "full event window: " + burst + " / " + action,
    { timeout: 45000 },
    async (t) => {
      let delayed = false;
      const { worker, events, run } = await setup(t, {
        custom: true,
        timeoutSeconds: 40,
        async onEvent(event, client) {
          if (event.type !== "message.delta" || delayed) return;
          delayed = true;
          // Hold the first durable commit while the native process produces the full burst.
          await new Promise((done) =>
            setTimeout(done, action === "timeout" ? 18000 : 1000),
          );
          if (action === "cancel") await client.cancel();
        },
      });
      await run(burst, { backend: "bridge-v1", agentRef: "desk" });
      const end = await worker.completion;
      assert.ok(delayed);
      assert.equal(end.data.cleanup, "confirmed");
      assert.equal(
        end.data.outcome,
        { recover: "succeeded", cancel: "cancelled", timeout: "interrupted" }[
          action
        ],
      );
      assert.deepEqual(
        events.map((e) => Number(e.runtimeSequence)),
        events.map((_, i) => i + 1),
      );
      if (action === "timeout")
        assert.equal(end.data.reason, "host acknowledgement window timed out");
      const chunks = events.filter((e) => e.type === "message.delta");
      if (action === "recover") {
        assert.equal(chunks.length, burst === "burst-count" ? 2160 : 160);
        if (burst === "burst-count")
          assert.ok(chunks.every((e, i) => e.data.text === String(i)));
      } else assert.ok(chunks.length < (burst === "burst-count" ? 2160 : 160));
    },
  );
}

test(
  "a full event window can accept a pending approval before the host resumes ACKs",
  { timeout: 45000 },
  async (t) => {
    const { worker, events, run } = await setup(t, {
      custom: true,
      customApproval: true,
      timeoutSeconds: 40,
      async onEvent(event, client) {
        if (event.type === "approval.requested") {
          // Hold the commit (and its ACK) while the bridge fills the ordinary window.
          await new Promise((done) => setTimeout(done, 1000));
          await client.resolveApproval(event.data.requestId, "yes", "decision");
        }
      },
    });
    await run("burst-approval", {
      backend: "bridge-v1",
      agentRef: "desk",
      requiredCapabilities: ["approval"],
    });
    const closed = await worker.completion;
    assert.equal(closed.data.outcome, "succeeded");
    assert.equal(closed.data.cleanup, "confirmed");
    assert.equal(events.filter((e) => e.type === "message.delta").length, 2160);
    const resolution = events.filter((e) => e.type === "approval.resolved");
    assert.equal(resolution.length, 1);
    assert.ok(Number(resolution[0].runtimeSequence) >= 2048);
  },
);

test(
  "bounded close shares its deadline and retains the last durable cursor",
  { timeout: 8000 },
  async (t) => {
    let release, entered, signal, childPid;
    const hit = new Promise((r) => (entered = r)),
      gate = new Promise((r) => (release = r));
    const { worker, run, events } = await setup(t, {
      closeTimeoutMs: 200,
      afterClose: () => {},
      onEvent: async (e, _worker, s) => {
        if (e.type === "runtime.process_bound") {
          signal = s;
          childPid = e.data.pid;
          entered();
          await gate;
        }
      },
    });
    try {
      await run("wait");
      await hit;
      const a = worker.close(),
        b = worker.close();
      const [first, second, completion] = await Promise.allSettled([
        a,
        b,
        worker.completion,
      ]);
      assert.equal(first.status, "rejected");
      const err = first.reason;
      assert.equal(err.name, "KernelCloseTimeoutError");
      assert.equal(err.committedThrough, "1");
      assert.equal(err.acknowledgedThrough, "1");
      assert.equal(err.executionId, "ex");
      assert.equal(err.epoch, "epoch");
      assert.equal(second.reason, err);
      assert.equal(completion.reason, err);
      assert.equal(signal.aborted, true);
      await until(
        () =>
          !existsSync("/proc/" + worker.pid) &&
          !existsSync("/proc/" + childPid),
      );
      release();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(events.length, 2);
    } finally {
      release();
      await worker.close().catch(() => {});
    }
  },
);
for (const stage of ["runtime.process_bound", "runtime.session_bound"]) {
  test(
    "slow binding interrupts before input at " + stage,
    { timeout: 24000 },
    async (t) => {
      const { worker, run, events, dir } = await setup(t, {
        peerArgs: ["trace-prompt"],
        timeoutSeconds: 22,
        onEvent: async (event) => {
          if (event.type === stage)
            await new Promise((r) => setTimeout(r, 15800));
        },
      });
      await run("wait");
      const end = await worker.completion;
      assert.deepEqual(end.data, {
        outcome: "interrupted",
        cleanup: "confirmed",
        reason: "host acknowledgement timed out: " + stage,
      });
      assert.ok(!events.some((e) => e.type === "run.input_accepted"));
      assert.equal(existsSync(join(dir, "received-prompt")), false);
    },
  );
}

test("close during start waits for the start receipt and commits the cancelled terminal", async (t) => {
  const { worker, run } = await setup(t);
  const start = run("wait");
  const closing = worker.close();
  await start;
  await closing;
  assert.equal((await worker.completion).data.outcome, "cancelled");
});
test("cancelling a delayed native binding never delivers the prompt", async (t) => {
  let release, entered;
  const gate = new Promise((r) => (release = r)),
    hit = new Promise((r) => (entered = r));
  const { worker, run, dir } = await setup(t, {
    peerArgs: ["trace-prompt"],
    onEvent: async (e) => {
      if (e.type === "runtime.session_bound") {
        entered();
        await gate;
      }
    },
  });
  await run("wait");
  await hit;
  try {
    await worker.cancel();
  } finally {
    release();
  }
  assert.equal((await worker.completion).data.outcome, "cancelled");
  assert.equal(existsSync(join(dir, "received-prompt")), false);
});
test("a delayed but durable native binding delivers the prompt", async (t) => {
  const { worker, run, dir } = await setup(t, {
    peerArgs: ["trace-prompt"],
    onEvent: async (e) => {
      if (e.type === "runtime.session_bound")
        await new Promise((r) => setTimeout(r, 40));
    },
  });
  await run("hello");
  assert.equal((await worker.completion).data.outcome, "succeeded");
  assert.equal(existsSync(join(dir, "received-prompt")), true);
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
