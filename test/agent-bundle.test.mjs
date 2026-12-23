import assert from "node:assert/strict";
import test from "node:test";
import {
  exportAgentBundle,
  hashAgentBundle,
  previewAgentBundle,
  resolveAgentBundle,
  validateAgentBundle,
} from "../bindings/node/index.mjs";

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
