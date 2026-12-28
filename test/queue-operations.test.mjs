import assert from "node:assert/strict";
import test from "node:test";
import { createWorkspaceService, openSqliteStore } from "../bindings/host/index.mjs";
import { workspaceAccess } from "../bindings/host/workspace-service.mjs";

const scope = { ownerId: "queue-owner", sessionId: "queue-session", actorId: "queue-user" };

async function seed(store) {
  for (const [clientRequestId, text] of [["one", "first"], ["two", "second"], ["three", "third"]]) {
    await store.operations.enqueue(scope, {
      signature: "signature-" + clientRequestId,
      body: { input: { text } },
      receipt: { clientRequestId, sessionId: scope.sessionId, state: "queued" },
      ttl: 86400000,
    });
  }
}

test("queued turns expose stable positions and can be reordered transactionally", async (t) => {
  const store = await openSqliteStore(":memory:");
  t.after(() => store.close());
  await seed(store);

  assert.deepEqual(
    (await store.operations.queued(scope)).map((item) => item.clientRequestId),
    ["one", "two", "three"],
  );
  const moved = await store.operations.reorderQueued(scope, {
    queueRequestId: "three",
    beforeRequestId: "one",
    expectedQueueRevision: await store.operations.queueRevision(scope),
  });
  assert.equal(moved.state, "accepted");
  assert.ok(moved.revision > 0);
  assert.deepEqual(moved.items.map((item) => item.clientRequestId), ["three", "one", "two"]);
  assert.deepEqual(
    (await store.operations.queued(scope)).map((item) => item.position),
    [0, 1, 2],
  );
  const unchanged = await store.operations.reorderQueued(scope, {
    queueRequestId: "one",
    beforeRequestId: "one",
    expectedQueueRevision: await store.operations.queueRevision(scope),
  });
  assert.deepEqual(unchanged.items.map((item) => item.clientRequestId), ["three", "one", "two"]);
  await assert.rejects(
    store.operations.reorderQueued(scope, {
      queueRequestId: "three",
      beforeRequestId: "one",
      expectedQueueRevision: 0,
    }),
    /CONFLICT/,
  );
});

test("next insertion stays queued ahead of existing work", async (t) => {
  const store = await openSqliteStore(":memory:");
  t.after(() => store.close());
  await seed(store);
  const now = await store.operations.now();
  const receipt = { clientRequestId: "urgent", sessionId: scope.sessionId, state: "queued" };
  await store.operations.enqueue(scope, {
    signature: "signature-urgent",
    body: { input: { text: "run next" } },
    receipt,
    position: "next",
    ttl: 86400000,
  });
  assert.deepEqual(
    (await store.operations.queued(scope)).map((item) => item.clientRequestId),
    ["urgent", "one", "two", "three"],
  );
  assert.ok((await store.operations.now()) >= now);
});

test("queued cancellation is idempotent and removes the body from persistence", async (t) => {
  const store = await openSqliteStore(":memory:");
  t.after(() => store.close());
  await seed(store);

  const cancelled = await store.operations.cancelQueued(scope, { queueRequestId: "two" });
  assert.equal(cancelled.clientRequestId, "two");
  assert.equal(cancelled.sessionId, scope.sessionId);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.reason, "user_cancelled");
  assert.ok(cancelled.queueRevision > 0);
  assert.deepEqual(await store.operations.cancelQueued(scope, { queueRequestId: "two" }), cancelled);
  assert.deepEqual(
    (await store.operations.queued(scope)).map((item) => item.clientRequestId),
    ["one", "three"],
  );
  const row = await store.operations.receipt(scope, { clientRequestId: "two" });
  assert.equal(row.state, "cancelled");
});

