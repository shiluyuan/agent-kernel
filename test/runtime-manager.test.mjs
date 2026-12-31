import assert from "node:assert/strict";
import test from "node:test";
import { createRuntimeManager } from "../bindings/node/dist/runtime/runtime-manager.mjs";
import { createRuntimeProfile } from "../bindings/node/dist/runtime/runtime-profile.mjs";
import { portableTranscriptToHistory } from "../bindings/node/dist/portable-transcript.mjs";

function profile(
  sessionId,
  revision = "rev-1",
  ownerId = "owner-a",
  backend = "dsh",
  effort = undefined,
  route = {},
) {
  return createRuntimeProfile({
    ownerId,
    actorId: "actor-a",
    revision,
    backend,
    sessionId,
    workspaceRef: "workspace-a",
    policyRef: "policy-a",
    model: route.model ?? "model-a",
    modelRef: route.modelRef,
    providerRef: route.providerRef,
    reasoningEffort: effort,
    requiredCapabilities: ["stream"],
  });
}

function fakePool() {
  let closed = false;
  return {
    stats: () => ({ closed, active: 0, pending: 0, workers: 0, launched: 0, reused: 0, unconfirmedExits: 0, runtimes: [] }),
    async close() {
      closed = true;
    },
    get closed() {
      return closed;
    },
  };
}

test("manager reserves owner/session lanes and forwards immutable profile routes", async () => {
  const pool = fakePool();
  const calls = [];
  const clients = [];
  const manager = createRuntimeManager({
    runtimePool: pool,
    binary: "/default/kernel",
    config: "/default/config.json",
    env: { PATH: "/bin" },
    maxSessions: 2,
    routeForProfile: (routeProfile) => ({
      binary: `/kernels/${routeProfile.runtimeSpec.backend}`,
      config: "/routes/config.json",
      env: { PROFILE: routeProfile.runtimeSpec.sessionId },
    }),
    createClient: async (options) => {
      calls.push(options);
      const client = {
        completion: Promise.resolve({ type: "run.closed" }),
        marker: options.runtimeProfile.runtimeSpec.sessionId,
        closeCount: 0,
        close() {
          this.closeCount++;
        },
        start() {
          return "started";
        },
      };
      clients.push(client);
      return client;
    },
  });
  const first = await manager.open({
    profile: profile("session-a"),
    commitEvent() {},
  });
  assert.equal(first.sessionId, "session-a");
  assert.equal(first.client.marker, "session-a");
  assert.equal(first.client.start(), "started");
  assert.equal(calls[0].binary, "/kernels/dsh");
  assert.equal(calls[0].config, "/routes/config.json");
  assert.deepEqual(calls[0].env, { PROFILE: "session-a" });
  assert.equal(calls[0].runtimePool, pool);
  assert.equal(calls[0].runtimeProfile.runtimeSpec.sessionId, "session-a");

  await assert.rejects(
    manager.open({ profile: profile("session-a", "rev-2"), commitEvent() {} }),
    (error) => error.code === "RUNTIME_PROFILE_CONFLICT",
  );
  const second = await manager.open({
    profile: profile("session-b"),
    commitEvent() {},
    route: { config: "/session/config.json" },
  });
  assert.equal(calls[1].config, "/session/config.json");
  assert.equal(manager.stats().active, 2);

  // Calling the proxied client close still releases its manager lane.
  await first.client.close();
  assert.equal(clients[0].closeCount, 1);
  assert.equal(manager.stats().sessions, 1);
  const reopened = await manager.acquire({
    profile: profile("session-a", "rev-2"),
    commitEvent() {},
  });
  assert.equal(reopened.revision, "rev-2");
  await manager.release(second);
  await manager.close();
  assert.equal(clients[1].closeCount, 1);
  assert.equal(clients[2].closeCount, 1);
  assert.equal(pool.closed, false);
  assert.equal(manager.stats().closed, true);
  await assert.rejects(
    manager.open({ profile: profile("session-c"), commitEvent() {} }),
    (error) => error.code === "RUNTIME_MANAGER_CLOSED",
  );
});

