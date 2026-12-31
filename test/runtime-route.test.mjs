import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import {
  createRouteMultiplexer,
  createRuntimeProfile,
} from "../bindings/node/dist/index.mjs";

function profile(revision = "r1", sessionId = "a") {
  return createRuntimeProfile({
    ownerId: "owner",
    actorId: "actor",
    revision,
    backend: "dsh",
    sessionId,
    workspaceRef: "workspace",
    policyRef: "policy",
    model: "luna",
    requiredCapabilities: ["stream"],
    tools: [{ name: "search", transport: "callback" }],
  });
}

test("isolates model and tool contexts for concurrent sessions", async () => {
  const seen = [];
  const mux = createRouteMultiplexer({
    profile: profile(),
    createRoute: ({ lease }) => ({
      request(input, context) {
        seen.push({ kind: "model", input, sessionId: context.lease.sessionId, laneId: context.laneId });
        assert.equal(context.lease.executionId, lease.executionId);
        return { input, sessionId: context.lease.sessionId };
      },
      invokeTool(input, context) {
        seen.push({ kind: "tool", input, sessionId: context.lease.sessionId, laneId: context.laneId });
        return { input, sessionId: context.lease.sessionId };
      },
    }),
  });
  const a = await mux.open({ executionId: "exec-a", runId: "run-a", epoch: "1" });
  const b = await mux.open({ sessionId: "b", executionId: "exec-b", runId: "run-b", epoch: "1" });
  assert.notEqual(a.id, b.id);
  assert.notEqual(a.lease.executionId, b.lease.executionId);
  assert.deepEqual(await Promise.all([a.request("A"), b.request("B")]), [
    { input: "A", sessionId: "a" },
    { input: "B", sessionId: "b" },
  ]);
  assert.deepEqual(await Promise.all([a.invokeTool("tool-a"), b.invokeTool("tool-b")]), [
    { input: "tool-a", sessionId: "a" },
    { input: "tool-b", sessionId: "b" },
  ]);
  assert.deepEqual(await mux.dispatch(a, "model", "dispatch-a"), {
    input: "dispatch-a",
    sessionId: "a",
  });
  assert.deepEqual(await mux.dispatch(b.id, "tool", "dispatch-tool"), {
    input: "dispatch-tool",
    sessionId: "b",
  });
  assert.deepEqual(seen.map(({ kind, input, sessionId }) => [kind, input, sessionId]), [
    ["model", "A", "a"],
    ["model", "B", "b"],
    ["tool", "tool-a", "a"],
    ["tool", "tool-b", "b"],
    ["model", "dispatch-a", "a"],
    ["tool", "dispatch-tool", "b"],
  ]);
  await mux.close();
});

test("cancelling one lane aborts only its request", async () => {
  const mux = createRouteMultiplexer({
    profile: profile(),
    createRoute: () => ({
      request(input, context) {
        if (input !== "hold") return Promise.resolve(input);
        return new Promise((resolve, reject) => {
          const onAbort = () => reject(context.signal.reason);
          context.signal.addEventListener("abort", onAbort, { once: true });
          context.signal.addEventListener("abort", () => resolve(undefined), { once: true });
        });
      },
    }),
  });
  const a = await mux.open({ executionId: "exec-a" });
  const b = await mux.open({ sessionId: "b", executionId: "exec-b" });
  const pending = a.request("hold");
  await wait(5);
  await a.cancel();
  await assert.rejects(pending, { code: "RUNTIME_CANCELLED" });
  assert.equal(a.state, "cancelled");
  assert.equal(await b.request("B"), "B");
  await mux.close();
});

test("route revision retires old lanes and admits the new revision", async () => {
  const closed = [];
  const oldClose = Promise.withResolvers();
  const mux = createRouteMultiplexer({
    profile: profile("r1"),
    createRoute: ({ lease }) => ({
      request(input, context) {
        context.assertActive();
        return `${lease.revision}:${input}`;
      },
      close(reason) {
        closed.push([lease.revision, reason.code]);
        if (lease.revision === "r1") return oldClose.promise;
      },
    }),
  });
  const old = await mux.open({ executionId: "exec-old" });
  assert.equal(await old.request("before"), "r1:before");
  await mux.rotate(profile("r2"));
  await assert.rejects(old.request("after"), { code: "RUNTIME_PROFILE_STALE" });
  assert.equal(mux.size, 0);
  const fresh = await mux.open({ executionId: "exec-new" });
  assert.equal(fresh.lease.revision, "r2");
  assert.equal(await fresh.request("after"), "r2:after");
  assert.deepEqual(closed, [["r1", "RUNTIME_PROFILE_STALE"]]);
  oldClose.resolve();
  await mux.close();
});

