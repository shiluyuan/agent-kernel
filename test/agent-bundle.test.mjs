import assert from "node:assert/strict";
import test from "node:test";
import { assembleReview, reviewBundle } from "../examples/agent-bundle.mjs";
import { drivers } from "../bindings/node/dist/protocol.generated.mjs";
import {
  exportAgentBundle,
  hashAgentBundle,
  previewAgentBundle,
  resolveAgentBundle,
  validateAgentBundle,
} from "../bindings/node/dist/index.mjs";

const bundle = {
  kind: "agent-kernel.agent-bundle",
  schemaVersion: "agent.bundle/v1",
  id: "mri-reviewer",
  version: "1.2.0",
  displayName: "MRI Reviewer",
  profile: {
    backend: "dsh",
    workspaceRef: "mri-project",
    policyRef: "analysis-readonly",
    model: "gpt-5.6-luna",
    requiredCapabilities: ["stream", "callback-tools", "skills"],
  },
  capabilities: {
    tools: [{ name: "read_volume", transport: "callback" }],
    skills: ["mri-review"],
    extensions: [],
  },
  resources: [
    { kind: "dataset", ref: "study-42", access: "read_only", revision: "sha256:abc" },
  ],
  permissions: { approvalMode: "on-risk" },
  events: { detail: "compact", persist: "ndjson" },
  triggers: [{ type: "manual", enabled: true }],
  compatibility: { kernel: ">=0.8.0" },
};

test("agent bundles validate, hash deterministically and resolve to a runtime profile", () => {
  const normalized = validateAgentBundle(bundle);
  assert.equal(Object.isFrozen(normalized), true);
  assert.equal(Object.isFrozen(normalized.capabilities), true);
  assert.equal(hashAgentBundle(bundle), hashAgentBundle({ ...bundle, capabilities: { ...bundle.capabilities, tools: [...bundle.capabilities.tools] } }));
  const resolved = resolveAgentBundle(bundle, {
    ownerId: "mri:user-1",
    sessionId: "study:42",
    revision: "policy-3",
  });
  assert.equal(resolved.profile.runtimeSpec.backend, "dsh");
  assert.equal(resolved.profile.runtimeSpec.sessionId, "study:42");
  assert.deepEqual(resolved.profile.runtimeSpec.tools, [{ name: "read_volume", transport: "callback" }]);
  assert.deepEqual(resolved.resources[0], bundle.resources[0]);
});

test("bundle preview reports missing runtime capabilities without starting a worker", () => {
  const preview = previewAgentBundle(bundle, {
    availableBackends: ["dsh"],
    availableCapabilities: ["stream"],
    availableTools: ["read_volume"],
    availableSkills: [],
  });
  assert.equal(preview.valid, false);
  assert.deepEqual(preview.errors, ["capability_unavailable:callback-tools", "capability_unavailable:skills", "skill_unavailable:mri-review"]);
});

test("bundle export is deterministic and rejects secrets or transport commands", () => {
  const output = exportAgentBundle(bundle, { pretty: false });
  assert.equal(output.endsWith("\n"), true);
  assert.equal(output.includes("gpt-5.6-luna"), true);
  assert.throws(
    () => validateAgentBundle({ ...bundle, apiKey: "must-never-be-here" }),
    /Secrets are not allowed|Unknown agent bundle/,
  );
  assert.throws(
    () => validateAgentBundle({ ...bundle, profile: { ...bundle.profile, command: "/bin/sh" } }),
    /Unknown agent bundle profile.command/,
  );
});

test("bundle trigger flags must be booleans and normalized results stay immutable", () => {
  for (const enabled of ["false", "true", 0, 1, null, {}]) {
    assert.throws(
      () => validateAgentBundle({ ...bundle, triggers: [{ type: "manual", enabled }] }),
      /trigger.enabled/,
    );
  }
  const normalized = validateAgentBundle({
    ...bundle,
    triggers: [{ type: "manual", enabled: false }, { type: "scheduled" }],
  });
  assert.equal(normalized.triggers[0].enabled, false);
  assert.equal(Object.hasOwn(normalized.triggers[1], "enabled"), false);
  assert.ok(Object.isFrozen(normalized.triggers[0]));
  assert.ok(Object.isFrozen(normalized.resources[0]));
  assert.ok(Object.isFrozen(previewAgentBundle(bundle).selectedTools));
  assert.throws(
    () => validateAgentBundle({ ...bundle, profile: { ...bundle.profile, headers: {} } }),
    /Unknown agent bundle profile.headers/,
  );
});

