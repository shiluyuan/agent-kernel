import assert from "node:assert/strict";
import test from "node:test";
import {
  createKernelClient,
  createRuntimeProfile,
  runtimeProfileOptions,
} from "../bindings/node/index.mjs";

test("runtime profiles freeze stable route identity and fork sessions safely", () => {
  const profile = createRuntimeProfile({
    ownerId: "team-a",
    actorId: "operator-1",
    revision: "policy-7",
    backend: "dsh",
    sessionId: "session-1",
    workspaceRef: "mri-project",
    policyRef: "analysis-readonly",
    model: "model-a",
    requiredCapabilities: ["stream", "callback-tools"],
    tools: [{ name: "read_volume", transport: "callback" }],
  });
  assert.equal(Object.isFrozen(profile), true);
  assert.equal(Object.isFrozen(profile.runtimeSpec), true);
  assert.deepEqual(runtimeProfileOptions(profile), {
    runtimeOwnerId: "team-a",
    runtimeActorId: "operator-1",
    runtimeRevision: "policy-7",
    runtimeSpec: profile.runtimeSpec,
  });
  const next = profile.forSession("session-2");
  assert.equal(next.ownerId, profile.ownerId);
  assert.equal(next.revision, profile.revision);
  assert.equal(next.runtimeSpec.sessionId, "session-2");
  assert.equal(profile.runtimeSpec.sessionId, "session-1");
});

test("runtime profiles reject unstable or ambiguous identities", () => {
  const base = {
    ownerId: "team-a",
    backend: "dsh",
    sessionId: "session-1",
    workspaceRef: "project",
    policyRef: "policy",
  };
  assert.throws(
    () => createRuntimeProfile({ ...base, backend: "invalid" }),
    TypeError,
  );
  assert.throws(
    () => createRuntimeProfile({ ...base, ownerId: " " }),
    TypeError,
  );
  assert.throws(
    () =>
      createRuntimeProfile({
        ...base,
        tools: [
          { name: "read", transport: "callback" },
          { name: "read", transport: "mcp" },
        ],
      }),
    TypeError,
  );
  assert.throws(
    () =>
      createRuntimeProfile({
        ...base,
        requiredCapabilities: ["stream", "stream"],
      }),
    TypeError,
  );
  assert.throws(
    () =>
      runtimeProfileOptions({
        kind: "agent-kernel.runtime-profile",
        version: 1,
        ownerId: "team-a",
        runtimeSpec: { ...base, input: "must not be stable" },
      }),
    TypeError,
  );
});

test("client does not allow profile identity to be silently overridden", async () => {
  const profile = createRuntimeProfile({
    ownerId: "team-a",
    backend: "dsh",
    sessionId: "session-1",
    workspaceRef: "project",
    policyRef: "policy",
  });
  await assert.rejects(
    createKernelClient({
      binary: "/missing/kernel",
      config: "/missing/config",
      runtimeProfile: profile,
      runtimeOwnerId: "other-owner",
      commitEvent() {},
    }),
    /Use runtimeProfile instead of individual runtime identity fields/,
  );
});
