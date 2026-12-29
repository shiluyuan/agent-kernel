import { decide } from "./rust-policy.mjs";
import { drivers } from "./protocol.generated.mjs";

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
  const list = Array.from(value, (item) => text(item, name, 256));
  if (new Set(list).size !== list.length)
    throw new TypeError("Duplicate runtime profile " + name);
  return Object.freeze(list);
}
export function toolsList(value, strict = false) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 256)
    throw new TypeError("Invalid runtime profile tools");
  const tools = Array.from(value, (tool) => {
    if (!tool || typeof tool !== "object")
      throw new TypeError("Invalid runtime profile tool");
    if (strict && (Array.isArray(tool) || Object.keys(tool).some(k => k !== "name" && k !== "transport")))
      throw new TypeError("Unknown agent bundle capabilities.tools field");
    const name = text(tool.name, "tool name", 256);
    if (tool.transport !== "callback" && tool.transport !== "mcp")
      throw new TypeError("Invalid runtime profile tool transport");
    return Object.freeze({ name, transport: tool.transport });
  });
  if (new Set(tools.map((tool) => tool.name)).size !== tools.length)
    throw new TypeError("Duplicate runtime profile tool");
  return Object.freeze(tools);
}

// Positive list shared by profile normalization, admission and continuation.
// Never inherit a route field from a previous execution's start parameters.
const fields = {
  backend(value) {
    if (!drivers.some((d) => d.backend === value))
      throw new TypeError("Invalid runtime profile backend");
    return value;
  },
  sessionId: text,
  agentRef: optionalText,
  workspaceRef: text,
  policyRef: text,
  credentialRef: optionalText,
  modelRef: optionalText,
  providerRef: optionalText,
  model: optionalText,
  reasoningEffort: optionalText,
  modeId: optionalText,
  skills: (value = []) => stringList(value, "skills"),
  botRef: optionalText,
  extensions: (value = []) => stringList(value, "extensions"),
  extensionRevision(value) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
      throw new TypeError("Invalid runtime profile extensionRevision");
    return value;
  },
  requiredCapabilities: (value = ["stream"]) => stringList(value, "requiredCapabilities"),
  tools: value => toolsList(value),
};

export function continuationSpec(start, route, history) {
  const spec = { ...start, history };
  for (const key of Object.keys(fields)) delete spec[key];
  return { ...spec, ...route };
}

export function createRuntimeProfile(input = {}) {
  const { ownerId, actorId, revision } = input;
  const owner = text(ownerId, "ownerId");
  const spec = {};
  for (const [key, check] of Object.entries(fields)) {
    const value = check(input[key], key);
    if (value !== undefined) spec[key] = value;
  }
  if (spec.reasoningEffort !== undefined &&
      !decide("routing", "effort", [spec.modelRef != null || spec.model != null, spec.reasoningEffort]))
    throw new TypeError("Invalid runtime profile reasoningEffort");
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
    Object.keys(profile.runtimeSpec).some((key) => !Object.hasOwn(fields, key))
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
