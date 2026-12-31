import assert from "node:assert/strict";
import test from "node:test";
import { runtimeBinding as clientBinding } from "../bindings/node/dist/runtime/runtime-binding.mjs";
import { runtimeBinding as hostBinding } from "../bindings/host/dist/runtime-binding.generated.mjs";
import { createRuntimeProfile } from "../bindings/node/dist/runtime/runtime-profile.mjs";
import { levels } from "../bindings/gateway/dist/levels.mjs";

const route = {
  ownerId: "owner",
  sessionId: "session",
  workspaceRef: "ws",
  policyRef: "p",
  backend: "dsh",
  modelRef: "alias",
  model: "fallback",
};
const gateway = (name) => ({
  apiKeyEnv: name,
  get private() {
    throw Error("private gateway data must remain local");
  },
});
const base = gateway("BASE"),
  alternate = gateway("ALTERNATE");
const config = {
  backends: { dsh: {} },
  policies: { p: {} },
  modelProfiles: {
    alias: {
      model: "wire",
      gateway: "base",
      defaultReasoningEffort: "low",
      reasoningEfforts: ["low", "high"],
    },
  },
  modelGateways: { base, alternate },
};

test("client and Host use identical Rust selectors without serializing private gateway details", () => {
  for (const bind of [clientBinding, hostBinding]) {
    const a = bind(config, route);
    assert.equal(a.model.model, "wire");
    assert.equal(a.model.reasoningEffort, "low");
    assert.equal(a.apiKeySource, "BASE");
    assert.equal(a.model.gateway, base);
    const b = bind(config, { ...route, providerRef: "alternate", reasoningEffort: "high" });
    assert.equal(b.model.model, "wire");
    assert.equal(b.model.reasoningEffort, "high");
    assert.equal(b.model.gateway, alternate);
    assert.equal(b.apiKeySource, "ALTERNATE");
    assert.throws(() => bind(config, { ...route, reasoningEffort: "medium" }), TypeError);
    assert.equal(bind(config, { ...route, modelRef: undefined }).model.model, "fallback");
    assert.equal(bind(config, { ...route, providerRef: "absent" }).resolved, false);
    assert.equal(bind(config, { ...route, modelRef: "constructor" }).model.model, "constructor");
  }
});

test("profile admission follows the gateway's effort levels and rejects missing model inputs", () => {
  for (const reasoningEffort of levels)
    assert.equal(
      createRuntimeProfile({ ...route, reasoningEffort }).runtimeSpec.reasoningEffort,
      reasoningEffort,
    );
  assert.throws(
    () => createRuntimeProfile({ ...route, reasoningEffort: "automatic" }),
    /reasoningEffort/,
  );
  assert.throws(
    () =>
      createRuntimeProfile({
        ...route,
        modelRef: undefined,
        model: undefined,
        reasoningEffort: "low",
      }),
    /reasoningEffort/,
  );
});

test("a trapped or unusually large shared scratch heap cannot poison the next decision", async (t) => {
  const { policy, decide, createDecider } = await import("../bindings/node/dist/rust-policy.mjs?fault");
  const isolated = createDecider("settlement");
  isolated("dsh.delta", { attemptId: "a", text: "pending" });
  const Real = WebAssembly.Instance;
  const mock = t.mock.method(WebAssembly, "Instance", function (module) {
    const api = new Real(module).exports;
    return {
      exports: {
        ...api,
        decision_run() {
          throw new WebAssembly.RuntimeError("fixture");
        },
      },
    };
  });
  const broken = policy();
  mock.mock.restore();
  const attempt = () => decide("routing", "history", [1, 64]);
  assert.throws(attempt, WebAssembly.RuntimeError);
  const fresh = policy();
  assert.notEqual(fresh, broken);
  assert.equal(attempt(), true);
  fresh.memory.grow(256);
  assert.equal(attempt(), true);
  assert.notEqual(fresh, policy());
  assert.equal(isolated("verify"), false);
});
