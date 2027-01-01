import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createAgentHost,
  createWorkspaceService,
  openSqliteStore,
} from "../bindings/host/dist/index.mjs";

const principal = { ownerId: "single-bot-owner", actorId: "single-bot-user" };

async function eventually(check, message = "condition timed out") {
  for (let i = 0; i < 300; i++) {
    const value = await check();
    if (value) return value;
    await sleep(10);
  }
  assert.fail(message);
}

function singleBotSettings() {
  return {
    clientOptions: {},
    execution: {
      backend: "fake-harness",
      botRef: "bot:single-assistant",
      agentRef: "agent:single-agent",
      workspaceRef: "workspace:demo",
      policyRef: "policy:standard",
      model: "fixture-model",
      requiredCapabilities: ["stream", "prompt-injection"],
    },
  };
}

// A deterministic harness double that uses the same commit path as a real
// adapter. It emits multiple deltas, supports prompt insertion and can hold a
// turn open so queue and cancellation behavior can be observed safely.
function fakeHarness({ routes, injections, inFlight, maxInFlight, gates }) {
  return (options) => {
    const completion = Promise.withResolvers();
    let sequence = 0;
    let cancelled = false;
    let spec;
    const emit = (type, data) => options.commitEvent({
      runId: spec.runId,
      sessionId: spec.sessionId,
      executionId: spec.executionId,
      epoch: spec.epoch,
      scope: "run",
      runtimeSequence: String(++sequence),
      type,
      data,
    });
    const finish = async (outcome) => {
      await emit("run.closed", { outcome, cleanup: "confirmed" });
      completion.resolve(outcome);
    };
    return {
      completion: completion.promise,
      supportsPromptInjection: true,
      async start(next) {
        spec = next;
        routes.push({
          runId: next.runId,
          sessionId: next.sessionId,
          botRef: next.botRef,
          agentRef: next.agentRef,
          backend: next.backend,
          model: next.model,
          input: next.input,
        });
        inFlight.value++;
        maxInFlight.value = Math.max(maxInFlight.value, inFlight.value);
        // A real Kernel client returns from start after handing the input to
        // the worker. Keep the same boundary here so Host marks the run as
        // started and the inbox can deliver an insertion while generation is
        // still in flight.
        // Capability negotiation is part of the real Harness contract. The
        // Host only authorizes native prompt insertion after this durable
        // feature fact has been observed, even when the client advertises
        // the method itself.
        await emit("capabilities.updated", { enabled: ["stream", "prompt-injection"] });
        await emit("run.input_accepted", { nativeTurnId: next.runId + ":turn" });
        void (async () => {
          try {
            const messageId = next.runId + ":assistant";
            for (const text of ["片段一", "片段二", "片段三"]) {
              await emit("message.delta", { messageId, role: "assistant", text, phase: "commentary" });
              await sleep(1);
            }
            if (next.input === "hold") await gates.get(next.sessionId).promise;
            const outcome = next.input === "fail"
              ? "failed"
              : cancelled
                ? "cancelled"
                : "succeeded";
            await emit("message.completed", {
              messageId,
              role: "assistant",
              text: outcome === "failed" ? "失败回执" : outcome === "cancelled" ? "已取消" : "片段一片段二片段三",
            });
            await finish(outcome);
          } catch (error) {
            completion.reject(error);
          } finally {
            inFlight.value--;
          }
        })();
      },
      async injectPrompt(text, clientRequestId) {
        injections.push({ sessionId: spec.sessionId, runId: spec.runId, text, clientRequestId });
        return { state: "applied" };
      },
      async cancel() {
        cancelled = true;
        gates.get(spec?.sessionId)?.resolve();
      },
      async close() {},
    };
  };
}

