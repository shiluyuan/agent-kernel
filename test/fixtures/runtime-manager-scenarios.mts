import { createRuntimeProfile } from "../../bindings/node/dist/runtime/runtime-profile.mjs";

/**
 * Product-neutral routes used by the Runtime Manager contract tests.
 * Backends and modes are deployment choices, while profile identity remains
 * stable for the lifetime of a session.
 */
export const runtimeManagerScenarios = Object.freeze([
  Object.freeze({
    product: "mri",
    backend: "dsh",
    poolMode: "shared",
    ownerId: "mri-tenant:test",
    actorId: "mri-service:test",
    revision: "mri-policy-1",
    workspaceRef: "mri-project:test",
    policyRef: "mri-analysis-readonly",
    model: "configured-model",
    sessionPrefix: "mri-project",
    requiredCapabilities: Object.freeze(["stream", "callback-tools"]),
    tools: Object.freeze([
      Object.freeze({ name: "read_volume", transport: "callback" }),
      Object.freeze({ name: "write_annotation", transport: "callback" }),
    ]),
  }),
  Object.freeze({
    product: "loom",
    backend: "codex",
    poolMode: "shared",
    ownerId: "loom-team:test",
    actorId: "loom-user:test",
    revision: "loom-deployment-1",
    agentRef: "loom-coder",
    workspaceRef: "loom-workspace:test",
    policyRef: "loom-coder-policy",
    model: "configured-model",
    skills: Object.freeze(["review"]),
    sessionPrefix: "loom-task",
    requiredCapabilities: Object.freeze(["stream", "steer"]),
  }),
  Object.freeze({
    product: "ark",
    backend: "dsh",
    poolMode: "shared",
    ownerId: "ark-workspace:test",
    actorId: "ark-user:test",
    revision: "ark-bot-policy-1",
    botRef: "ark-bot",
    agentRef: "ark-agent",
    workspaceRef: "ark-workspace:test",
    policyRef: "ark-chat-policy",
    model: "configured-model",
    extensions: Object.freeze(["tasks"]),
    extensionRevision: 1,
    sessionPrefix: "ark-conversation",
    requiredCapabilities: Object.freeze(["stream", "callback-tools"]),
    tools: Object.freeze([
      Object.freeze({ name: "create_background_task", transport: "callback" }),
    ]),
  }),
]);

export const runtimeManagerForbiddenProfileKeys = Object.freeze([
  "input",
  "history",
  "attachments",
  "runId",
  "executionId",
  "nativeSessionId",
]);

export function scenarioProfile(scenario, sessionSuffix = "one") {
  return createRuntimeProfile({
    ownerId: scenario.ownerId,
    actorId: scenario.actorId,
    revision: scenario.revision,
    backend: scenario.backend,
    sessionId: `${scenario.sessionPrefix}:${sessionSuffix}`,
    agentRef: scenario.agentRef,
    workspaceRef: scenario.workspaceRef,
    policyRef: scenario.policyRef,
    model: scenario.model,
    skills: scenario.skills,
    botRef: scenario.botRef,
    extensions: scenario.extensions,
    extensionRevision: scenario.extensionRevision,
    requiredCapabilities: scenario.requiredCapabilities,
    tools: scenario.tools,
  });
}

export function routeIdentity(profile) {
  return JSON.stringify({
    ownerId: profile.ownerId,
    actorId: profile.actorId,
    revision: profile.revision,
    ...profile.runtimeSpec,
  });
}
