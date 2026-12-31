import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createAgentHost, createWorkspaceService } from "../bindings/host/dist/index.mjs";
import { databases, pair } from "./support/workspace-context.mjs";

const scope = { ownerId: "owner", sessionId: "conversation" };
const next = () => ({ clientRequestId: randomUUID(), input: "continue" });
const conflict = { code: "CONFLICT" };
const request = () => ({
  ...scope,
  ...next(),
  executionId: randomUUID(),
  runId: randomUUID(),
  epoch: "1",
});
const binding = { fingerprint: "a".repeat(64), reset: false };
const plan = {
  actorId: "member",
  bindingRevision: "account-c",
  historyRevision: "snapshot",
  budget: { maxTokens: 4096, reserveTokens: 256 },
  turns: [{ id: "t1", user: "question", assistant: "authorized reply" }],
};

function success(store, lease, nativeSessionId) {
  return store.commit(
    lease,
    {
      ...lease,
      type: "run.closed",
      runtimeSequence: "1",
      scope: "run",
      data: { cleanup: "confirmed", outcome: "succeeded" },
    },
    [],
    { status: "succeeded", nativeSessionId },
  );
}

async function settled(host, target = scope) {
  for (let i = 0; i < 300; i++) {
    const page = await host.history(target);
    if (!page.active) return page;
    await wait(10);
  }
  assert.fail("worker did not close");
}

// Simulate the durable kernel event stream, retaining references to the actual
// private fields presented to each new client for explicit scope assertions.
async function rig(store) {
  const settings = {
    resume: true,
    resumeRevision: "account-c",
    clientOptions: { runtimePool: {}, runtimeOwnerId: "untrusted", runtimeActorId: "x" },
    execution: {
      backend: "dsh",
      model: "v1",
      credentialRef: "internal",
      policyRef: "default",
      workspaceRef: "root",
      botRef: "assistant",
      requiredCapabilities: ["stream", "native-resume"],
    },
  };
  const errors = [],
    calls = [];
  const host = await createAgentHost({
    store,
    configure: () => settings,
    onError: (error) => errors.push(error),
    createClient(options) {
      const end = Promise.withResolvers();
      let finish;
      return {
        completion: end.promise,
        async start(spec) {
          const { runId, sessionId, executionId, epoch } = spec;
          const nativeSessionId = spec.nativeSessionId ?? randomUUID();
          let sequence = 0;
          const send = async (type, data, mode) => {
            const event = {
              runId,
              sessionId,
              executionId,
              epoch,
              type,
              data,
              scope: "run",
              runtimeSequence: String(++sequence),
            };
            if (mode === "legacy-notice") delete event.scope;
            if (mode === "session-notice") Object.assign(event, { scope:"session", runId:null });
            await options.commitEvent(event);
            return event;
          };
          finish = async (outcome, cleanup = "confirmed") =>
            end.resolve(await send("run.closed", { outcome, cleanup }));
          if (spec.input !== "missing-binding")
            await send("runtime.session_bound", { nativeSessionId });
          await send("run.input_accepted", {});
          calls.push({ spec, nativeSessionId, options });
          if (spec.input === "concurrent") {
            await Promise.all([
              send("diagnostic", { code: "answer.incomplete.context" }),
              finish("succeeded"),
            ]);
            return;
          }
          if (spec.input.endsWith("-notice"))
            await send("diagnostic", { code: "answer.incomplete.length" }, spec.input);
          if (spec.input === "wait") return;
          if (spec.input === "lost") return finish("failed", "unconfirmed");
          await finish(
            ["failed", "interrupted"].includes(spec.input) ? spec.input : "succeeded",
          );
        },
        cancel: () => finish("cancelled"),
        close() {},
      };
    },
  });
  async function turn(input = "continue", target = scope) {
    const result = await host.start(target, { ...next(), input });
    if (input === "wait") {
      for (let i = 0; i < 300 && !calls.some((call) => call.spec.runId === result.runId); i++)
        await wait(10);
      assert.ok(calls.some((call) => call.spec.runId === result.runId));
      await host.cancel(target, result.runId);
    }
    await settled(host, target);
    assert.deepEqual(errors, []);
    return calls.find((call) => call.spec.runId === result.runId);
  }
  return { host, calls, settings, turn };
}

