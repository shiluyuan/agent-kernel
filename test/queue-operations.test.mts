import assert from "node:assert/strict";
import test from "node:test";
import { createWorkspaceService, openSqliteStore } from "../bindings/host/dist/index.mjs";
import { workspaceAccess } from "../bindings/host/dist/workspace-service.mjs";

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

test("K10: dragging and cancelling during preparation only executes the new head and its successor", async (t) => {
  const store = await openSqliteStore(":memory:");
  t.after(() => store.close());
  const preparing = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const admitted = [];
  let paused = false;
  const api = {
    store, running: () => [], configure: () => ({ execution: { backend: "dsh" } }),
    async admit(s, params, extra) {
      const result = await store.begin({
        ...s, ...params, ...extra, runId: "run-" + params.input, executionId: "exec-" + params.input, epoch: "1",
      });
      if (result.created) {
        admitted.push(params.input);
        await store.finish(result.lease, "succeeded");
      }
    },
  };
  const service = createWorkspaceService({
    host: { [workspaceAccess]: api }, authorize: () => true, pollMs: 60000,
    async prepareTurn(_s, input, settings) {
      if (paused) {
        paused = false;
        preparing.resolve();
        await resume.promise;
      }
      return { input: input.text, settings };
    },
  });
  t.after(() => service.close());
  const call = (method, fields) => service.call(scope, method, { sessionId: scope.sessionId, ...fields });
  for (const id of ["a", "b", "c"]) await call("submitTurn", { mode: "queue", text: id, clientRequestId: id });
  paused = true;
  const flush = service.flush();
  await preparing.promise;
  let moved;
  try {
    moved = await call("reorderQueuedTurn", {
      queueRequestId: "c", beforeRequestId: "a",
      expectedQueueRevision: await store.operations.queueRevision(scope),
    });
    await call("cancelQueuedTurn", { queueRequestId: "b" });
  } finally {
    resume.resolve();
  }
  await flush;
  assert.deepEqual(admitted, []);
  assert.equal((await store.history(scope)).active, null);
  assert.equal((await call("getReceipt", { clientRequestId: "a" })).state, "queued");
  await service.flush();
  assert.deepEqual(admitted, ["c"]);
  const snapshot = await store.operations.queueSnapshot(scope);
  assert.deepEqual(snapshot.items.map((row) => row.clientRequestId), ["a"]);
  assert.ok(snapshot.revision > moved.revision);
  await service.flush();
  await service.flush();
  assert.deepEqual(admitted, ["c", "a"]);
  assert.equal((await call("getReceipt", { clientRequestId: "b" })).state, "cancelled");
  assert.deepEqual(await store.operations.queued(scope), []);
});

test("prompt inbox checks access before reading and again after an in-flight revocation", async (t) => {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  let visible = true, reads = 0;
  const operations = {
    async promptInjections() {
      reads++;
      entered.resolve();
      await resume.promise;
      return [{ text: "private insertion" }];
    },
  };
  const store = { workspace: {}, operations, results: {} };
  const service = createWorkspaceService({
    host: { [workspaceAccess]: { store, running: () => [] } }, pollMs: 60000,
    authorize: () => true,
    visibleSessionIds: () => visible ? [scope.sessionId] : [],
  });
  t.after(() => service.close());
  const read = () => service.call(scope, "readPromptInjections", {
    sessionId: scope.sessionId, runId: "run",
  });
  const pending = read();
  await entered.promise;
  visible = false;
  resume.resolve();
  await assert.rejects(pending, { code: "DENIED" });
  await assert.rejects(read(), { code: "DENIED" });
  assert.equal(reads, 1);
  visible = true;
  assert.deepEqual(await read(), [{ text: "private insertion" }]);
});

test("insertion availability follows prompt permission and the active run", async (t) => {
  const store = await openSqliteStore(":memory:");
  t.after(() => store.close());
  let permitted = true;
  const api = { store, running: () => [], local: () => ({ backend: "dsh" }) };
  const service = createWorkspaceService({
    host: { [workspaceAccess]: api }, pollMs: 60000,
    authorize: (_s, action) => action !== "promptInjection" || permitted,
  });
  t.after(() => service.close());
  const ask = (method, p) => service.call(scope, method, { sessionId: scope.sessionId, ...p });
  const available = async () => (await ask("describeSession")).capabilities.insert;
  const insert = { mode: "insert", text: "current only", clientRequestId: "insert" };
  assert.equal(await available(), false);
  await assert.rejects(ask("submitTurn", insert), { code: "STALE_LEASE" });
  const { lease } = await store.begin({
    ...scope, clientRequestId: "turn", runId: "run", executionId: "execution", epoch: "1", input: "work",
  });
  assert.equal(await available(), true);
  permitted = false;
  assert.equal(await available(), false);
  permitted = true;
  const receipt = await ask("submitTurn", insert);
  assert.equal(receipt.state, "submitted");
  assert.deepEqual(await store.operations.waiting(lease), []);
  await store.finish(lease, "succeeded");
  assert.equal(await available(), false);
  assert.equal((await ask("submitTurn", insert)).state, "expired");
  assert.deepEqual(await ask("readPromptInjections", { runId: "run" }), []);
  await assert.rejects(ask("applyPromptInjection", { runId: "run", clientRequestId: "insert" }),
    { code: "CONFLICT" });
});