async function hostFixture(t, { hold = [], filename = ":memory:" } = {}) {
  const store = await openSqliteStore(filename);
  const routes = [], injections = [], inFlight = { value: 0 }, maxInFlight = { value: 0 };
  const gates = new Map(hold.map((sessionId) => [sessionId, Promise.withResolvers()]));
  const errors = [];
  const host = await createAgentHost({
    store,
    configure: () => singleBotSettings(),
    createClient: fakeHarness({ routes, injections, inFlight, maxInFlight, gates }),
    project: (fact) =>
      ["message.delta", "message.completed"].includes(fact.type) ? [fact] : [],
    onError: (error) => errors.push(error),
  });
  t.after(async () => {
    for (const gate of gates.values()) gate.resolve();
    await host.close();
    await store.close();
    assert.deepEqual(errors, []);
  });
  const waitForDone = (scope) => eventually(async () => {
    const page = await host.history(scope);
    return !page.active && page.events.at(-1)?.data?.status === "succeeded" ? page : null;
  }, "single bot run did not complete");
  return { host, store, routes, injections, inFlight, maxInFlight, gates, waitForDone };
}

test("single Bot streams, isolates sessions, and runs chat plus background work concurrently", async (t) => {
  const { host, routes, maxInFlight, waitForDone } = await hostFixture(t);
  const chat = { ...principal, sessionId: "conversation:one" };
  const background = { ...principal, sessionId: "task:background:one" };
  const [chatRun, backgroundRun] = await Promise.all([
    host.start(chat, { clientRequestId: "chat-1", input: "hello" }),
    host.start(background, { clientRequestId: "task-1", input: "background" }),
  ]);
  assert.notEqual(chatRun.runId, backgroundRun.runId);
  await Promise.all([waitForDone(chat), waitForDone(background)]);
  assert.ok(maxInFlight.value >= 2, "independent sessions must overlap");
  assert.deepEqual(
    routes.map(({ sessionId, botRef, agentRef, backend, model }) => ({ sessionId, botRef, agentRef, backend, model })),
    [chat, background].map(({ sessionId }) => ({
      sessionId,
      botRef: "bot:single-assistant",
      agentRef: "agent:single-agent",
      backend: "fake-harness",
      model: "fixture-model",
    })),
  );
  for (const scope of [chat, background]) {
    const page = await host.history(scope);
    assert.ok(page.events.length > 0);
    assert.ok(page.events.every((event) => event.sessionId === scope.sessionId));
    assert.deepEqual(
      page.events.filter((event) => event.type === "message.delta").map((event) => event.data.text),
      ["片段一", "片段二", "片段三"],
    );
    assert.ok(page.events.filter((event) => event.type === "message.completed").length >= 1);
  }
  assert.equal((await host.history(chat)).events.some((event) => event.sessionId === background.sessionId), false);
});

test("single Bot supports running-turn insertion and queued background work", async (t) => {
  const chat = { ...principal, sessionId: "conversation:insert" };
  const background = { ...principal, sessionId: "task:queued" };
  const fixture = await hostFixture(t, { hold: [chat.sessionId] });
  const { host, injections, gates } = fixture;
  const service = createWorkspaceService({
    host,
    authorize: () => true,
    pollMs: 20,
    prepareTurn: (_scope, input, settings) => ({ settings, input: input.text }),
  });
  t.after(() => service.close());
  const call = (method, scope, input) => service.call(scope, method, { sessionId: scope.sessionId, ...input });

  const active = await call("submitTurn", chat, {
    clientRequestId: "chat-hold",
    text: "hold",
  });
  await eventually(async () => (await host.history(chat)).active?.runId, "held chat run did not start");
  const inserted = await call("submitTurn", chat, {
    clientRequestId: "chat-insert",
    text: "追加约束",
    mode: "insert",
  });
  assert.equal(inserted.state, "submitted");
  await eventually(async () => {
    await service.flush();
    return injections.some((item) => item.text === "追加约束") ? true : null;
  }, "prompt insertion was not delivered");
  assert.ok(["accepted", "applied"].includes(
    (await call("getReceipt", chat, { clientRequestId: "chat-insert" })).state,
  ));

  const queued = await call("submitTurn", background, {
    clientRequestId: "background-queued",
    text: "后台任务",
    mode: "queue",
  });
  assert.equal(queued.state, "queued");
  await eventually(async () => {
    await service.flush();
    const receipt = await call("getReceipt", background, { clientRequestId: "background-queued" });
    return receipt?.state === "accepted" ? receipt : null;
  }, "queued background task was not admitted");
  const backgroundPage = await fixture.waitForDone(background);
  assert.ok(backgroundPage.events.some((event) => event.type === "message.completed"));
  assert.equal((await host.history(chat)).active?.runId, active.runId);

  gates.get(chat.sessionId).resolve();
  await eventually(async () => {
    const page = await host.history(chat);
    return !page.active && page.events.at(-1)?.data?.status === "succeeded" ? page : null;
  }, "held chat run did not release");
  const insertRows = (await host.history(chat)).events.filter((event) => event.type === "message.delta");
  assert.equal(insertRows.length, 3, "insertion must not create a second turn");
});

