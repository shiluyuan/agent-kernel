import { createHash } from "node:crypto";
import { createRuntimeProfile } from "./runtime-profile.mjs";

const backends = new Set([
  "codex",
  "claude",
  "dsh",
  "acp-v1",
  "acp-v2",
  "bridge-v1",
]);
const bundleKind = "agent-kernel.agent-bundle";
const schemaVersion = "agent.bundle/v1";
const secretKeys = new Set([
  "apiKey",
  "api_key",
  "authorization",
  "credentials",
  "headers",
  "password",
  "secret",
  "secrets",
  "token",
]);

function text(value, name, max = 256) {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new TypeError(`Invalid agent bundle ${name}`);
  return value;
}

function optionalText(value, name, max = 256) {
  return value === undefined ? undefined : text(value, name, max);
}

function list(value, name, max = 64) {
  if (!Array.isArray(value) || value.length > max)
    throw new TypeError(`Invalid agent bundle ${name}`);
  const result = value.map((item) => text(item, name));
  if (new Set(result).size !== result.length)
    throw new TypeError(`Duplicate agent bundle ${name}`);
  return result;
}

function keysOnly(value, allowed, name) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError(`Invalid agent bundle ${name}`);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError(`Unknown agent bundle ${name}.${key}`);
    if (secretKeys.has(key)) throw new TypeError(`Secrets are not allowed in agent bundle ${name}`);
  }
}

function tools(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 256)
    throw new TypeError("Invalid agent bundle capabilities.tools");
  const result = value.map((tool) => {
    keysOnly(tool, new Set(["name", "transport"]), "capabilities.tools");
    const name = text(tool.name, "tool name");
    if (tool.transport !== "callback" && tool.transport !== "mcp")
      throw new TypeError("Invalid agent bundle tool transport");
    return { name, transport: tool.transport };
  });
  if (new Set(result.map((tool) => tool.name)).size !== result.length)
    throw new TypeError("Duplicate agent bundle tool");
  return result;
}

function resources(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64)
    throw new TypeError("Invalid agent bundle resources");
  return value.map((resource) => {
    keysOnly(resource, new Set(["kind", "ref", "access", "revision"]), "resources");
    const access = resource.access ?? "read_only";
    if (access !== "read_only" && access !== "read_write")
      throw new TypeError("Invalid agent bundle resource access");
    return Object.freeze({
      kind: text(resource.kind, "resource kind"),
      ref: text(resource.ref, "resource ref"),
      access,
      ...(resource.revision === undefined
        ? {}
        : { revision: text(resource.revision, "resource revision") }),
    });
  });
}

function normalize(input) {
  keysOnly(
    input,
    new Set([
      "kind",
      "schemaVersion",
      "id",
      "version",
      "displayName",
      "description",
      "profile",
      "capabilities",
      "resources",
      "permissions",
      "events",
      "triggers",
      "compatibility",
    ]),
    "bundle",
  );
  if (input.kind !== bundleKind) throw new TypeError("Invalid agent bundle kind");
  if (input.schemaVersion !== schemaVersion)
    throw new TypeError("Unsupported agent bundle schemaVersion");
  const profile = input.profile;
  keysOnly(
    profile,
    new Set([
      "backend",
      "agentRef",
      "workspaceRef",
      "policyRef",
      "credentialRef",
      "model",
      "modelRef",
      "providerRef",
      "reasoningEffort",
      "modeId",
      "requiredCapabilities",
    ]),
    "profile",
  );
  if (!backends.has(profile.backend)) throw new TypeError("Invalid agent bundle profile.backend");
  const capabilities = input.capabilities ?? {};
  keysOnly(capabilities, new Set(["tools", "skills", "extensions"]), "capabilities");
  const permissions = input.permissions ?? {};
  keysOnly(permissions, new Set(["approvalMode", "allow" ]), "permissions");
  if (
    permissions.approvalMode !== undefined &&
    !["never", "on-risk", "always"].includes(permissions.approvalMode)
  )
    throw new TypeError("Invalid agent bundle permissions.approvalMode");
  const events = input.events ?? {};
  keysOnly(events, new Set(["detail", "persist"]), "events");
  if (events.detail !== undefined && !["compact", "full"].includes(events.detail))
    throw new TypeError("Invalid agent bundle events.detail");
  if (events.persist !== undefined && !["none", "ndjson"].includes(events.persist))
    throw new TypeError("Invalid agent bundle events.persist");
  const triggers = input.triggers ?? [];
  if (!Array.isArray(triggers) || triggers.length > 64)
    throw new TypeError("Invalid agent bundle triggers");
  const normalizedTriggers = triggers.map((trigger) => {
    keysOnly(trigger, new Set(["type", "ref", "enabled"]), "triggers");
    return Object.freeze({
      type: text(trigger.type, "trigger type"),
      ...(trigger.ref === undefined ? {} : { ref: text(trigger.ref, "trigger ref") }),
      ...(trigger.enabled === undefined ? {} : { enabled: Boolean(trigger.enabled) }),
    });
  });
  const compatibility = input.compatibility ?? {};
  keysOnly(compatibility, new Set(["kernel", "uiKit"]), "compatibility");
  return {
    kind: bundleKind,
    schemaVersion,
    id: text(input.id, "id"),
    version: text(input.version, "version", 64),
    displayName: text(input.displayName, "displayName", 128),
    ...(input.description === undefined ? {} : { description: text(input.description, "description", 4096) }),
    profile: {
      backend: profile.backend,
      ...(profile.agentRef === undefined ? {} : { agentRef: text(profile.agentRef, "profile.agentRef") }),
      workspaceRef: text(profile.workspaceRef, "profile.workspaceRef"),
      policyRef: text(profile.policyRef, "profile.policyRef"),
      ...(profile.credentialRef === undefined ? {} : { credentialRef: text(profile.credentialRef, "profile.credentialRef") }),
      ...(profile.model === undefined ? {} : { model: text(profile.model, "profile.model") }),
      ...(profile.modelRef === undefined ? {} : { modelRef: text(profile.modelRef, "profile.modelRef") }),
      ...(profile.providerRef === undefined ? {} : { providerRef: text(profile.providerRef, "profile.providerRef") }),
      ...(profile.reasoningEffort === undefined ? {} : { reasoningEffort: text(profile.reasoningEffort, "profile.reasoningEffort") }),
      ...(profile.modeId === undefined ? {} : { modeId: text(profile.modeId, "profile.modeId") }),
      requiredCapabilities: list(profile.requiredCapabilities ?? ["stream"], "requiredCapabilities"),
    },
    capabilities: {
      tools: tools(capabilities.tools),
      skills: list(capabilities.skills ?? [], "capabilities.skills"),
      extensions: list(capabilities.extensions ?? [], "capabilities.extensions"),
    },
    resources: resources(input.resources),
    permissions: {
      ...(permissions.approvalMode === undefined ? {} : { approvalMode: permissions.approvalMode }),
      ...(permissions.allow === undefined ? {} : { allow: list(permissions.allow, "permissions.allow") }),
    },
    events: {
      ...(events.detail === undefined ? {} : { detail: events.detail }),
      ...(events.persist === undefined ? {} : { persist: events.persist }),
    },
    triggers: normalizedTriggers,
    compatibility: {
      ...(compatibility.kernel === undefined ? {} : { kernel: text(compatibility.kernel, "compatibility.kernel", 64) }),
      ...(compatibility.uiKit === undefined ? {} : { uiKit: text(compatibility.uiKit, "compatibility.uiKit", 64) }),
    },
  };
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonicalize(value[key])]),
  );
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

