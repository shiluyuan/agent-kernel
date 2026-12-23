import { createHash } from "node:crypto";

const transports = new Set(["stdio", "http", "sse", "callback"]);
const capabilities = new Set(["mcp", "callback-tools"]);
const sensitiveKey = /^(?:url|uri|endpoint|headers?|authorization|command|args?|env|cwd|(?:api[_-]?)?key|token|secret|password|credential|cookie)$/i;
const sensitiveValue = /(?:https?:\/\/|file:\/\/|(?:^|[^a-z])sk-[a-z0-9])/i;

function text(value, field, max = 256) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > max ||
    /[\u0000-\u001f]/.test(value) ||
    sensitiveValue.test(value)
  )
    throw new TypeError(`Invalid MCP snapshot ${field}`);
  return value.trim();
}

function logicalRef(value, field) {
  const ref = text(value, field, 512);
  if (
    ref.startsWith("/") ||
    ref.startsWith("\\") ||
    ref.startsWith("~") ||
    ref.split(/[\\/]/).some((part) => part === "." || part === "..") ||
    sensitiveValue.test(ref)
  )
    throw new TypeError(`MCP snapshot ${field} must be a non-secret logical identifier`);
  return ref;
}

function safeValue(value, seen = new Set()) {
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    if (typeof value === "number" && !Number.isFinite(value))
      throw new TypeError("MCP snapshot values must be finite");
    return value;
  }
  if (typeof value === "string") {
    if (value.length > 4096 || /[\u0000-\u001f]/.test(value) || sensitiveValue.test(value))
      throw new TypeError("MCP snapshot contains a restricted value");
    return value;
  }
  if (!value || typeof value !== "object" || seen.has(value))
    throw new TypeError("MCP snapshot values must be acyclic JSON");
  seen.add(value);
  if (Array.isArray(value)) {
    if (value.length > 256) throw new TypeError("MCP snapshot array is too large");
    const result = value.map((entry) => safeValue(entry, seen));
    seen.delete(value);
    return result;
  }
  const result = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key.length > 128 || sensitiveKey.test(key))
      throw new TypeError(`MCP snapshot field ${key} is restricted`);
    result[key] = safeValue(entry, seen);
  }
  seen.delete(value);
  return result;
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]),
  );
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

function assertSnapshotKeys(snapshot) {
  const allowed = new Set([
    "kind", "version", "policyRef", "workspaceRef", "revision",
    "servers", "tools", "permissions", "hash",
  ]);
  for (const key of Object.keys(snapshot))
    if (!allowed.has(key)) throw new TypeError(`Unknown MCP snapshot field ${key}`);
}

function normalizeServer(server) {
  if (!server || typeof server !== "object" || Array.isArray(server))
    throw new TypeError("Invalid MCP snapshot server");
  const allowed = new Set(["id", "name", "transport", "version"]);
  for (const key of Object.keys(server))
    if (!allowed.has(key)) throw new TypeError(`Unknown MCP server field ${key}`);
  const transport = text(server.transport, "server transport", 32).toLowerCase();
  if (!transports.has(transport)) throw new TypeError("Unsupported MCP server transport");
  return Object.freeze({
    id: logicalRef(server.id, "server id"),
    name: text(server.name, "server name"),
    transport,
    ...(server.version === undefined ? {} : { version: text(server.version, "server version", 64) }),
  });
}

function normalizeTool(tool, serverIds) {
  if (!tool || typeof tool !== "object" || Array.isArray(tool))
    throw new TypeError("Invalid MCP snapshot tool");
  const allowed = new Set(["name", "description", "serverId", "inputSchema", "requiredCapability"]);
  for (const key of Object.keys(tool))
    if (!allowed.has(key)) throw new TypeError(`Unknown MCP tool field ${key}`);
  const serverId = logicalRef(tool.serverId, "tool serverId");
  if (!serverIds.has(serverId)) throw new TypeError(`Unknown MCP tool server ${serverId}`);
  const requiredCapability = text(tool.requiredCapability ?? "mcp", "tool capability", 64);
  if (!capabilities.has(requiredCapability)) throw new TypeError("Unsupported MCP tool capability");
  const inputSchema = safeValue(tool.inputSchema ?? { type: "object" });
  if (!inputSchema || Array.isArray(inputSchema) || typeof inputSchema !== "object")
    throw new TypeError("MCP tool inputSchema must be an object");
  return Object.freeze({
    name: logicalRef(tool.name, "tool name"),
    description: text(tool.description, "tool description", 4096),
    serverId,
    inputSchema: Object.freeze(inputSchema),
    requiredCapability,
  });
}

