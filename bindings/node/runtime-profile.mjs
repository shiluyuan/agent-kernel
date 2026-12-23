const backends = new Set([
  "codex",
  "claude",
  "dsh",
  "acp-v1",
  "acp-v2",
  "bridge-v1",
]);

const stableKeys = [
  "backend",
  "sessionId",
  "agentRef",
  "workspaceRef",
  "policyRef",
  "credentialRef",
  "modelRef",
  "providerRef",
  "model",
  "reasoningEffort",
  "modeId",
  "skills",
  "botRef",
  "extensions",
  "extensionRevision",
  "requiredCapabilities",
  "tools",
];

function text(value, name, max = 512) {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new TypeError("Invalid runtime profile " + name);
  return value;
}
function optionalText(value, name) {
  return value === undefined ? undefined : text(value, name);
}
function stringList(value, name, max = 64) {
  if (!Array.isArray(value) || value.length > max)
    throw new TypeError("Invalid runtime profile " + name);
  const list = value.map((item) => text(item, name, 256));
  if (new Set(list).size !== list.length)
    throw new TypeError("Duplicate runtime profile " + name);
  return Object.freeze(list);
}
function toolsList(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 256)
    throw new TypeError("Invalid runtime profile tools");
  const tools = value.map((tool) => {
    if (!tool || typeof tool !== "object")
      throw new TypeError("Invalid runtime profile tool");
    const name = text(tool.name, "tool name", 256);
    if (tool.transport !== "callback" && tool.transport !== "mcp")
      throw new TypeError("Invalid runtime profile tool transport");
    return Object.freeze({ name, transport: tool.transport });
  });
  if (new Set(tools.map((tool) => tool.name)).size !== tools.length)
    throw new TypeError("Duplicate runtime profile tool");
  return Object.freeze(tools);
}

/**
 * Create the immutable, stable part of a runtime route.
 * Per-turn input, run IDs, native IDs, history and attachments do not belong here.
 */
export function createRuntimeProfile({
  ownerId,
  actorId,
  revision,
  backend,
  sessionId,
  agentRef,
  workspaceRef,
  policyRef,
  credentialRef,
  modelRef,
  providerRef,
  model,
  reasoningEffort,
  modeId,
  skills = [],
  botRef,
  extensions = [],
  extensionRevision,
  requiredCapabilities = ["stream"],
  tools,
} = {}) {
  const owner = text(ownerId, "ownerId");
  const session = text(sessionId, "sessionId");
  if (!backends.has(backend))
    throw new TypeError("Invalid runtime profile backend");
  const spec = {
    backend,
    sessionId: session,
    agentRef: optionalText(agentRef, "agentRef"),
    workspaceRef: text(workspaceRef, "workspaceRef"),
    policyRef: text(policyRef, "policyRef"),
    credentialRef: optionalText(credentialRef, "credentialRef"),
    modelRef: optionalText(modelRef, "modelRef"),
    providerRef: optionalText(providerRef, "providerRef"),
    model: optionalText(model, "model"),
    // Canonical provider-neutral effort. The selected model gateway maps this
    // value to provider-specific fields such as reasoning_effort or
    // maxThinkingTokens. Keep it in the stable route identity so a change
    // cannot leak into a warm worker created for another effort.
    reasoningEffort: optionalText(reasoningEffort, "reasoningEffort"),
    modeId: optionalText(modeId, "modeId"),
    skills: stringList(skills, "skills"),
    botRef: optionalText(botRef, "botRef"),
    extensions: stringList(extensions, "extensions"),
    extensionRevision,
    requiredCapabilities: stringList(
      requiredCapabilities,
      "requiredCapabilities",
    ),
    tools: toolsList(tools),
  };
  if (
    extensionRevision !== undefined &&
    (!Number.isSafeInteger(extensionRevision) || extensionRevision < 0)
  )
    throw new TypeError("Invalid runtime profile extensionRevision");
  for (const key of stableKeys) if (spec[key] === undefined) delete spec[key];
  const profile = {
    kind: "agent-kernel.runtime-profile",
    version: 1,
    ownerId: owner,
    ...(actorId === undefined ? {} : { actorId: text(actorId, "actorId") }),
    ...(revision === undefined ? {} : { revision: text(revision, "revision") }),
    runtimeSpec: Object.freeze(spec),
    forSession(nextSessionId) {
      return createRuntimeProfile({
        ownerId: owner,
        actorId,
        revision,
        ...spec,
        sessionId: nextSessionId,
      });
    },
  };
  return Object.freeze(profile);
}

export function runtimeProfileOptions(profile) {
  if (
    !profile ||
    profile.kind !== "agent-kernel.runtime-profile" ||
    profile.version !== 1 ||
    typeof profile.ownerId !== "string" ||
    !profile.runtimeSpec ||
    Object.keys(profile.runtimeSpec).some((key) => !stableKeys.includes(key))
  )
    throw new TypeError("Invalid runtime profile");
  const checked = createRuntimeProfile({
    ownerId: profile.ownerId,
    actorId: profile.actorId,
    revision: profile.revision,
    ...profile.runtimeSpec,
  });
  return {
    runtimeOwnerId: checked.ownerId,
    ...(checked.actorId === undefined
      ? {}
      : { runtimeActorId: checked.actorId }),
    ...(checked.revision === undefined
      ? {}
      : { runtimeRevision: checked.revision }),
    runtimeSpec: checked.runtimeSpec,
  };
}