test("manager-created pool follows manager lifecycle and bounds sessions", async () => {
  const manager = createRuntimeManager({
    poolOptions: { maxWorkers: 1 },
    maxSessions: 1,
    binary: "/kernel",
    config: "/config",
    createClient: async () => ({
      completion: Promise.resolve(),
      async close() {},
    }),
  });
  const first = await manager.open({ profile: profile("one"), commitEvent() {} });
  assert.equal(manager.stats().sessions, 1);
  await assert.rejects(
    manager.open({ profile: profile("two"), commitEvent() {} }),
    (error) => error.code === "RUNTIME_MANAGER_LIMIT",
  );
  await first.close();
  await manager.close();
  assert.equal(manager.runtimePool.stats().closed, true);
});

test("opening is reserved before a slow client factory resolves", async () => {
  const gate = Promise.withResolvers();
  const manager = createRuntimeManager({
    runtimePool: fakePool(),
    binary: "/kernel",
    config: "/config",
    createClient: async () => {
      await gate.promise;
      return { completion: Promise.resolve(), async close() {} };
    },
  });
  const pending = manager.open({ profile: profile("slow"), commitEvent() {} });
  await assert.rejects(
    manager.open({ profile: profile("slow", "rev-2"), commitEvent() {} }),
    (error) => error.code === "RUNTIME_PROFILE_CONFLICT",
  );
  assert.equal(manager.stats().opening, 1);
  gate.resolve();
  const lease = await pending;
  await lease.close();
  await manager.close();
});

test("manager close aborts an opening client and drains the reservation", async () => {
  let signal;
  const manager = createRuntimeManager({
    runtimePool: fakePool(),
    binary: "/kernel",
    config: "/config",
    createClient: ({ runtimeSignal }) => {
      signal = runtimeSignal;
      return new Promise((resolve, reject) => {
        runtimeSignal.addEventListener("abort", () => reject(runtimeSignal.reason), {
          once: true,
        });
      });
    },
  });
  const pending = manager.open({ profile: profile("closing"), commitEvent() {} });
  await new Promise((resolve) => setImmediate(resolve));
  const closing = manager.close();
  await assert.rejects(
    pending,
    (error) => error.code === "RUNTIME_MANAGER_CLOSED",
  );
  await closing;
  assert.equal(signal.aborted, true);
  assert.equal(manager.stats().sessions, 0);
});

test("manager continues a conversation across harness and model changes from durable history", async () => {
  const pool = fakePool();
  const calls = [];
  const starts = [];
  const manager = createRuntimeManager({
    runtimePool: pool,
    binary: "/kernel",
    config: "/config",
    createClient: async (options) => {
      const client = {
        completion: Promise.resolve(),
        async start(spec) {
          starts.push(spec);
          return { accepted: true };
        },
        async close() {
          calls.push(options.runtimeProfile.runtimeSpec.backend);
        },
      };
      return client;
    },
  });
  const first = await manager.open({
    profile: profile("conversation-1", "rev-1", "owner-a", "dsh", "low"),
    commitEvent() {},
  });
  const second = await manager.continue(first, {
    profile: profile("conversation-1", "rev-2", "owner-a", "claude", "high"),
    history: [
      { role: "user", content: "Use the MRI case" },
      { role: "assistant", content: "I will inspect the case." },
    ],
    start: {
      executionId: "exec-2",
      epoch: "2",
      runId: "run-2",
      input: "Continue with the volume summary",
      requiredCapabilities: ["stream"],
    },
  });
  assert.deepEqual(calls, ["dsh"]);
  assert.equal(second.profile.runtimeSpec.backend, "claude");
  assert.equal(second.profile.runtimeSpec.model, "model-a");
  assert.equal(second.profile.runtimeSpec.reasoningEffort, "high");
  assert.equal(starts.length, 1);
  assert.equal(starts[0].backend, "claude");
  assert.equal(starts[0].model, "model-a");
  assert.equal(starts[0].reasoningEffort, "high");
  assert.equal(starts[0].nativeSessionId, undefined);
  assert.deepEqual(starts[0].history, [
    { role: "user", content: "Use the MRI case" },
    { role: "assistant", content: "I will inspect the case." },
  ]);
  await assert.rejects(
    manager.continue(second, {
      profile: profile("conversation-1", "rev-3", "owner-a", "codex"),
      history: [],
      start: { nativeSessionId: "foreign-native-id" },
    }),
    (error) => error.code === "RUNTIME_NATIVE_RESUME_FORBIDDEN",
  );
  await manager.close();
});


