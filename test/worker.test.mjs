import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { setup, until } from "./support/worker.mjs";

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
test("prompt injection is idempotent and is delivered through the model-facing turn", async (t) => {
  const { worker, run, events } = await setup(t);
  await run("hold", { backend: "codex", requiredCapabilities: ["prompt-injection"] });
  await until(() => events.some((e) => e.type === "run.input_accepted"));
  assert.deepEqual(await worker.injectPrompt("queued", "inject-one"), {
    state: "deferred",
  });
  assert.ok(["deferred", "accepted"].includes(
    (await worker.injectPrompt("queued", "inject-one")).state,
  ));
  await assert.rejects(
    worker.injectPrompt("different", "inject-one"),
    (e) => e.kind === "identity_conflict",
  );
  await worker.injectPrompt("finish", "inject-finish");
  await until(() => events.some((e) => e.type === "prompt.injection"));
  assert.equal(
    events.find((e) => e.type === "prompt.injection").data.state,
    "accepted",
  );
  assert.equal((await worker.completion).data.outcome, "succeeded");
});
test("policy catalog and custom bridge isolate aliases and invoke a registered host tool", async (t) => {
  const { worker, events, run, dir } = await setup(t, {
    custom: true,
    invokeTool: (p) => ({
      status: "succeeded",
      output: p.input.word + " result",
    }),
  });
  const catalog = await worker.catalog("p", "test");
  const { backends } = catalog;
  assert.equal(catalog.catalogVersion, 1);
  assert.deepEqual(catalog.tools, [
    {
      name: "lookup",
      description: "lookup",
      inputSchema: {
        type: "object",
        required: ["word"],
        properties: { word: { type: "string" } },
        additionalProperties: false,
      },
      transport: "callback",
      requiredCapability: "callback-tools",
    },
  ]);
  assert.deepEqual(catalog.mcpServers, []);
  assert.deepEqual(catalog.skills, []);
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

test("catalog exposes optional tool boundary metadata without exposing implementation details", async (t) => {
  const { worker } = await setup(t, {
    toolDescriptor: {
      kind: "callback",
      sideEffects: ["read"],
      approval: "never",
      sandbox: "read-only",
      timeoutMs: 5000,
      idempotency: "request",
      version: "lookup-v1",
      owner: "mri-service",
    },
  });
  const catalog = await worker.catalog("p", "test");
  assert.deepEqual(catalog.tools[0].descriptor, {
    kind: "callback",
    sideEffects: ["read"],
    approval: "never",
    sandbox: "read-only",
    timeoutMs: 5000,
    idempotency: "request",
    version: "lookup-v1",
    owner: "mri-service",
  });
});

test("tool policy denies a selected tool before the harness starts", async (t) => {
  const { worker, run } = await setup(t, {
    toolDescriptor: {
      kind: "callback",
      policy: "deny",
    },
  });
  const catalog = await worker.catalog("p", "test");
  assert.equal(catalog.tools[0].descriptor.policy, "deny");
  await assert.rejects(
    run("custom", {
      backend: "codex",
      tools: [{ name: "lookup", transport: "callback" }],
    }),
    /tool denied by policy/,
  );
});

test("a store callback cannot manufacture a terminal frame or alter the real outcome", async (t) => {
  let forged = false, original;
  const { worker, run } = await setup(t, {
    async onEvent(event) {
      if (event.type === "run.input_accepted") {
        forged = true;
        event.type = "run.closed";
        event.data = { outcome: "failed", cleanup: "confirmed" };
      } else if (event.type === "run.closed") {
        original = structuredClone(event);
        await Promise.resolve();
        event.runtimeSequence = "1";
        event.data.outcome = "interrupted";
        event.data.cleanup = "unconfirmed";
      }
    },
  });
  await run("hello");
  const end = await worker.completion;
  assert.ok(forged);
  assert.equal(original?.data.outcome, "succeeded");
  assert.deepEqual(end, original);
});

test("steering uses the native receipt even when the store rewrites its key and state", async (t) => {
  let rewritten = false;
  const { worker, run, events } = await setup(t, {
    onEvent(event) {
      if (event.type !== "input.receipt") return;
      rewritten = true;
      event.data.clientRequestId = "forged";
      event.data.nativeTurnId = "foreign";
      event.data.state = "rejected";
    },
  });
  await run("hold", { backend: "codex", requiredCapabilities: ["steer"] });
  await until(() => events.some(e => e.type === "run.input_accepted"));
  const finish = () => worker.steerAndWait("turn-A", "finish", "original");
  assert.deepEqual(await finish(), { state: "accepted" });
  assert.ok(rewritten);
  assert.equal((await worker.completion).data.outcome, "succeeded");
  // A repeated request also consults the committed receipt after completion.
  assert.deepEqual(await finish(), { state: "accepted" });
});