test("workspace service returns queued rows and applies drag reorder", async (t) => {
  const store = await openSqliteStore(":memory:");
  t.after(() => store.close());
  const lease = {
    ownerId: scope.ownerId,
    sessionId: scope.sessionId,
    runId: "seed-run",
    executionId: "seed-execution",
    epoch: "1",
  };
  await store.begin({
    ...lease,
    actorId: scope.actorId,
    clientRequestId: "seed",
    input: "seed",
    events: [
      { type: "run.started", data: { engine: "bridge-v1" } },
      { type: "message.completed", data: { role: "user", messageId: "seed-user", text: "seed" } },
    ],
  });
  await store.finish(lease, "succeeded", [{ type: "run.status", data: { status: "succeeded" } }]);
  const api = {
    store,
    draining: false,
    running: () => [],
    configure: async () => ({ execution: { backend: "bridge-v1" } }),
  };
  const service = createWorkspaceService({
    host: { [workspaceAccess]: api },
    authorize: () => true,
    prepareTurn: (_scope, input, settings) => ({ settings, input: input.text }),
  });
  t.after(() => service.close());
  const call = (method, input) => service.call(scope, method, input);
  for (const [clientRequestId, text] of [["a", "A"], ["b", "B"], ["c", "C"]])
    await call("submitTurn", { sessionId: scope.sessionId, clientRequestId, text, mode: "queue" });
  assert.deepEqual(
    (await call("readTurnWindow", { sessionId: scope.sessionId })).queued.map((row) => row.clientRequestId),
    ["a", "b", "c"],
  );
  await call("reorderQueuedTurn", {
    sessionId: scope.sessionId,
    queueRequestId: "c",
    beforeRequestId: "a",
  });
  await call("cancelQueuedTurn", { sessionId: scope.sessionId, queueRequestId: "b" });
  assert.deepEqual(
    (await call("readTurnWindow", { sessionId: scope.sessionId })).queued.map((row) => row.clientRequestId),
    ["c", "a"],
  );
});

test("submitTurn insert persists model-facing context without waking a new turn", async (t) => {
  const store = await openSqliteStore(":memory:");
  t.after(() => store.close());
  const lease = {
    ownerId: scope.ownerId,
    sessionId: "insert-session",
    runId: "active-run",
    executionId: "active-execution",
    epoch: "1",
  };
  await store.begin({
    ...lease,
    actorId: scope.actorId,
    clientRequestId: "active",
    input: "active",
    events: [{ type: "run.started", data: { engine: "codex" } }],
  });
  const api = {
    store,
    draining: false,
    running: () => [],
    local: () => {
      throw new Error("not needed for durable injection");
    },
    configure: async () => ({ execution: { backend: "codex" } }),
  };
  const service = createWorkspaceService({ host: { [workspaceAccess]: api }, authorize: () => true });
  t.after(() => service.close());
  const request = {
    sessionId: lease.sessionId,
    clientRequestId: "insert-1",
    text: "补充当前任务",
    mode: "insert",
  };
  const receipt = await service.call(scope, "submitTurn", request);
  assert.equal(receipt.state, "submitted");
  assert.equal(receipt.delivery, "deferred");
  const pending = await service.call(scope, "readPromptInjections", {
    sessionId: lease.sessionId,
    runId: lease.runId,
  });
  assert.deepEqual(pending.map((row) => row.text), ["补充当前任务"]);
  const applied = await service.call(scope, "applyPromptInjection", {
    sessionId: lease.sessionId,
    runId: lease.runId,
    clientRequestId: "insert-1",
  });
  assert.equal(applied.state, "applied");
  assert.equal(applied.delivery, "applied");
  assert.deepEqual(
    await service.call(scope, "readPromptInjections", {
      sessionId: lease.sessionId,
      runId: lease.runId,
    }),
    [],
  );
});