for (const db of databases) {
  const database = (t) => pair(t, db === "PostgreSQL");
  test(db + " distinguishes unversioned run diagnostics from unrelated session notices", async t => {
    const { a } = await database(t);
    const { host, turn } = await rig(a);
    try {
      await turn("legacy-notice");
      assert.deepEqual((await host.history(scope)).events.at(-1).data,
        { code: "answer.incomplete.length", status: "interrupted" });
      await turn("concurrent");
      assert.deepEqual((await host.history(scope)).events.at(-1).data,
        { code: "answer.incomplete.context", status: "interrupted" });
      await turn("session-notice");
      assert.deepEqual((await host.history(scope)).events.at(-1).data, { status: "succeeded" });
    } finally { await host.close(); }
  });

  test(db + " rejects a false successful close before consuming the sequence or binding a resume ID", async t => {
    const { a } = await database(t);
    const { lease } = await a.begin(request());
    const event = { ...lease, runtimeSequence: "1", type: "run.closed", scope: "run" };
    for (const data of [
      { outcome: "failed", cleanup: "confirmed" },
      { outcome: "succeeded", cleanup: "unconfirmed" },
      {},
    ]) {
      await assert.rejects(a.commit(lease, { ...event, eventVersion: 1, data }, [],
        { status: "succeeded", nativeSessionId: "wrong" }), conflict);
    }
    assert.equal(await success(a, lease, "verified"), true);
    assert.equal((await a.begin(request())).nativeSessionId, "verified");
  });

  test(
    db + " resumes only the prior successful native ID after cancellation and interruption",
    async (t) => {
      const { a, b } = await database(t);
      const first = await rig(a);
      const empty = await first.turn("failed");
      const original = await first.turn();
      assert.equal(original.spec.nativeSessionId, undefined);
      assert.notEqual(original.nativeSessionId, empty.nativeSessionId);
      await first.host.close();
      const restarted = await rig(b);
      try {
        for (const command of ["wait", "failed", "interrupted", "continue"]) {
          const resumed = await restarted.turn(command);
          assert.equal(resumed.spec.nativeSessionId, original.nativeSessionId);
          assert.equal(resumed.options.runtimeOwnerId, scope.ownerId);
          assert.equal(resumed.options.runtimeActorId, undefined);
          assert.equal(resumed.options.runtimeSpec.sessionId, scope.sessionId);
          assert.equal(resumed.options.runtimeSpec.input, undefined);
        }
        assert.equal(
          (await restarted.turn("continue", { ...scope, ownerId: "b" })).spec.nativeSessionId,
          undefined,
        );
        assert.equal(
          (await restarted.turn("continue", { ...scope, sessionId: "b" })).spec
            .nativeSessionId,
          undefined,
        );
        const history = await restarted.host.history(scope);
        assert.equal(JSON.stringify(history).includes(original.nativeSessionId), false);
        assert.deepEqual(
          history.events.filter((e) => e.type === "run.status").map((e) => e.data.status),
          ["failed", "succeeded", "cancelled", "failed", "interrupted", "succeeded"],
        );
      } finally {
        await restarted.host.close();
      }
    },
  );

  test(
    db + " rejects native route changes and permits a deliberate one-turn reset",
    async (t) => {
      const { a } = await database(t);
      const { host, calls, settings, turn } = await rig(a);
      try {
        const old = await turn();
        const original = settings.execution;
        for (const changed of [
          { backend: "codex" },
          { policyRef: "admin" },
          { workspaceRef: "other" },
          { model: "v2" },
          { credentialRef: "other" },
          { botRef: "other" },
          { systemPrompt: "new" },
          { tools: [{ name: "custom", transport: "callback" }] },
          { nativeSessionId: old.nativeSessionId },
          { history: [] },
        ]) {
          settings.execution = { ...original, ...changed };
          await assert.rejects(host.start(scope, next()), conflict);
        }
        settings.execution = original;
        settings.resumeRevision = "account-d";
        await assert.rejects(host.start(scope, next()), conflict);
        assert.equal(calls.length, 1);
        settings.resumeRevision = "account-c";
        settings.execution = {
          ...original,
          requiredCapabilities: ["stream"],
          attachments: [{ kind: "text", label: "private", text: "attachment content" }],
        };
        const same = await turn();
        assert.equal(same.spec.nativeSessionId, old.nativeSessionId);
        assert.equal(same.options.runtimeSpec.attachments, undefined);
        settings.resumeRevision = "account-d";
        settings.resetNativeSession = true;
        const fresh = await turn();
        assert.equal(fresh.spec.nativeSessionId, undefined);
        settings.resetNativeSession = false;
        assert.equal((await turn()).spec.nativeSessionId, fresh.nativeSessionId);
        settings.resume = false;
        settings.execution.history = [{ role: "user", content: "visible" }];
        assert.equal((await turn()).spec.nativeSessionId, undefined);
        settings.resume = true;
        delete settings.execution.history;
        assert.equal((await turn()).spec.nativeSessionId, undefined);
      } finally {
        await host.close();
      }
    },
  );

  test(db + " rejects stale completion after recovery and a new epoch", async (t) => {
    const { a, b } = await database(t);
    const { lease } = await a.begin({ ...request(), nativeResume: binding });
    await b.recover({ before: Date.now() + 1000 });
    const rotated = { fingerprint: "b".repeat(64), reset: false };
    const fresh = await b.begin({
      ...request(),
      executionId: lease.executionId,
      epoch: "2",
      nativeResume: { ...rotated, reset: true },
    });
    assert.equal(fresh.nativeSessionId, null);
    await assert.rejects(success(a, lease, "stale"), { code: "STALE_LEASE" });
    await success(b, fresh.lease, "fresh");
    await assert.rejects(a.begin({ ...request(), nativeResume: binding }), conflict);
    const resumed = await a.begin({ ...request(), nativeResume: rotated });
    assert.equal(resumed.nativeSessionId, "fresh");
    await success(a, resumed.lease, "unexpected-replacement");
    await assert.rejects(b.begin({ ...request(), nativeResume: rotated }), conflict);
  });

  test(db + " isolates unverified legacy ID, lost worker and unresolved writes", async (t) => {
    const { a, b } = await database(t);
    const old = await a.begin(request());
    await a.finish(old.lease, "succeeded", [], "legacy");
    const { host, settings, turn } = await rig(b);
    try {
      await assert.rejects(host.start(scope, next()), conflict);
      settings.resetNativeSession = true;
      assert.equal((await turn()).spec.nativeSessionId, undefined);
      settings.resetNativeSession = false;
      await turn("lost");
      await assert.rejects(host.start(scope, next()), conflict);
    } finally {
      await host.close();
    }

    for (const mode of ["crash", "pending"]) {
      const start = { ...request(), nativeResume: { ...binding, reset: true } };
      const { lease } = await a.begin(start);
      await assert.rejects(b.begin({ ...start, clientRequestId: randomUUID() }), {
        code: "BUSY",
      });
      if (mode === "crash") {
        assert.deepEqual(await b.recover({ before: Date.now() + 1000 }), [lease]);
      } else {
        await a.claimTool(lease, { operationId: "op", tool: "save", input: {} });
        await success(a, lease, "unsafe");
        assert.equal((await b.toolReceipt(lease, "op")).status, "unknown");
        await assert.rejects(b.begin({ ...request(), nativeResume: binding }), conflict);
        // Reconciliation cannot retroactively attest to a safe native binding.
        await b.reconcileTool(lease, "op", "succeeded");
      }
      assert.equal((await a.begin(start)).created, false);
      await assert.rejects(b.begin({ ...request(), nativeResume: binding }), conflict);
    }
  });
}