test("negotiation can disable native injection and failed persistence never resends a prompt", async (t) => {
  const store = await openSqliteStore(":memory:");
  t.after(() => store.close());
  const { lease } = await store.begin({
    ...scope, clientRequestId: "turn", runId: "run", executionId: "exec", epoch: "1", input: "work",
  });
  const seen = [], errors = [];
  const task = {
    lease, backend: "claude", features: new Set(),
    client: { supportsPromptInjection: true, async injectPrompt(text) {
      seen.push(text);
      return { state: "applied" };
    } },
  };
  const failure = Error("settlement interrupted");
  const operations = { ...store.operations, async settle() { throw failure; } };
  const api = { store: { ...store, operations }, running: () => [lease], local: () => task };
  const service = createWorkspaceService({
    host: { [workspaceAccess]: api }, pollMs: 60000,
    authorize: () => true, onError: e => errors.push(e),
  });
  t.after(() => service.close());
  const insert = text => service.call(scope, "submitTurn", {
    sessionId: scope.sessionId, mode: "insert", clientRequestId: text, text,
  });
  await insert("adapter");
  assert.deepEqual(await operations.waiting(lease), []);
  task.features.add("prompt-injection");
  await insert("native");
  await service.flush();
  await service.close();
  assert.deepEqual(seen, ["native"]);
  assert.deepEqual(errors, [failure]);
  assert.equal((await operations.receipt(scope, { clientRequestId: "native" })).state, "unconfirmed");
  assert.deepEqual(await operations.waiting(lease), []);
  const inbox = await operations.promptInjections(scope, lease.runId);
  assert.deepEqual(inbox.map(row => row.text), ["adapter"]);
  await store.finish(lease, "succeeded");
  assert.equal((await operations.receipt(scope, { clientRequestId: "native" })).state, "unconfirmed");
  assert.equal((await operations.receipt(scope, { clientRequestId: "adapter" })).state, "expired");
});

test("queued cancellation checks the deadline after authorization and never waits again before stop", async () => {
  for (const revoke of [false, true]) {
    const lease = { ...scope, runId: "r" }, task = { lease };
    const op = { scope, kind: "cancel", expires: 100, body: { type: "cancel", runId: "r" } };
    let now = 1, checks = 0;
    const stopped = [], errors = [];
    const api = {
      running: () => [lease], local: () => task, stop: t => stopped.push([t === task, now]),
      store: {
        workspace: {}, results: {},
        heartbeat() { if (++checks > 1) now = 200; return true; },
        operations: {
          waiting: l => l ? [op] : [], claim: () => true, now: () => now, settle() {}, expire() {},
        },
      },
    };
    const service = createWorkspaceService({
      host: { [workspaceAccess]: api }, pollMs: 60000, onError: e => errors.push(e),
      async authorize(_, action) {
        if (revoke && action === "cancel") now = op.expires;
        return true;
      },
    });
    await service.flush();
    await service.close();
    assert.deepEqual(errors, []);
    assert.equal(checks, 1);
    assert.deepEqual(stopped, revoke ? [] : [[true, 1]]);
  }
});

test("revoking insertion authority fences native and deferred prompts without revoking direct injection", async t => {
  const store = await openSqliteStore(":memory:");
  t.after(() => store.close());
  const { lease } = await store.begin({
    ...scope, clientRequestId: "turn", runId: "run", executionId: "exec", epoch: "1", input: "work",
  });
  let allowed = true;
  const seen = [], errors = [], delivered = Promise.withResolvers();
  const task = { lease, backend: "claude", client: {
    injectPrompt(text) { seen.push(text); delivered.resolve(); return { state: "applied" }; },
  } };
  const api = { store, running: () => [lease], local: () => task };
  const service = createWorkspaceService({
    host: { [workspaceAccess]: api }, pollMs: 60000,
    authorize: (_, action, p) => action !== "submitTurn" || (allowed && p.mode === "insert"),
    onError: e => errors.push(e),
  });
  t.after(() => service.close());
  const call = (method, p) => service.call(scope, method, { sessionId: scope.sessionId, ...p });
  await call("submitTurn", { mode: "insert", clientRequestId: "i", text: "insert" });
  await call("injectPrompt", { runId: "run", clientRequestId: "d", text: "direct" });
  const inbox = () => call("readPromptInjections", { runId: "run" });
  assert.equal((await inbox()).length, 2);
  allowed = false;
  assert.deepEqual((await inbox()).map(x => x.text), ["direct"]);
  await service.flush();
  await delivered.promise;
  await service.close();
  assert.deepEqual(errors, []);
  assert.deepEqual(seen, ["direct"]);
  assert.equal((await store.operations.receipt(scope, { clientRequestId: "i" })).state, "rejected");
});