test("rejects principal changes and duplicate execution leases", async () => {
  const mux = createRouteMultiplexer({ profile: profile(), createRoute: () => ({}) });
  await mux.open({ executionId: "same" });
  await assert.rejects(mux.open({ sessionId: "b", executionId: "same" }), {
    code: "RUNTIME_EXECUTION_EXISTS",
  });
  await assert.rejects(mux.rotate(createRuntimeProfile({
    ownerId: "other",
    actorId: "actor",
    revision: "r2",
    backend: "dsh",
    sessionId: "a",
    workspaceRef: "workspace",
    policyRef: "policy",
  })), { code: "RUNTIME_OWNER_MISMATCH" });
  await mux.close();
});

test("enforces the configured per-session lane quota", async () => {
  const mux = createRouteMultiplexer({
    profile: profile(),
    maxPerSession: 2,
    createRoute: () => ({}),
  });
  await mux.open({ executionId: "one" });
  await mux.open({ executionId: "two" });
  await assert.rejects(mux.open({ executionId: "three" }), {
    code: "RUNTIME_SESSION_BUSY",
  });
  await mux.close();
});

test("rotation detaches a stalled setup and disposes a late provider once",
  { timeout: 2000 }, async () => {
    const gate = Promise.withResolvers();
    const started = Promise.withResolvers();
    const closed = [];
    const mux = createRouteMultiplexer({
      profile: profile(),
      createRoute({ lease }) {
        if (lease.revision !== "r1") return {};
        started.resolve();
        return gate.promise;
      },
    });
    const pending = mux.open({ executionId: "same" });
    await started.promise;
    await mux.rotate(profile("r2"));
    await assert.rejects(pending, { code: "RUNTIME_PROFILE_STALE" });
    const fresh = await mux.open({ executionId: "same" });
    gate.resolve({ close(reason) { closed.push(reason.code); } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(closed, ["RUNTIME_PROFILE_STALE"]);
    fresh.assertActive();
    assert.equal(mux.size, 1);
    await mux.close();
  });

test("synchronous and asynchronous cancellation failures release the same session once", async () => {
  for (const asyncFailure of [false, true]) {
    let receiver, closes = 0;
    const route = {
      cancel() {
        receiver = this;
        if (asyncFailure) return Promise.reject(Error("cancel failed"));
        throw Error("cancel failed");
      },
      close() { closes++; },
    };
    const mux = createRouteMultiplexer({ profile: profile(), createRoute: () => route });
    const lane = await mux.open({ executionId: "one" });
    await Promise.all([lane.cancel(), lane.cancel()]);
    assert.equal(receiver, route);
    assert.equal(closes, 1);
    assert.equal(mux.size, 0);
    await mux.open({ executionId: "one" });
    await mux.close();
    assert.equal(closes, 2);
  }
});

test("rotation revokes the whole generation before a synchronous abort handler can reopen", async () => {
  const mux = createRouteMultiplexer({
    profile: profile(), maxLanes: 2, createRoute: ({ lease }) => ({ request: () => lease.revision }),
  });
  const first = await mux.open({ executionId: "first" });
  const second = await mux.open({ sessionId: "b", executionId: "second" });
  let reopened, state;
  first.signal.addEventListener("abort", () => {
    state = [mux.size, second.state, mux.getLane(second.id)];
    reopened = mux.open({ sessionId: "b", executionId: "second" });
  });
  await mux.rotate(profile("r2"));
  assert.deepEqual(state, [0, "stale", null]);
  const replacement = await reopened;
  await second.close();
  assert.equal(await replacement.request(), "r2");
  await assert.rejects(mux.open({ sessionId: "c", executionId: "second" }),
    { code: "RUNTIME_EXECUTION_EXISTS" });
  await mux.rotate(profile("r2", "c"));
  replacement.assertActive();
  await mux.close();
  await assert.rejects(mux.open(), { code: "RUNTIME_CLOSED" });
});

test("failed setup and binding release once, preserving unrelated reservations", async () => {
  let attempts = 0, closed = 0;
  const mux = createRouteMultiplexer({
    profile: profile(), maxLanes: 1,
    createRoute() {
      if (++attempts === 1) throw Error("setup");
      if (attempts === 2) return {
        get request() { throw Error("binding"); },
        close() { closed++; },
      };
      return { close() { closed++; } };
    },
  });
  for (const message of ["setup", "binding"]) {
    await assert.rejects(mux.open({ executionId: "same" }), { message });
    assert.equal(mux.size, 0);
  }
  const lane = await mux.open({ executionId: "same" });
  assert.throws(() => lane.cancel({ toString() { throw Error("bad reason"); } }), /bad reason/);
  await assert.rejects(mux.open({ sessionId: "other" }), { code: "RUNTIME_BUSY" });
  await mux.close();
  assert.equal(closed, 2);
});