test("one Bot keeps foreground chat isolated from multiple background task outcomes", async (t) => {
  const fixture = await hostFixture(t, { hold: ["conversation:foreground", "task:cancel"] });
  const { host, gates } = fixture;
  const foreground = { ...principal, sessionId: "conversation:foreground" };
  const cancelled = { ...principal, sessionId: "task:cancel" };
  const failed = { ...principal, sessionId: "task:failed" };
  const succeeded = { ...principal, sessionId: "task:succeeded" };

  const [chatRun, cancelledRun, failedRun, succeededRun] = await Promise.all([
    host.start(foreground, { clientRequestId: "chat-long", input: "hold" }),
    host.start(cancelled, { clientRequestId: "task-cancel", input: "hold" }),
    host.start(failed, { clientRequestId: "task-fail", input: "fail" }),
    host.start(succeeded, { clientRequestId: "task-success", input: "short" }),
  ]);
  await eventually(async () => (await host.history(foreground)).active?.runId === chatRun.runId);
  await eventually(async () => (await host.history(cancelled)).active?.runId === cancelledRun.runId);

  await host.cancel(cancelled, cancelledRun.runId);
  const failedPage = await eventually(async () => {
    const page = await host.history(failed);
    return !page.active && page.events.at(-1)?.data?.status === "failed" ? page : null;
  }, "failed background task did not settle");
  const succeededPage = await fixture.waitForDone(succeeded);
  const cancelledPage = await eventually(async () => {
    const page = await host.history(cancelled);
    return !page.active && page.events.at(-1)?.data?.status === "cancelled" ? page : null;
  }, "cancelled background task did not settle");

  assert.equal(failedPage.events.at(-1).runId, failedRun.runId);
  assert.equal(succeededPage.events.at(-1).runId, succeededRun.runId);
  assert.equal(cancelledPage.events.at(-1).runId, cancelledRun.runId);
  assert.equal((await host.history(foreground)).active?.runId, chatRun.runId);
  for (const page of [failedPage, succeededPage, cancelledPage])
    assert.ok(page.events.every((event) => event.sessionId !== foreground.sessionId));
  gates.get(foreground.sessionId).resolve();
  await fixture.waitForDone(foreground);
});

test("single Bot recovery replays durable session events without cross-session leakage", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "single-bot-recovery-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filename = join(dir, "state.sqlite");
  const first = await hostFixture(t, { filename });
  const scope = { ...principal, sessionId: "conversation:restart" };
  await first.host.start(scope, { clientRequestId: "restart-1", input: "persist" });
  const before = await first.waitForDone(scope);
  await first.host.close();
  await first.store.close();

  // Reopen the same SQLite file to verify durable history and replay.
  const fileStore = await openSqliteStore(filename);
  const second = await createAgentHost({
    store: fileStore,
    configure: () => singleBotSettings(),
    createClient: fakeHarness({
      routes: [], injections: [], inFlight: { value: 0 }, maxInFlight: { value: 0 }, gates: new Map(),
    }),
  });
  t.after(async () => {
    await second.close();
    await fileStore.close();
  });
  const after = await second.history(scope);
  assert.equal(after.events.length, before.events.length);
  assert.deepEqual(
    after.events.map((event) => [event.type, event.data?.text ?? event.data?.status]),
    before.events.map((event) => [event.type, event.data?.text ?? event.data?.status]),
  );
  assert.ok(after.events.some((event) => event.type === "message.completed"));
  assert.equal((await second.history({ ...scope, sessionId: "conversation:other" })).events.length, 0);
});
