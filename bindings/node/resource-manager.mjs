import { hashCanonical } from "./canonical-json.mjs";
import { policy } from "./rust-policy.mjs";

const kinds = new Set(["workspace", "repository", "file", "dataset", "sandbox"]);
const accesses = new Set(["read_only", "read_write"]);
const secretPattern = /(?:api[_-]?key|authorization|credential|password|secret|token|sk-[a-z0-9])/i;

function text(value, name, max = 256) {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new TypeError(`Invalid session resource ${name}`);
  return value;
}

// Snapshot refs are logical IDs even when the SDK runs on another OS.
export function logicalRef(ref, label, restricted = secretPattern) {
  if (ref !== ref.trim() || !ref.isWellFormed() ||
      /^[\\/~]|^[a-z]:[\\/]|^(?:file|https?):\/\//i.test(ref) ||
      ref.split(/[\\/]/).some(part => part === ".." || part === ".") ||
      /[\u0000-\u001f]/.test(ref) || restricted.test(ref))
    throw new TypeError(label + " must be a non-secret logical identifier");
  return ref;
}

function normalizeResource(resource, { bundle = false } = {}) {
  if (!resource || typeof resource !== "object" || Array.isArray(resource))
    throw new TypeError("Invalid session resource");
  const allowed = new Set(["kind", "ref", "access", "revision"]);
  for (const key of Object.keys(resource)) {
    if (!allowed.has(key)) throw new TypeError(`Unknown session resource field ${key}`);
  }
  const kind = text(resource.kind, "kind");
  if (!bundle && !kinds.has(kind)) throw new TypeError("Unsupported session resource kind");
  // Bundle v1 allows product-defined kinds and bounds references at 256.
  // Session snapshots are restricted to the built-in kinds and allow 512.
  const ref = text(resource.ref, "ref", bundle ? 256 : 512);
  const access = resource.access ?? "read_only";
  if (!accesses.has(access)) throw new TypeError("Unsupported session resource access");
  return Object.freeze({
    kind,
    ref: logicalRef(ref, "Session resource ref"),
    access,
    ...(resource.revision === undefined
      ? {}
      : { revision: text(resource.revision, "revision", 256) }),
  });
}

function normalizeResources(resources, options) {
  if (!Array.isArray(resources) || resources.length > 64)
    throw new TypeError("Invalid session resources");
  const normalized = [];
  for (let i = 0, n = resources.length; i < n; i++)
    normalized.push(normalizeResource(resources[i], options));
  const ids = normalized.map(({ kind, ref }) => JSON.stringify([kind, ref]));
  if (new Set(ids).size !== ids.length)
    throw new TypeError("Duplicate session resource");
  return Object.freeze(normalized);
}

// The preview is informational. The authenticated host authorizes each open.
export function resourceIssues(requested, available) {
  if (available === undefined) return [];
  const grants = normalizeResources(available, { bundle: true });
  const reasons = [null, "unavailable", "revision_mismatch", "read_only"];
  return requested.flatMap(({ kind, ref, access, revision }) => {
    const grant = grants.find(r => r.kind === kind && r.ref === ref);
    const result = policy().resource_access(!!grant, access === "read_write",
      grant?.access === "read_write", revision === undefined || grant?.revision === revision);
    return result ? [`resource_${reasons[result]}:${kind}:${ref}`] : [];
  });
}

function snapshot(revision, resources) {
  const hash = hashCanonical({ revision, resources });
  return Object.freeze({
    kind: "agent-kernel.session-resource-snapshot",
    version: 1,
    revision,
    hash,
    resources,
  });
}

/**
 * Owns immutable resource snapshots for sessions. Updating defaults never
 * mutates an already opened session. Resource refs remain logical IDs and are
 * resolved to host paths by the trusted product adapter.
 */
export function createSessionResourceManager({ resources = [] } = {}) {
  let revision = 0;
  let defaults = normalizeResources(resources);
  let closed = false;
  const sessions = new Map();

  function ensureOpen() {
    if (closed) throw Error("Session resource manager is closed");
  }

  function openSession(sessionId, selected) {
    ensureOpen();
    const id = text(sessionId, "sessionId", 512);
    if (sessions.has(id)) throw Error("session_resource_already_open");
    const resourcesForSession = selected === undefined ? defaults : normalizeResources(selected);
    const value = snapshot(revision, resourcesForSession);
    sessions.set(id, value);
    return value;
  }

  function closeSession(sessionId) {
    ensureOpen();
    const id = text(sessionId, "sessionId", 512);
    return sessions.delete(id);
  }

  function getSession(sessionId) {
    ensureOpen();
    const id = text(sessionId, "sessionId", 512);
    return sessions.get(id) ?? null;
  }

  function update(nextResources, { expectedRevision = revision, applyOnNextSession = true } = {}) {
    ensureOpen();
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
      throw new TypeError("Invalid session resource revision");
    if (expectedRevision !== revision) throw Error("resource_revision_conflict");
    if (typeof applyOnNextSession !== "boolean")
      throw new TypeError("applyOnNextSession must be boolean");
    const next = normalizeResources(nextResources);
    revision += 1;
    if (applyOnNextSession) defaults = next;
    return Object.freeze({
      revision,
      applyOnNextSession,
      snapshot: snapshot(revision, next),
    });
  }

  function stats() {
    return Object.freeze({ revision, sessions: sessions.size, resources: defaults.length, closed });
  }

  return Object.freeze({
    openSession,
    closeSession,
    getSession,
    update,
    stats,
    close() {
      if (closed) return;
      closed = true;
      sessions.clear();
    },
  });
}

export { normalizeResource, normalizeResources };
