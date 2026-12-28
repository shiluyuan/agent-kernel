import { hashCanonical } from "./canonical-json.mjs";
import { drivers } from "./protocol.generated.mjs";
import { normalizeResources, resourceIssues } from "./resource-manager.mjs";
import { createRuntimeProfile, toolsList } from "./runtime-profile.mjs";

const bundleKind = "agent-kernel.agent-bundle";
const schemaVersion = "agent.bundle/v1";

function text(value, name, max = 256) {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new TypeError(`Invalid agent bundle ${name}`);
  return value;
}

function list(value, name, max = 64) {
  if (!Array.isArray(value) || value.length > max)
    throw new TypeError(`Invalid agent bundle ${name}`);
  const result = Array.from(value, (item) => text(item, name));
  if (new Set(result).size !== result.length)
    throw new TypeError(`Duplicate agent bundle ${name}`);
  return result;
}

function keysOnly(value, allowed, name) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError(`Invalid agent bundle ${name}`);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError(`Unknown agent bundle ${name}.${key}`);
  }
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
  if (!drivers.some((driver) => driver.backend === profile.backend))
    throw new TypeError("Invalid agent bundle profile.backend");
  const capabilities = input.capabilities ?? {};
  keysOnly(capabilities, new Set(["tools", "skills", "extensions"]), "capabilities");
  const permissions = input.permissions ?? {};
  keysOnly(permissions, new Set(["approvalMode", "allow"]), "permissions");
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
  const normalizedTriggers = Array.from(triggers, (trigger) => {
    keysOnly(trigger, new Set(["type", "ref", "enabled"]), "triggers");
    if (trigger.enabled !== undefined && typeof trigger.enabled !== "boolean")
      throw new TypeError("Invalid agent bundle trigger.enabled");
    return {
      type: text(trigger.type, "trigger type"),
      ...(trigger.ref === undefined ? {} : { ref: text(trigger.ref, "trigger ref") }),
      ...(trigger.enabled === undefined ? {} : { enabled: trigger.enabled }),
    };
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
      tools: toolsList(capabilities.tools, true) ?? [],
      skills: list(capabilities.skills ?? [], "capabilities.skills"),
      extensions: list(capabilities.extensions ?? [], "capabilities.extensions"),
    },
    resources: normalizeResources(input.resources === undefined ? [] : input.resources, { bundle: true }),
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

export function validateAgentBundle(bundle) {
  return deepFreeze(normalize(bundle));
}

export function hashAgentBundle(bundle) {
  return hashCanonical(normalize(bundle));
}

export function exportAgentBundle(bundle, { pretty = true } = {}) {
  return JSON.stringify(normalize(bundle), null, pretty ? 2 : 0) + "\n";
}

/** Offline inventory hints only. Use client.preview(spec) for worker admission. */
export function previewAgentBundle(bundle, {
  availableBackends,
  availableCapabilities,
  availableTools,
  availableSkills,
  availableExtensions,
  availableResources,
} = {}) {
  try {
    const normalized = validateAgentBundle(bundle);
    const selectedTools = normalized.capabilities.tools.map((tool) => tool.name);
    const errors = resourceIssues(normalized.resources, availableResources);
    const inventory = [
      ["backend", [normalized.profile.backend], availableBackends],
      ["capability", normalized.profile.requiredCapabilities, availableCapabilities],
      ["tool", selectedTools, availableTools],
      ["skill", normalized.capabilities.skills, availableSkills],
      ["extension", normalized.capabilities.extensions, availableExtensions],
    ];
    for (const [kind, selected, available] of inventory) {
      if (available === undefined) continue;
      if (!Array.isArray(available)) throw new TypeError("Invalid inventory for " + kind);
      const provided = new Set(available);
      for (const id of selected)
        if (!provided.has(id)) errors.push(kind + "_unavailable:" + id);
    }
    return Object.freeze({
      valid: errors.length === 0,
      bundleHash: hashCanonical(normalized),
      bundleId: normalized.id,
      bundleVersion: normalized.version,
      backend: normalized.profile.backend,
      selectedTools: Object.freeze(selectedTools),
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
    bundleHash: hashCanonical(normalized),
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