test("continues one conversation through DSH, Codex and Claude routes", async () => {
  const pool = fakePool();
  const starts = [];
  const closes = [];
  const manager = createRuntimeManager({
    runtimePool: pool,
    binary: "/kernel",
    config: "/config",
    createClient: async (options) => ({
      completion: Promise.resolve(),
      async start(spec) {
        starts.push({ backend: spec.backend, model: spec.model, modelRef: spec.modelRef, providerRef: spec.providerRef, reasoningEffort: spec.reasoningEffort, history: spec.history });
      },
      async close() {
        closes.push(options.runtimeProfile.runtimeSpec.backend);
      },
    }),
  });
  const first = await manager.open({
    profile: profile("conversation-2", "rev-1", "owner-a", "dsh", "low", {
      model: "deepseek-v4-flash",
      modelRef: "deepseek-flash",
      providerRef: "litellm-openai",
    }),
    commitEvent() {},
  });
  const history = [{ role: "user", content: "Start with the dataset" }, { role: "assistant", content: "I will inspect it." }];
  const second = await manager.continue(first, {
    profile: profile("conversation-2", "rev-2", "owner-a", "codex", "high", {
      model: "gpt-5.6-luna",
      modelRef: "gpt-luna",
      providerRef: "litellm-openai",
    }),
    history,
    start: { executionId: "exec-codex", epoch: "2", runId: "run-codex", input: "Continue with GPT" },
  });
  const third = await manager.continue(second, {
    profile: profile("conversation-2", "rev-3", "owner-a", "claude", "max", {
      model: "gpt-5.6-luna",
      modelRef: "gpt-luna",
      providerRef: "litellm-anthropic",
    }),
    history: [...history, { role: "assistant", content: "The dataset is ready." }],
    start: { executionId: "exec-claude", epoch: "3", runId: "run-claude", input: "Continue with Claude" },
  });
  assert.equal(first.sessionId, second.sessionId);
  assert.equal(second.sessionId, third.sessionId);
  assert.deepEqual(closes, ["dsh", "codex"]);
  assert.deepEqual(starts.map(({ history: _history, ...route }) => route), [
    {
      backend: "codex",
      model: "gpt-5.6-luna",
      modelRef: "gpt-luna",
      providerRef: "litellm-openai",
      reasoningEffort: "high",
    },
    {
      backend: "claude",
      model: "gpt-5.6-luna",
      modelRef: "gpt-luna",
      providerRef: "litellm-anthropic",
      reasoningEffort: "max",
    },
  ]);
  assert.deepEqual(starts[0].history, history);
  assert.equal(starts[1].history.length, 3);
  await manager.close();
});

test("continues with a portable transcript without replaying tool side effects", async () => {
  const pool = fakePool();
  const starts = [];
  const manager = createRuntimeManager({
    runtimePool: pool,
    binary: "/kernel",
    config: "/config",
    createClient: async () => ({
      completion: Promise.resolve(),
      async start(spec) {
        starts.push(spec);
      },
      async close() {},
    }),
  });
  const first = await manager.open({
    profile: profile("portable-1", "rev-1", "owner-a", "dsh"),
    commitEvent() {},
  });
  const transcript = [
    { kind: "message", role: "user", content: "Inspect the volume" },
    { kind: "tool-call", callId: "read-1", name: "read_volume", input: { id: "case-1" } },
    { kind: "tool-result", callId: "read-1", status: "succeeded", output: { voxels: 42 } },
    { kind: "file-diff", path: "report.md", status: "applied", summary: "Added volume summary" },
    { kind: "artifact", ref: "artifact://report-1", label: "Report" },
  ];
  const second = await manager.continue(first, {
    profile: profile("portable-1", "rev-2", "owner-a", "codex", "high"),
    transcript,
    start: {
      executionId: "exec-portable",
      epoch: "2",
      runId: "run-portable",
      input: "Continue from the recorded result",
    },
  });
  assert.equal(second.profile.runtimeSpec.backend, "codex");
  assert.deepEqual(starts[0].history, portableTranscriptToHistory(transcript));
  assert.match(starts[0].history[1].content, /read_volume/);
  assert.match(starts[0].history[2].content, /succeeded/);
  assert.match(starts[0].history[3].content, /report\.md/);
  assert.match(starts[0].history[4].content, /artifact:\/\/report-1/);
  await assert.rejects(
    manager.continue(second, {
      profile: profile("portable-1", "rev-3", "owner-a", "claude"),
      history: [],
      transcript,
      start: { executionId: "exec-conflict", epoch: "3", runId: "run-conflict", input: "x" },
    }),
    /either continuation history or transcript/,
  );
  await manager.close();
});