test("active Claude adapter receives injection without creating a queued turn", async (t) => {
  const store = await openSqliteStore(":memory:");
  t.after(() => store.close());
  const lease = {
    ownerId: scope.ownerId,
    sessionId: "dispatch-session",
    runId: "dispatch-run",
    executionId: "dispatch-execution",
    epoch: "1",
  };
  await store.begin({
    ...lease,
    actorId: scope.actorId,
    clientRequestId: "dispatch-active",
    input: "active",
    events: [{ type: "run.started", data: { engine: "claude" } }],
  });
  const seen = [];
  const task = {
    lease,
    backend: "claude",
    settled: false,
    stopping: false,
    client: {
      async injectPrompt(text, clientRequestId) {
        seen.push({ text, clientRequestId });
        return { state: "deferred" };
      },
    },
  };
  const api = {
    store,
    draining: false,
    running: () => [lease],
    local: () => task,
    configure: async () => ({ execution: { backend: "claude" } }),
  };
  const service = createWorkspaceService({
    host: { [workspaceAccess]: api },
    authorize: () => true,
    pollMs: 20,
  });
  t.after(() => service.close());
  const request = {
    sessionId: lease.sessionId,
    clientRequestId: "dispatch-inject-1",
    text: "插入当前模型上下文",
    mode: "insert",
  };
  const submitted = await service.call(scope, "submitTurn", request);
  assert.equal(submitted.state, "submitted");
  assert.equal(submitted.delivery, "deferred");
  await service.flush();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(seen, [{
    text: request.text,
    clientRequestId: request.clientRequestId,
  }]);
  const receipt = await service.call(scope, "getReceipt", {
    sessionId: lease.sessionId,
    clientRequestId: request.clientRequestId,
  });
  assert.equal(receipt.state, "accepted");
  assert.equal(receipt.delivery, "deferred");
  assert.deepEqual(
    await service.call(scope, "readPromptInjections", {
      sessionId: lease.sessionId,
      runId: lease.runId,
    }),
    [],
  );
});


test("failed Claude injection keeps body pending for reconciliation", async (t) => {
  for (const [label, error] of [
    ["unsupported", Object.assign(Error("run.inject unsupported"), { code: "UNSUPPORTED" })],
    ["transport", Error("transport disconnected")],
  ]) {
    const store = await openSqliteStore(":memory:");
    t.after(() => store.close());
    const lease = {
      ownerId: scope.ownerId,
      sessionId: "failed-" + label,
      runId: "failed-run-" + label,
      executionId: "failed-execution-" + label,
      epoch: "1",
    };
    await store.begin({
      ...lease,
      actorId: scope.actorId,
      clientRequestId: "failed-active-" + label,
      input: "active",
      events: [{ type: "run.started", data: { engine: "claude" } }],
    });
    const task = {
      lease,
      backend: "claude",
      settled: false,
      stopping: false,
      client: {
        async injectPrompt() {
          throw error;
        },
      },
    };
    const api = {
      store,
      draining: false,
      running: () => [lease],
      local: () => task,
      configure: async () => ({ execution: { backend: "claude" } }),
    };
    const service = createWorkspaceService({
      host: { [workspaceAccess]: api },
      authorize: () => true,
      pollMs: 20,
    });
    const request = {
      sessionId: lease.sessionId,
      clientRequestId: "failed-inject-" + label,
      text: "保留这段上下文",
      mode: "insert",
    };
    const submitted = await service.call(scope, "submitTurn", request);
    assert.equal(submitted.delivery, "deferred");
    await service.flush();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const receipt = await service.call(scope, "getReceipt", {
      sessionId: lease.sessionId,
      clientRequestId: request.clientRequestId,
    });
    assert.equal(receipt.state, label === "unsupported" ? "submitted" : "unconfirmed");
    assert.equal(receipt.delivery, "deferred");
    assert.ok(receipt.reason);
    const pending = await service.call(scope, "readPromptInjections", {
      sessionId: lease.sessionId,
      runId: lease.runId,
    });
    assert.deepEqual(pending.map((item) => item.text), [request.text]);
    assert.equal(pending[0].receipt.delivery, "deferred");
    assert.deepEqual(await store.operations.waiting(lease), []);
    await service.close();
  }
});

