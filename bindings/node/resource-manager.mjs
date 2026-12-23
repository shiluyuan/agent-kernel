import { createHash } from "node:crypto";
import { isAbsolute, win32 } from "node:path";

const kinds = new Set(["workspace", "repository", "file", "dataset", "sandbox"]);
const accesses = new Set(["read_only", "read_write"]);
const secretPattern = /(?:api[_-]?key|authorization|credential|password|secret|token|sk-[a-z0-9])/i;

function text(value, name, max = 256) {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new TypeError(`Invalid session resource ${name}`);
  return value;
}

function resourceRef(value) {
  const ref = text(value, "ref", 512);
  if (
    isAbsolute(ref) ||
    win32.isAbsolute(ref) ||
    ref.startsWith("/") ||
    ref.startsWith("\\") ||
    ref.startsWith("~") ||
    /^file:\/\//i.test(ref) ||
    /^https?:\/\//i.test(ref) ||
    ref.split(/[\\/]/).some((part) => part === ".." || part === ".") ||
    /[\u0000-\u001f]/.test(ref) ||
    secretPattern.test(ref)
  )
    throw new TypeError("Session resource ref must be a non-secret logical identifier");
  return ref;
}

function normalizeResource(resource) {
  if (!resource || typeof resource !== "object" || Array.isArray(resource))
    throw new TypeError("Invalid session resource");
  const allowed = new Set(["kind", "ref", "access", "revision"]);
  for (const key of Object.keys(resource)) {
    if (!allowed.has(key)) throw new TypeError(`Unknown session resource field ${key}`);
  }
  const kind = text(resource.kind, "kind");
  if (!kinds.has(kind)) throw new TypeError("Unsupported session resource kind");
  const access = resource.access ?? "read_only";
  if (!accesses.has(access)) throw new TypeError("Unsupported session resource access");
  return Object.freeze({
    kind,
    ref: resourceRef(resource.ref),
    access,
    ...(resource.revision === undefined
      ? {}
      : { revision: text(resource.revision, "revision", 256) }),
  });
}

function normalizeResources(resources) {
  if (!Array.isArray(resources) || resources.length > 64)
    throw new TypeError("Invalid session resources");
  const normalized = resources.map(normalizeResource);
  const ids = normalized.map((resource) => `${resource.kind}:${resource.ref}`);
  if (new Set(ids).size !== ids.length)
    throw new TypeError("Duplicate session resource");
  return Object.freeze(normalized);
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

function snapshot(revision, resources) {
  const hash = createHash("sha256")
    .update(canonicalJson({ revision, resources }))
    .digest("hex");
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