test("a successful resume without a new binding event fences the previous ID", async (t) => {
  const { a } = await pair(t, false);
  const { host, turn, settings, calls } = await rig(a);
  try {
    const first = await turn();
    assert.equal((await turn("missing-binding")).spec.nativeSessionId, first.nativeSessionId);
    await assert.rejects(host.start(scope, next()), conflict);
    assert.equal(calls.length, 2);
    settings.resetNativeSession = true;
    assert.equal((await turn()).spec.nativeSessionId, undefined);
  } finally {
    await host.close();
  }
});

test("native routes bind the selected model, effective gateway and inherited environment", async (t) => {
  const { a } = await pair(t, false);
  const { host, turn, settings, calls } = await rig(a);
  const dir = await mkdtemp(join(tmpdir(), "host-model-"));
  const file = join(dir, "config.json");
  const gateway = {
    baseUrl: "https://test.invalid", inheritEnv: ["REGION", "AGENT_KERNEL_DSH_STEER_TOKEN"],
    env: { AGENT_KERNEL_DSH_STEER_PORT: "7001" },
    credentialRef: "route", apiKeyEnv: "SOURCE",
  };
  const config = {
    backends: { dsh: { command: "fixture" } },
    workspaces: { root: dir }, policies: { default: {} },
    credentials: { internal: [], route: ["ACCOUNT"] },
    modelProfiles: { stable: { model: "wire-a", gateway: "main", defaultReasoningEffort: "low" } },
    modelGateways: { main: gateway, other: { baseUrl: "https://other.invalid" } },
  };
  const env = { REGION: "east", SOURCE: "fixture", ACCOUNT: "first" };
  Object.assign(settings.clientOptions, { config: file, env });
  const write = () => writeFile(file, JSON.stringify(config));
  try {
    for (const route of [{ model: "stable" }, { modelRef: "stable", providerRef: "main" }]) {
      settings.execution = { ...settings.execution, ...route };
      settings.resetNativeSession = true;
      await write();
      const first = await turn();
      settings.resetNativeSession = false;
      for (const [obj, key, change] of [
        [config.modelProfiles.stable, "model", "wire-b"],
        [config.modelProfiles.stable, "defaultReasoningEffort", "high"],
        [gateway, "baseUrl", "https://changed.invalid"],
        [gateway, "env", { REGION_HINT: "new" }],
        [env, "REGION", "west"],
        [env, "ACCOUNT", "second"],
        [env, "SOURCE", "rotated"],
      ]) {
        const prior = obj[key];
        obj[key] = change;
        await write();
        await assert.rejects(host.start(scope, next()), conflict);
        obj[key] = prior;
      }
      config.modelGateways.other.baseUrl += "/unrelated";
      env.AGENT_KERNEL_DSH_STEER_TOKEN = randomUUID();
      gateway.env.AGENT_KERNEL_DSH_STEER_PORT = String(Number(gateway.env.AGENT_KERNEL_DSH_STEER_PORT) + 1);
      if (route.providerRef) config.modelProfiles.stable.gateway = "other";
      await write();
      assert.equal((await turn()).spec.nativeSessionId, first.nativeSessionId);
    }
    assert.equal(calls.length, 4);
    // A source read as an API key still identifies the account even if its
    // name is also used for transient DSH steering grants.
    gateway.apiKeyEnv = "AGENT_KERNEL_DSH_STEER_TOKEN";
    settings.resetNativeSession = true;
    await write();
    await turn();
    settings.resetNativeSession = false;
    env.AGENT_KERNEL_DSH_STEER_TOKEN = randomUUID();
    await assert.rejects(host.start(scope, next()), conflict);
    assert.equal(calls.length, 5);
  } finally {
    await host.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("host admits authorized replay without accepting an alternate native ID", async (t) => {
  const { a } = await pair(t, false);
  const { host, calls, settings, turn } = await rig(a);
  try {
    settings.execution.contextPlan = plan;
    await assert.rejects(host.start(scope, next()), conflict);
    settings.resume = false;
    settings.resetNativeSession = true;
    await assert.rejects(host.start(scope, next()), { code: "INVALID_INPUT" });
    settings.resetNativeSession = false;
    const execution = settings.execution;
    for (const changed of [
      { history: [] },
      { nativeSessionId: "unverified" },
      { contextPlan: { ...plan, previous: { nativeSessionId: "unverified" } } },
    ]) {
      settings.execution = { ...execution, ...changed };
      await assert.rejects(host.start(scope, next()), conflict);
    }
    assert.equal(calls.length, 0);
    settings.execution = execution;
    const replay = await turn();
    assert.equal(replay.spec.nativeSessionId, undefined);
    assert.deepEqual(replay.spec.contextPlan, plan);
    assert.deepEqual(replay.options.runtimeSpec.contextPlan, {
      actorId: plan.actorId,
      bindingRevision: plan.bindingRevision,
    });
    settings.resume = true;
    delete settings.execution.contextPlan;
    assert.equal((await turn()).spec.nativeSessionId, undefined);
  } finally {
    await host.close();
  }
});

test("native scope protects the workspace actor, config revision and inherited credential", async (t) => {
  const { a } = await pair(t, false);
  const { host, settings, calls } = await rig(a);
  const dir = await mkdtemp(join(tmpdir(), "host-native-"));
  let revision = "one";
  const file = join(dir, "worker.json");
  const config = {
    backends: {
      dsh: {
        command: "worker",
        inheritEnv: ["MAIN", "AGENT_KERNEL_DSH_STEER_PORT"],
        env: { AGENT_KERNEL_DSH_STEER_TOKEN: "ephemeral" },
      },
    },
    workspaces: { root: dir },
    policies: { default: {} },
    credentials: { internal: ["TOKEN"] },
  };
  await writeFile(file, JSON.stringify(config));
  const env = { MAIN: "stable", TOKEN: "secret" };
  Object.assign(settings.clientOptions, { config: file, env });
  const service = createWorkspaceService({
    host,
    authorize: () => true,
    prepareTurn: (_s, p, route) => ({
      input: p.text,
      settings: route,
      configRevision: revision,
    }),
  });
  async function submit(actorId) {
    const reply = await service.call({ actorId, ownerId: scope.ownerId }, "submitTurn", {
      sessionId: scope.sessionId,
      clientRequestId: randomUUID(),
      text: "hello",
    });
    await settled(host);
    return reply;
  }
  try {
    settings.resume = false;
    settings.execution.contextPlan = plan;
    await assert.rejects(submit("other"), conflict);
    settings.resume = true;
    delete settings.execution.contextPlan;
    await submit("member");
    const { runtimeActorId, runtimeOwnerId } = calls[0].options;
    assert.equal(runtimeActorId, "member");
    assert.equal(runtimeOwnerId, scope.ownerId);
    await assert.rejects(submit("other"), conflict);
    revision = "two";
    await assert.rejects(submit("member"), conflict);
    revision = "one";
    env.TOKEN = "rotated";
    await assert.rejects(submit("member"), conflict);
    env.TOKEN = "secret";
    env.MAIN = "changed";
    await assert.rejects(submit("member"), conflict);
    env.MAIN = "stable";
    env.UNRELATED = "new";
    env.AGENT_KERNEL_DSH_STEER_PORT = "9921";
    config.backends.dsh.env.AGENT_KERNEL_DSH_STEER_TOKEN = "next-grant";
    config.backends.codex = { command: "other" };
    config.policies.another = { capabilities: [] };
    config.timeoutSeconds = 80;
    await writeFile(file, JSON.stringify(config));
    await submit("member");
    assert.equal(calls[1].spec.nativeSessionId, calls[0].nativeSessionId);
    config.policies.default = { backends: [] };
    await writeFile(file, JSON.stringify(config));
    await assert.rejects(submit("member"), conflict);
    await writeFile(file, '{"secretbadconfig"');
    await assert.rejects(submit("member"), { code: "DENIED", message: "Host store: DENIED" });
    assert.equal(calls.length, 2);
  } finally {
    await service.close();
    await host.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("pool admission cancellation and capacity failures preserve the last confirmed native binding", async (t) => {
  const { a } = await pair(t, false);
  const sessions = [],
    errors = [];
  let block;
  const principal = { ownerId: scope.ownerId, actorId: "actor" };
  const host = await createAgentHost({
    store: a,
    configure: () => ({
      clientOptions: { runtimePool: {} },
      resume: true,
      execution: { backend: "codex", workspaceRef: "project", policyRef: "fixed" },
    }),
    onError: (e) => errors.push(e.code),
    async createClient({ runtimeSignal, commitEvent }) {
      if (block) {
        if (block === "queue") {
          await new Promise((resolve) => {
            if (runtimeSignal.aborted) return resolve();
            runtimeSignal.addEventListener("abort", resolve, { once: true });
          });
          throw Object.assign(Error("aborted"), { code: "RUNTIME_CANCELLED" });
        }
        throw Object.assign(Error("admission"), { code: block });
      }
      const end = Promise.withResolvers();
      return {
        completion: end.promise,
        async start(spec) {
          sessions.push(spec.nativeSessionId);
          const { runId, sessionId, executionId, epoch } = spec;
          const base = { runId, sessionId, executionId, epoch, scope: "run" };
          await commitEvent({
            ...base,
            type: "runtime.session_bound",
            runtimeSequence: "1",
            data: { nativeSessionId: "verified" },
          });
          const done = {
            ...base,
            type: "run.closed",
            runtimeSequence: "2",
            data: { outcome: "succeeded", cleanup: "confirmed" },
          };
          await commitEvent(done);
          end.resolve(done);
        },
        close() {},
      };
    },
  });
  const service = createWorkspaceService({ host, authorize: () => true, pollMs: 20 });
  const submit = () =>
    service.call(principal, "submitTurn", {
      sessionId: scope.sessionId,
      clientRequestId: randomUUID(),
      text: "test",
    });
  try {
    await submit();
    await settled(host);
    block = "queue";
    const queued = await submit();
    await service.call(principal, "submitControl", {
      type: "cancel",
      sessionId: scope.sessionId,
      clientRequestId: randomUUID(),
      runId: queued.runId,
    });
    await service.flush();
    assert.equal((await settled(host)).events.at(-1).data.status, "cancelled");
    for (block of ["RUNTIME_BUSY", "RUNTIME_CLOSED"]) {
      await submit();
      assert.equal((await settled(host)).events.at(-1).data.status, "failed");
    }
    block = null;
    await submit();
    await settled(host);
    assert.deepEqual(sessions, [undefined, "verified"]);
    assert.deepEqual(errors, ["RUNTIME_BUSY", "RUNTIME_CLOSED"]);
  } finally {
    await service.close();
    await host.close();
  }
});

test("a cancel request cannot confirm a start lost after handoff", async () => {
  const sent = Promise.withResolvers(), start = Promise.withResolvers();
  const errors = [], finished = [];
  const host = await createAgentHost({
    store: {
      recover() {}, heartbeat: () => true,
      begin: lease => ({ lease, created: true }),
      finish: (_, status) => finished.push(status),
    },
    configure: () => ({ execution: { backend: "codex" } }),
    createClient: () => ({
      completion: new Promise(() => {}),
      start() { sent.resolve(); return start.promise; },
      close() {},
    }),
    onError: error => errors.push(error.message),
  });
  const { runId } = await host.start(scope, next());
  await sent.promise;
  await host.cancel(scope, runId);
  start.reject(Error("lost start receipt"));
  await host.close();
  assert.deepEqual(finished, ["interrupted"]);
  assert.deepEqual(errors, ["lost start receipt"]);
});