test("DSH injection stays durable until a pre-step consumer is available", async (t) => {
  const store = await openSqliteStore(":memory:");
  t.after(() => store.close());
  const lease = {
    ownerId: scope.ownerId,
    sessionId: "dsh-deferred-session",
    runId: "dsh-deferred-run",
    executionId: "dsh-deferred-execution",
    epoch: "1",
  };
  await store.begin({
    ...lease,
    actorId: scope.actorId,
    clientRequestId: "dsh-deferred-active",
    input: "active",
    events: [{ type: "run.started", data: { engine: "dsh" } }],
  });
  const seen = [];
  const task = {
    lease,
    backend: "dsh",
    settled: false,
    stopping: false,
    client: {
      async injectPrompt(...args) {
        seen.push(args);
        throw Error("run.inject is unsupported");
      },
    },
  };
  const api = {
    store,
    draining: false,
    running: () => [lease],
    local: () => task,
    configure: async () => ({ execution: { backend: "dsh" } }),
  };
  const service = createWorkspaceService({
    host: { [workspaceAccess]: api },
    authorize: () => true,
    pollMs: 20,
  });
  t.after(() => service.close());
  const request = {
    sessionId: lease.sessionId,
    clientRequestId: "dsh-deferred-inject",
    text: "保留给下一次模型步骤",
    mode: "insert",
  };
  const receipt = await service.call(scope, "submitTurn", request);
  assert.equal(receipt.state, "submitted");
  await service.flush();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(seen, []);
  const pending = await service.call(scope, "readPromptInjections", {
    sessionId: lease.sessionId,
    runId: lease.runId,
  });
  assert.deepEqual(pending.map((item) => item.text), [request.text]);
});

test("negotiated DSH inbox preserves order and commits final receipts on either side of the RPC reply", async (t) => {
  const store = await openSqliteStore(":memory:");
  t.after(() => store.close());
  const lease = {
    ownerId: scope.ownerId, sessionId: "native-inbox", runId: "run",
    executionId: "execution", epoch: "1",
  };
  await store.begin({
    ...lease, actorId: scope.actorId, clientRequestId: "open", input: "active",
    events: [{ type: "run.started", data: { engine: "dsh" } }],
  });
  const fact = (runtimeSequence, clientRequestId, state) => ({
    ...lease, type: "prompt.injection", scope: "run", runtimeSequence,
    eventVersion: 1, data: { clientRequestId, state },
  });
  const seen = [];
  const delivered = Promise.withResolvers();
  const task = {
    lease, backend: "dsh", features: new Set(["prompt-injection"]),
    client: {
      async injectPrompt(text, id) {
        seen.push([text, id]);
        if (id === "z") {
          await new Promise((resolve) => setTimeout(resolve, 25));
          await store.commit(lease, fact("1", id, "accepted"));
        } else delivered.resolve();
        return { state: "deferred" };
      },
    },
  };
  const api = { store, running: () => [lease], local: () => task, draining: false };
  const service = createWorkspaceService({
    host: { [workspaceAccess]: api }, authorize: () => true, pollMs: 30,
  });
  t.after(() => service.close());
  const request = (clientRequestId) => ({ sessionId: lease.sessionId, clientRequestId });
  for (const id of ["z", "a"]) {
    await service.call(scope, "submitTurn", { ...request(id), text: "input " + id, mode: "insert" });
  }
  await service.flush();
  await delivered.promise;
  assert.deepEqual(seen, [["input z", "z"], ["input a", "a"]]);
  await store.commit(lease, fact("2", "a", "rejected"));
  assert.equal(await store.commit(lease, fact("2", "a", "rejected")), false);
  await store.finish(lease, "succeeded");
  const applied = await service.call(scope, "getReceipt", request("z"));
  assert.equal(applied.state, "applied");
  assert.equal(applied.delivery, "applied");
  assert.equal((await service.call(scope, "getReceipt", request("a"))).state, "rejected");
});
