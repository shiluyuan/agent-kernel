const schemaVersion = 1;
const kinds = new Set(["test", "lint", "review", "security", "diff", "model", "custom"]);
const statuses = new Set(["pending", "passed", "failed", "unknown"]);
const maxId = 256;
const maxSummary = 4096;
const maxDetailsBytes = 64 * 1024;
const maxRequirements = 64;

function record(value, name) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value)))
    throw new TypeError(`Invalid ${name}`);
  return value;
}

function fields(value, allowed, name) {
  for (const key of Reflect.ownKeys(value)) {
    if (!allowed.has(key)) throw new TypeError(`Unknown ${name}.${String(key)}`);
  }
}

function text(value, name, max) {
  if (typeof value !== "string" || !value.trim() || value.length > max ||
      [...value].some(char => char.charCodeAt(0) < 0x20))
    throw new TypeError(`Invalid ${name}`);
  return value;
}

function detailsBytes(value) {
  let json;
  try { json = JSON.stringify(value); } catch { throw new TypeError("Invalid evidence.details"); }
  if (json === undefined || Buffer.byteLength(json) > maxDetailsBytes)
    throw new TypeError("evidence.details exceeds 64 KiB");
}

export function normalizeEvidence(input) {
  const value = record(input, "evidence");
  fields(value, new Set(["schemaVersion", "id", "kind", "status", "summary", "source",
    "digest", "details", "recordedAtMs"]), "evidence");
  if (value.schemaVersion !== schemaVersion || !kinds.has(value.kind) || !statuses.has(value.status))
    throw new TypeError("Invalid evidence schema, kind or status");
  if (!Number.isSafeInteger(value.recordedAtMs) || value.recordedAtMs < 0)
    throw new TypeError("Invalid evidence.recordedAtMs");
  const normalized = {
    schemaVersion,
    id: text(value.id, "evidence.id", maxId),
    kind: value.kind,
    status: value.status,
    summary: text(value.summary, "evidence.summary", maxSummary),
    source: text(value.source, "evidence.source", maxId),
    recordedAtMs: value.recordedAtMs,
    ...(value.digest === undefined ? {} : { digest: text(value.digest, "evidence.digest", maxId) }),
    ...(value.details === undefined ? {} : { details: value.details }),
  };
  if (value.details !== undefined) detailsBytes(value.details);
  return Object.freeze(normalized);
}

export function normalizeEvidenceGate(input) {
  const value = record(input, "evidence gate");
  fields(value, new Set(["schemaVersion", "id", "requiredEvidence"]), "evidenceGate");
  if (value.schemaVersion !== schemaVersion || !Array.isArray(value.requiredEvidence) ||
      value.requiredEvidence.length < 1 || value.requiredEvidence.length > maxRequirements ||
      value.requiredEvidence.some(id => typeof id !== "string"))
    throw new TypeError("Invalid evidence gate schema or requirements");
  const requiredEvidence = value.requiredEvidence.map(id => text(id, "gate evidence id", maxId));
  if (new Set(requiredEvidence).size !== requiredEvidence.length)
    throw new TypeError("Duplicate evidence in gate");
  return Object.freeze({
    schemaVersion,
    id: text(value.id, "gate.id", maxId),
    requiredEvidence: Object.freeze(requiredEvidence),
  });
}

function entries(records) {
  if (records instanceof Map) return [...records.entries()];
  const value = record(records, "evidence records");
  return Object.entries(value);
}

export function evaluateEvidenceGate(gateInput, recordsInput) {
  const gate = normalizeEvidenceGate(gateInput);
  const records = new Map();
  for (const [key, value] of entries(recordsInput)) {
    const evidence = normalizeEvidence(value);
    if (key !== evidence.id) throw new TypeError("Evidence map key does not match evidence.id");
    if (records.has(key)) throw new TypeError("Duplicate evidence id");
    records.set(key, evidence);
  }
  const missing = [], pending = [], failed = [];
  for (const id of gate.requiredEvidence) {
    const evidence = records.get(id);
    if (!evidence) missing.push(id);
    else if (evidence.status === "pending" || evidence.status === "unknown") pending.push(id);
    else if (evidence.status === "failed") failed.push(id);
  }
  return Object.freeze({
    gateId: gate.id,
    passed: missing.length === 0 && pending.length === 0 && failed.length === 0,
    missing: Object.freeze(missing),
    pending: Object.freeze(pending),
    failed: Object.freeze(failed),
  });
}

export function assertEvidenceGate(gate, records) {
  const result = evaluateEvidenceGate(gate, records);
  if (!result.passed) {
    const error = new Error("Evidence gate is not satisfied");
    error.name = "EvidenceGateError";
    error.result = result;
    throw error;
  }
  return result;
}

export const evidenceSchemaVersion = schemaVersion;