function normalizePermissions(permissions = {}) {
  if (!permissions || typeof permissions !== "object" || Array.isArray(permissions))
    throw new TypeError("Invalid MCP snapshot permissions");
  const allowed = new Set(["allowedCapabilities", "deniedCapabilities"]);
  for (const key of Object.keys(permissions))
    if (!allowed.has(key)) throw new TypeError(`Unknown MCP permission field ${key}`);
  const normalize = (value, field) => {
    if (!Array.isArray(value) || value.length > capabilities.size)
      throw new TypeError(`Invalid MCP permission ${field}`);
    const result = [...new Set(value.map((entry) => text(entry, field, 64)))];
    for (const capability of result)
      if (!capabilities.has(capability)) throw new TypeError(`Unsupported MCP permission ${capability}`);
    return result.sort();
  };
  const allowedCapabilities = normalize(permissions.allowedCapabilities ?? [], "allowedCapabilities");
  const deniedCapabilities = normalize(permissions.deniedCapabilities ?? [], "deniedCapabilities");
  if (allowedCapabilities.some((capability) => deniedCapabilities.includes(capability)))
    throw new TypeError("MCP permissions cannot allow and deny the same capability");
  return Object.freeze({
    allowedCapabilities,
    deniedCapabilities,
  });
}

function freezeDeep(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const nested of Object.values(value)) freezeDeep(nested);
  return Object.freeze(value);
}

/**
 * Creates a browser-safe, immutable MCP capability snapshot. It contains
 * only logical server IDs and tool schemas. The trusted adapter owns endpoint,
 * headers, process commands and credentials, and this value has no execution API.
 */
export function createMcpCapabilitySnapshot({
  policyRef,
  workspaceRef,
  revision = 0,
  servers = [],
  tools = [],
  permissions,
} = {}) {
  const policy = logicalRef(policyRef, "policyRef");
  const workspace = logicalRef(workspaceRef, "workspaceRef");
  if (!Number.isSafeInteger(revision) || revision < 0)
    throw new TypeError("MCP snapshot revision must be a non-negative integer");
  if (!Array.isArray(servers) || servers.length > 64)
    throw new TypeError("Invalid MCP snapshot servers");
  if (!Array.isArray(tools) || tools.length > 256)
    throw new TypeError("Invalid MCP snapshot tools");
  const normalizedServers = servers.map(normalizeServer);
  const serverIds = new Set(normalizedServers.map((server) => server.id));
  if (serverIds.size !== normalizedServers.length) throw new TypeError("Duplicate MCP snapshot server");
  const normalizedTools = tools.map((tool) => normalizeTool(tool, serverIds));
  const toolNames = new Set(normalizedTools.map((tool) => tool.name));
  if (toolNames.size !== normalizedTools.length) throw new TypeError("Duplicate MCP snapshot tool");
  normalizedServers.sort((a, b) => a.id.localeCompare(b.id));
  normalizedTools.sort((a, b) => a.name.localeCompare(b.name));
  const snapshot = {
    kind: "agent-kernel.mcp-capability-snapshot",
    version: 1,
    policyRef: policy,
    workspaceRef: workspace,
    revision,
    servers: normalizedServers,
    tools: normalizedTools,
    permissions: normalizePermissions(permissions),
  };
  const hash = createHash("sha256").update(canonicalJson(snapshot)).digest("hex");
  return freezeDeep({ ...snapshot, hash });
}

export function hashMcpCapabilitySnapshot(snapshot) {
  if (
    !snapshot ||
    snapshot.kind !== "agent-kernel.mcp-capability-snapshot" ||
    snapshot.version !== 1 ||
    typeof snapshot.hash !== "string" ||
    !/^[a-f0-9]{64}$/.test(snapshot.hash)
  )
    throw new TypeError("Invalid MCP capability snapshot");
  assertSnapshotKeys(snapshot);
  const { hash, ...withoutHash } = snapshot;
  const rebuilt = createMcpCapabilitySnapshot(withoutHash);
  if (hash !== rebuilt.hash) throw new Error("mcp_snapshot_hash_mismatch");
  return hash;
}

export function validateMcpCapabilitySnapshot(snapshot) {
  if (
    !snapshot ||
    typeof snapshot !== "object" ||
    Array.isArray(snapshot) ||
    snapshot.kind !== "agent-kernel.mcp-capability-snapshot" ||
    snapshot.version !== 1 ||
    typeof snapshot.hash !== "string" ||
    !/^[a-f0-9]{64}$/.test(snapshot.hash)
  )
    throw new TypeError("Invalid MCP capability snapshot");
  assertSnapshotKeys(snapshot);
  const { hash, ...body } = snapshot;
  const rebuilt = createMcpCapabilitySnapshot(body);
  if (rebuilt.hash !== hash) throw new Error("mcp_snapshot_hash_mismatch");
  return rebuilt;
}