test("continuation rejects actor changes before switching or inheriting host callbacks", async () => {
  const starts = [];
  let opens = 0, closes = 0;
  const manager = createRuntimeManager({
    runtimePool: fakePool(),
    binary: "/kernel",
    config: "/config",
    createClient() {
      opens++;
      return {
        async start(spec) { starts.push(spec); },
        async close() { closes++; },
      };
    },
  });
  const first = await manager.open({ profile: profile("s"), commitEvent() {}, invokeTool() {} });
  const options = {
    history: [{ role: "user", content: "private" }],
    start: { input: "go", agentRef: "stale", botRef: "old", tools: [{ name: "old", transport: "mcp" }] },
  };
  // Every rejected switch must leave the old client usable, even for a
  // well-formed portable transcript that is too long for a single RPC.
  const target = { ...options, profile: profile("s", "rev-2") };
  const user = { role: "user", content: "a" };
  for (const invalid of [
    { history: Array(129).fill(user) },
    { history: Array(1) },
    { history: [{ ...user, content: "🚀".repeat(65537) }] },
    { history: [{ ...user, agentId: "a".repeat(513) }] },
    { history: Array(5).fill({ ...user, content: "a".repeat(65536) }) },
    { history: undefined, transcript: Array(129).fill({ kind: "message", ...user }) },
    { start: { ...options.start, contextPlan: { previous: {} } } },
  ]) await assert.rejects(manager.continue(first, { ...target, ...invalid }), TypeError);
  for (const actorId of [undefined, "actor-b"]) {
    const next = createRuntimeProfile({ ownerId: "owner-a", actorId, ...first.profile.runtimeSpec });
    await assert.rejects(manager.switch(first, { ...options, profile: next }),
      { code: "RUNTIME_CONTINUATION_SCOPE" });
  }
  assert.equal(closes, 0);
  assert.equal(opens, 1);
  assert.deepEqual(starts, []);
  await manager.continue(first, { ...options, profile: profile("s", "rev-2") });
  assert.equal(starts.length, 1);
  for (const key of ["agentRef", "botRef", "tools"]) assert.ok(!Object.hasOwn(starts[0], key));
  await manager.close();
});

test("switch validates the resolved route before releasing the old client and resolves once", async () => {
  let resolves = 0, closes = 0;
  const routes = [];
  let result;
  const manager = createRuntimeManager({
    runtimePool: fakePool(), binary: "/kernel", config: "/original", env: {}, maxSessions: 1,
    routeForProfile() {
      resolves++;
      if (result instanceof Error) throw result;
      return result;
    },
    createClient({ config }) {
      routes.push(config);
      return { async start() {}, async close() { closes++; } };
    },
  });
  const current = await manager.open({ profile: profile("s"), commitEvent() {} });
  const options = { profile: profile("s", "rev-2"), history: [], start: { input: "go" } };
  await assert.rejects(manager.continue(current, {
    ...options, runtimeSignal: AbortSignal.abort(),
  }), { code: "RUNTIME_CANCELLED" });
  assert.equal(resolves, 1);
  for (const route of [
    null, [], { binary: " " }, { config: 1 }, { config: "/x\0" }, { env: [] },
    { env: { "bad=name": "value" } }, { env: { X: 42 } },
  ]) await assert.rejects(manager.switch(current, { ...options, route }), TypeError);
  for (result of [null, [], { binary: "" }, { config: null }, { env: "invalid" }])
    await assert.rejects(manager.switch(current, options), TypeError);
  result = Error("offline");
  await assert.rejects(manager.switch(current, options), /offline/);
  assert.equal(closes, 0);
  assert.equal(manager.stats().active, 1);
  assert.deepEqual(routes, ["/original"]);
  const before = resolves;
  result = { config: "/next" };
  await manager.switch(current, options);
  assert.equal(resolves, before + 1);
  assert.equal(closes, 1);
  assert.deepEqual(routes, ["/original", "/next"]);
  await manager.close();
});