export function validateAgentBundle(bundle) {
  const normalized = normalize(bundle);
  return deepFreeze(normalized);
}

export function hashAgentBundle(bundle) {
  const normalized = validateAgentBundle(bundle);
  return createHash("sha256").update(canonicalJson(normalized)).digest("hex");
}

export function exportAgentBundle(bundle, { pretty = true } = {}) {
  const normalized = validateAgentBundle(bundle);
  return JSON.stringify(normalized, null, pretty ? 2 : 0) + "\n";
}

export function previewAgentBundle(bundle, {
  availableBackends,
  availableCapabilities,
  availableTools,
  availableSkills,
} = {}) {
  try {
    const normalized = validateAgentBundle(bundle);
    const missingCapabilities = normalized.profile.requiredCapabilities.filter(
      (capability) => availableCapabilities !== undefined && !availableCapabilities.includes(capability),
    );
    const selectedTools = normalized.capabilities.tools.map((tool) => tool.name);
    const missingTools = selectedTools.filter(
      (tool) => availableTools !== undefined && !availableTools.includes(tool),
    );
    const missingSkills = normalized.capabilities.skills.filter(
      (skill) => availableSkills !== undefined && !availableSkills.includes(skill),
    );
    const backendUnavailable =
      availableBackends !== undefined && !availableBackends.includes(normalized.profile.backend);
    const errors = [
      ...(backendUnavailable ? [`backend_unavailable:${normalized.profile.backend}`] : []),
      ...missingCapabilities.map((capability) => `capability_unavailable:${capability}`),
      ...missingTools.map((tool) => `tool_unavailable:${tool}`),
      ...missingSkills.map((skill) => `skill_unavailable:${skill}`),
    ];
    return Object.freeze({
      valid: errors.length === 0,
      bundleHash: hashAgentBundle(normalized),
      bundleId: normalized.id,
      bundleVersion: normalized.version,
      backend: normalized.profile.backend,
      selectedTools,
      selectedSkills: normalized.capabilities.skills,
      selectedExtensions: normalized.capabilities.extensions,
      resources: normalized.resources,
      errors: Object.freeze(errors),
    });
  } catch (error) {
    return Object.freeze({
      valid: false,
      bundleHash: undefined,
      errors: Object.freeze([error instanceof Error ? error.message : String(error)]),
    });
  }
}

export function resolveAgentBundle(bundle, {
  ownerId,
  sessionId,
  actorId,
  revision,
} = {}) {
  const normalized = validateAgentBundle(bundle);
  const profile = createRuntimeProfile({
    ownerId,
    actorId,
    revision,
    sessionId,
    ...normalized.profile,
    skills: normalized.capabilities.skills,
    extensions: normalized.capabilities.extensions,
    tools: normalized.capabilities.tools,
  });
  return Object.freeze({
    bundle: normalized,
    bundleHash: hashAgentBundle(normalized),
    profile,
    resources: normalized.resources,
    permissions: normalized.permissions,
    events: normalized.events,
    triggers: normalized.triggers,
  });
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const nested of Object.values(value)) deepFreeze(nested);
  return Object.freeze(value);
}