test("bundle backends follow the generated protocol and the v1 digest is stable", () => {
  for (const { backend } of drivers) {
    const profile = { ...bundle.profile, backend };
    assert.equal(validateAgentBundle({ ...bundle, profile }).profile.backend, backend);
  }
  assert.throws(
    () => validateAgentBundle({ ...bundle, profile: { ...bundle.profile, backend: "missing" } }),
    /profile.backend/,
  );
  const expected = "5e72690c704d24e78d57b7dc1f5b736fc56bd657dd5f39418f8c89c3f9b8b900";
  assert.equal(hashAgentBundle(reviewBundle), expected);
  assert.equal(previewAgentBundle(reviewBundle).bundleHash, expected);
  assert.equal(resolveAgentBundle(reviewBundle, { ownerId: "o", sessionId: "s" }).bundleHash, expected);
});

test("review example uses the worker decision and binds its revision before opening the route", async () => {
  const identity = { ownerId: "owner", actorId: "actor", sessionId: "session", revision: "policy-1" };
  const turn = { executionId: "ex", epoch: "2", runId: "run", input: "Review my selection" };
  const request = {
    ...reviewBundle,
    capabilities: { ...reviewBundle.capabilities, extensions: ["review"] },
  };
  const seen = [];
  const assembly = await assembleReview({
    async preview(spec) {
      seen.push(spec);
      return { valid: true, extensionRevision: 7 };
    },
  }, identity, request, turn);
  const original = resolveAgentBundle(request, identity);
  assert.deepEqual(seen, [{ ...turn, ...original.profile.runtimeSpec }]);
  assert.deepEqual(assembly.profile.runtimeSpec, { ...original.profile.runtimeSpec, extensionRevision: 7 });
  assert.equal(assembly.profile.actorId, identity.actorId);
  assert.equal(assembly.profile.revision, identity.revision);
  assert.equal(assembly.bundleHash, original.bundleHash);
  assert.ok(Object.isFrozen(assembly.profile.runtimeSpec));

  await assert.rejects(
    assembleReview({ async preview() { return { valid: false, reason: "tool_denied" }; } }, identity),
    /tool_denied/,
  );
  const plain = await assembleReview({
    async preview() { return { valid: true, extensionRevision: null }; },
  }, identity);
  assert.equal(Object.hasOwn(plain.profile.runtimeSpec, "extensionRevision"), false);
});

test("offline bundle preview checks extension availability, revision and resource access separately", () => {
  const resource = { ...bundle.resources[0], access: "read_write" };
  const b = { ...bundle, capabilities: { ...bundle.capabilities, extensions: ["review"] }, resources: [resource] };
  const preview = (grants) => previewAgentBundle(b, {
    availableExtensions: ["review"], availableResources: grants,
  });
  assert.equal(previewAgentBundle(b).valid, true);
  assert.deepEqual(previewAgentBundle(b, { availableExtensions: [] }).errors, ["extension_unavailable:review"]);
  assert.deepEqual(preview([]).errors, ["resource_unavailable:dataset:study-42"]);
  assert.deepEqual(preview(bundle.resources).errors, ["resource_read_only:dataset:study-42"]);
  assert.deepEqual(preview([{ ...resource, revision: "stale" }]).errors,
    ["resource_revision_mismatch:dataset:study-42"]);
  assert.equal(preview([resource]).valid, true);
  assert.equal(preview([resource, resource]).valid, false);
  assert.equal(preview([resource]).bundleHash, hashAgentBundle(b));
});

test("bundle lists never turn a sparse manifest into a partial grant", () => {
  for (const name of ["tools", "skills", "extensions"])
    assert.throws(() => validateAgentBundle({ ...bundle, capabilities: { [name]: Array(1) } }));
  assert.throws(() => validateAgentBundle({ ...bundle, triggers: Array(1) }));
});

test("assembly never serializes untrusted objects or accepts synthetic private slots", () => {
  let reads = 0;
  const profile = { ...bundle.profile };
  Object.defineProperty(profile, "model", {
    enumerable: true, get() { reads++; return "private"; },
  });
  const injected = { slot: 0, units: 2, toJSON() { reads++; return "x"; } };
  for (const bad of [
    { ...bundle, profile },
    { ...bundle, id: injected },
    { ...bundle, id: { slot: 0, units: 1 } },
    { ...bundle, triggers: [{ type: "manual", enabled: NaN }] },
    { ...bundle, resources: [{ kind: "file", ref: BigInt(1) }] },
    { ...bundle, capabilities: { skills: ["s", "s"] } },
    { ...bundle, permissions: Object.create({ approvalMode: "never" }) },
  ]) assert.throws(() => validateAgentBundle(bad), TypeError);
  assert.equal(reads, 0);
  const label = "🙂".repeat(64);
  assert.equal(validateAgentBundle({ ...bundle, displayName: label }).displayName, label);
  assert.throws(() => validateAgentBundle({ ...bundle, displayName: label + "a" }), TypeError);
  assert.throws(() => validateAgentBundle({ ...bundle, displayName: "\ufeff" }), TypeError);
  assert.equal(validateAgentBundle({ ...bundle, displayName: "\u0085" }).displayName, "\u0085");
});