test("cancellation and close detach a stalled route resolver without leaking reservations",
  { timeout: 2000 }, async () => {
    let closes = 0;
    let gate;
    const manager = createRuntimeManager({
      runtimePool: fakePool(), binary: "/kernel", config: "/config", env: {},
      routeForProfile: () => gate?.promise,
      createClient: () => ({ async close() { closes++; } }),
    });
    const current = await manager.open({ profile: profile("s"), commitEvent() {} });
    const options = { profile: profile("s", "rev-2"), history: [], start: { input: "go" } };
    const abort = new AbortController();
    gate = Promise.withResolvers();
    const pending = manager.switch(current, { ...options, runtimeSignal: abort.signal });
    await new Promise((resolve) => setImmediate(resolve));
    await assert.rejects(manager.continue(current, options), { code: "RUNTIME_SESSION_BUSY" });
    abort.abort();
    await assert.rejects(pending, { code: "RUNTIME_CANCELLED" });
    assert.equal(closes, 0);
    assert.equal(manager.stats().active, 1);
    gate.reject(Error("late failure"));
    gate = Promise.withResolvers();
    const switching = manager.continue(current, options);
    const opening = manager.open({ profile: profile("another"), commitEvent() {} });
    await new Promise((resolve) => setImmediate(resolve));
    await Promise.all([
      assert.rejects(switching, { code: "RUNTIME_MANAGER_CLOSED" }),
      assert.rejects(opening, { code: "RUNTIME_MANAGER_CLOSED" }),
      manager.close(),
    ]);
    gate.resolve({ config: "/stale" });
    assert.equal(manager.stats().sessions, 0);
    assert.equal(closes, 1);
  });

test("switch keeps the previous generation until replacement input is accepted", async () => {
  const entered = Promise.withResolvers(), gate = Promise.withResolvers(), events = [];
  const manager = createRuntimeManager({
    runtimePool: fakePool(), binary: "/kernel", config: "/config", maxSessions: 1,
    createClient({ runtimeProfile: { revision } }) {
      events.push("open " + revision);
      return {
        start() {
          events.push("start " + revision);
          if (revision === "rev-2") {
            entered.resolve();
            return gate.promise;
          }
        },
        async close() {
          events.push("close " + revision);
        },
      };
    },
  });
  const first = await manager.open({ profile: profile("s") });
  const options = { profile: profile("s", "rev-2"), history: [], start: { input: "go" } };
  const switching = manager.switch(first, options);
  await entered.promise;
  assert.deepEqual(events, ["open rev-1", "open rev-2", "start rev-2"]);
  await assert.rejects(manager.open({ profile: options.profile }), { code: "RUNTIME_SESSION_BUSY" });
  await assert.rejects(manager.open({ profile: profile("other") }), { code: "RUNTIME_MANAGER_LIMIT" });
  gate.resolve();
  const next = await switching;
  assert.deepEqual(events, ["open rev-1", "open rev-2", "start rev-2", "close rev-1"]);
  await Promise.all([manager.release(first), first.client.close(), first.close()]);
  await assert.rejects(manager.switch(first, options), { code: "RUNTIME_UNKNOWN_LEASE" });
  assert.equal(manager.stats().active, 1);
  await Promise.all([manager.release(next), next.close(), manager.close()]);
  assert.equal(manager.stats().sessions, 0);
  assert.deepEqual(events, ["open rev-1", "open rev-2", "start rev-2", "close rev-1", "close rev-2"]);
});

