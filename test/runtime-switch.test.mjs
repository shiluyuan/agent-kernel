import assert from "node:assert/strict";
import test from "node:test";
import { createRouteMultiplexer, createRuntimeProfile } from "../bindings/node/dist/index.mjs";

function profile({ backend = "dsh", model = "deepseek-chat", reasoningEffort = "medium", revision = "r1" } = {}) {
  return createRuntimeProfile({
    ownerId: "workspace",
    actorId: "operator",
    revision,
    backend,
    sessionId: "conversation-1",
    workspaceRef: "project",
    policyRef: "chat",
    model,
    reasoningEffort,
    requiredCapabilities: ["stream"],
  });
}

test("one conversation can rotate harness, model and reasoning effort", async () => {
  const created = [];
  const mux = createRouteMultiplexer({
    profile: profile(),
    createRoute: ({ profile: active }) => {
      created.push({
        backend: active.runtimeSpec.backend,
        model: active.runtimeSpec.model,
        reasoningEffort: active.runtimeSpec.reasoningEffort,
      });
      return {
        request(input) {
          return {
            input,
            backend: active.runtimeSpec.backend,
            model: active.runtimeSpec.model,
            reasoningEffort: active.runtimeSpec.reasoningEffort,
          };
        },
      };
    },
  });

  const first = await mux.open({ executionId: "exec-1" });
  assert.deepEqual(await first.request({ text: "first" }), {
    input: { text: "first" },
    backend: "dsh",
    model: "deepseek-chat",
    reasoningEffort: "medium",
  });

  await mux.rotate(profile({
    backend: "codex",
    model: "gpt-5.6-luna",
    reasoningEffort: "high",
    revision: "r2",
  }));
  await assert.rejects(first.request({ text: "stale" }), { code: "RUNTIME_PROFILE_STALE" });

  // The host owns durable history. The new route receives the reconstructed
  // conversation, so the user can continue the same conversation after the
  // route switch without attempting an incompatible native resume.
  const second = await mux.open({ executionId: "exec-2" });
  assert.deepEqual(await second.request({
    history: [{ role: "user", content: "first" }, { role: "assistant", content: "reply" }],
    text: "continue",
  }), {
    input: {
      history: [{ role: "user", content: "first" }, { role: "assistant", content: "reply" }],
      text: "continue",
    },
    backend: "codex",
    model: "gpt-5.6-luna",
    reasoningEffort: "high",
  });
  assert.deepEqual(created, [
    { backend: "dsh", model: "deepseek-chat", reasoningEffort: "medium" },
    { backend: "codex", model: "gpt-5.6-luna", reasoningEffort: "high" },
  ]);
  await mux.close();
});

test("reasoning effort remains part of route identity", async () => {
  const mux = createRouteMultiplexer({
    profile: profile({ reasoningEffort: "low" }),
    createRoute: ({ profile: active }) => ({
      request() { return active.runtimeSpec.reasoningEffort; },
    }),
  });
  const low = await mux.open({ executionId: "low" });
  assert.equal(await low.request(), "low");
  await mux.rotate(profile({ reasoningEffort: "high", revision: "r2" }));
  await assert.rejects(low.request(), { code: "RUNTIME_PROFILE_STALE" });
  const high = await mux.open({ executionId: "high" });
  assert.equal(await high.request(), "high");
  await mux.close();
});
