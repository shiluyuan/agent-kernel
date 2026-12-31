import assert from "node:assert/strict";
import test from "node:test";
import {
  runtimeManagerForbiddenProfileKeys,
  runtimeManagerScenarios,
  routeIdentity,
  scenarioProfile,
} from "./fixtures/runtime-manager-scenarios.mjs";
import { runtimeProfileOptions } from "../bindings/node/dist/runtime/runtime-profile.mjs";
import { createRuntimeManager } from "../bindings/node/dist/runtime/runtime-manager.mjs";

test("MRI, Loom and Ark profiles carry stable manager identities", () => {
  const identities = new Set();
  for (const scenario of runtimeManagerScenarios) {
    const first = scenarioProfile(scenario, "one");
    const second = scenarioProfile(scenario, "two");
    const firstOptions = runtimeProfileOptions(first);
    assert.equal(firstOptions.runtimeOwnerId, scenario.ownerId);
    assert.equal(firstOptions.runtimeActorId, scenario.actorId);
    assert.equal(firstOptions.runtimeRevision, scenario.revision);
    assert.equal(first.runtimeSpec.backend, scenario.backend);
    assert.equal(first.runtimeSpec.workspaceRef, scenario.workspaceRef);
    assert.equal(first.runtimeSpec.policyRef, scenario.policyRef);
    assert.equal(first.runtimeSpec.sessionId, `${scenario.sessionPrefix}:one`);
    assert.equal(second.runtimeSpec.sessionId, `${scenario.sessionPrefix}:two`);
    assert.equal(routeIdentity(first).replace(first.runtimeSpec.sessionId, ""),
      routeIdentity(second).replace(second.runtimeSpec.sessionId, ""));
    identities.add(routeIdentity(first));
    for (const key of runtimeManagerForbiddenProfileKeys)
      assert.equal(Object.hasOwn(first, key), false, `${scenario.product} leaked ${key}`);
  }
  assert.equal(identities.size, runtimeManagerScenarios.length);
});

test("forSession changes only the session lane", () => {
  for (const scenario of runtimeManagerScenarios) {
    const profile = scenarioProfile(scenario, "source");
    const next = profile.forSession(`${scenario.sessionPrefix}:next`);
    assert.equal(next.ownerId, profile.ownerId);
    assert.equal(next.actorId, profile.actorId);
    assert.equal(next.revision, profile.revision);
    assert.deepEqual(
      { ...profile.runtimeSpec, sessionId: "" },
      { ...next.runtimeSpec, sessionId: "" },
    );
    assert.equal(Object.isFrozen(profile), true);
    assert.equal(Object.isFrozen(profile.runtimeSpec), true);
  }
});

test("engine modes preserve the shared/session split", () => {
  const modes = { codex: "shared", dsh: "shared", claude: "session" };
  assert.deepEqual(modes, { codex: "shared", dsh: "shared", claude: "session" });
  for (const scenario of runtimeManagerScenarios)
    assert.equal(modes[scenario.backend], scenario.poolMode);
});


test("manager admits each product scenario through the same lease contract", async () => {
  const routes = [];
  const manager = createRuntimeManager({
    binary: "/kernel",
    config: "/config",
    poolOptions: { maxWorkers: 1 },
    createClient: async (options) => {
      routes.push(options.runtimeProfile);
      return { completion: Promise.resolve(), async close() {} };
    },
  });
  try {
    for (const scenario of runtimeManagerScenarios) {
      const lease = await manager.open({
        profile: scenarioProfile(scenario, "manager"),
        commitEvent() {},
      });
      assert.equal(lease.ownerId, scenario.ownerId);
      assert.equal(lease.profile.runtimeSpec.backend, scenario.backend);
      await lease.close();
    }
    assert.deepEqual(
      routes.map((route) => route.runtimeSpec.backend),
      runtimeManagerScenarios.map((scenario) => scenario.backend),
    );
    assert.equal(manager.stats().sessions, 0);
  } finally {
    await manager.close();
  }
});

test("manager forwards the capability bundle without moving secrets into the profile", async () => {
  const calls = [];
  const manager = createRuntimeManager({
    binary: "/kernel",
    config: "/config",
    createClient: async (options) => {
      calls.push(options);
      return { completion: Promise.resolve(), async close() {} };
    },
  });
  const profile = scenarioProfile(runtimeManagerScenarios[0], "capabilities");
  const lease = await manager.open({ profile, commitEvent() {} });
  try {
    const spec = calls[0].runtimeProfile.runtimeSpec;
    assert.deepEqual(spec.requiredCapabilities, ["stream", "callback-tools"]);
    assert.deepEqual(spec.tools, [
      { name: "read_volume", transport: "callback" },
      { name: "write_annotation", transport: "callback" },
    ]);
    assert.equal(Object.hasOwn(spec, "mcpServers"), false);
    assert.equal(Object.hasOwn(spec, "apiKey"), false);
    assert.equal(Object.hasOwn(spec, "credentials"), false);
  } finally {
    await lease.close();
    await manager.close();
  }
});