test("releasing a previewing lease cancels the switch and ignores a late preflight", async () => {
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  let opens = 0;
  const manager = createRuntimeManager({
    runtimePool: fakePool(), binary: "/kernel", config: "/config", maxSessions: 1,
    previewContinuation({ signal }) { entered.resolve(signal); return gate.promise; },
    createClient() { opens++; return { close() {} }; },
  });
  const current = await manager.open({ profile: profile("s") });
  const pending = manager.switch(current, {
    profile: profile("s", "rev-2"), history: [], start: { input: "go" },
  });
  const signal = await entered.promise;
  await Promise.all([assert.rejects(pending, { code: "RUNTIME_CANCELLED" }), manager.release(current)]);
  assert.ok(signal.aborted);
  const reopened = await manager.open({ profile: profile("s", "rev-3") });
  gate.reject(new Error("late preview"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opens, 2);
  assert.equal(manager.stats().active, 1);
  await reopened.close();
  await manager.close();
});

test("closing waits for a late constructor and closes its client exactly once before the pool", async () => {
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  const events = [];
  const manager = createRuntimeManager({
    runtimePool: { close() { events.push("pool"); } }, ownsPool: true,
    binary: "/kernel", config: "/config",
    createClient() { entered.resolve(); return gate.promise; },
  });
  const opening = manager.open({ profile: profile("s") });
  await entered.promise;
  const closing = manager.close();
  assert.equal(manager.close(), closing);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, []);
  gate.resolve({ close() { events.push("client"); } });
  await assert.rejects(opening, { code: "RUNTIME_MANAGER_CLOSED" });
  await closing;
  assert.deepEqual(events, ["client", "pool"]);
  assert.equal(manager.stats().sessions, 0);
});

test("a start callback that ignores shutdown cannot return a closed replacement lease", async () => {
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  let closes = 0;
  const manager = createRuntimeManager({
    runtimePool: fakePool(), binary: "/kernel", config: "/config",
    previewContinuation({ request, spec }) {
      request.runtimeSignal = "mutated";
      spec.input = "mutated";
    },
    createClient: () => ({
      start(spec) { entered.resolve(spec.input); return gate.promise; },
      close() { closes++; },
    }),
  });
  const current = await manager.open({ profile: profile("s") });
  const pending = manager.switch(current, {
    profile: profile("s", "rev-2"), history: [], start: { input: "go" },
  });
  assert.equal(await entered.promise, "go");
  await Promise.all([manager.close(), assert.rejects(pending, { code: "RUNTIME_MANAGER_CLOSED" })]);
  gate.resolve();
  assert.equal(closes, 2);
  assert.equal(manager.stats().sessions, 0);
});

test("lease errors take precedence over invalid continuation options and their getters", async () => {
  const entered = Promise.withResolvers(), preview = Promise.withResolvers(), release = Promise.withResolvers();
  const manager = createRuntimeManager({
    runtimePool: fakePool(), binary: "/kernel", config: "/config",
    previewContinuation() { entered.resolve(); return preview.promise; },
    createClient: () => ({ close: () => release.promise }),
  });
  const current = await manager.open({ profile: profile("s") });
  const pending = manager.switch(current, {
    profile: profile("s", "rev-2"), history: [], start: { input: "go" },
  });
  await entered.promise;
  let reads = 0;
  const options = { get profile() { reads++; throw Error("unexpected read"); } };
  const rejected = async code => {
    await assert.rejects(manager.continue(current, options), { code });
    await assert.rejects(manager.switch(current, null), { code });
    await assert.rejects(manager.continue(current, {}), { code });
    assert.equal(reads, 0);
  };
  await rejected("RUNTIME_SESSION_BUSY");
  const cancelled = assert.rejects(pending, { code: "RUNTIME_CANCELLED" });
  const closing = current.close();
  await rejected("RUNTIME_UNKNOWN_LEASE");
  release.resolve();
  preview.resolve();
  await Promise.all([closing, cancelled]);
  await rejected("RUNTIME_UNKNOWN_LEASE");
  await manager.close();
  await rejected("RUNTIME_MANAGER_CLOSED");
});

test("Rust rechecks a lease retired by a continuation option getter", async () => {
  const manager = createRuntimeManager({
    runtimePool: fakePool(), binary: "/kernel", config: "/config",
    createClient: () => ({ close() {} }),
  });
  const current = await manager.open({ profile: profile("s") });
  const next = profile("s", "rev-2");
  await assert.rejects(manager.continue(current, {
    get profile() {
      void current.close();
      return next;
    },
    history: [],
    start: { input: "go" },
  }), { code: "RUNTIME_UNKNOWN_LEASE" });
  await current.close();
  assert.equal(manager.stats().sessions, 0);
  await manager.close();
});
