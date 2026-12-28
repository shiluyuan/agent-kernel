import { policy } from "./rust-policy.mjs";
import { evidence } from "./protocol.generated.mjs";

const { schemaVersion, kinds, codes, bucketNames } = evidence;

function record(value, name) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value)))
    throw new TypeError(`Invalid ${name}`);
  return value;
}

function fields(value, allowed, name) {
  for (const key of Reflect.ownKeys(value)) {
    if (!allowed.has(key)) throw new TypeError(`Unknown ${name}.${String(key)}`);
    if (!Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), "value"))
      throw new TypeError(`Invalid ${name}.${String(key)}`);
  }
}

function text(value, name, summary = false) {
  if (typeof value !== "string" || !value.isWellFormed() ||
      !policy().evidence_text(Buffer.byteLength(value), summary,
        !/\P{White_Space}/u.test(value), /\p{Cc}/u.test(value)))
    throw new TypeError(`Invalid ${name}`);
  return value;
}

function detailsBytes(value) {
  let json;
  try { json = JSON.stringify(value); } catch { throw new TypeError("Invalid evidence.details"); }
  if (json === undefined) throw new TypeError("Invalid evidence.details");
  return Buffer.byteLength(json);
}

export function normalizeEvidence(input) {
  const value = record(input, "evidence");
  fields(value, new Set(["schemaVersion", "id", "kind", "status", "summary", "source",
    "digest", "details", "recordedAtMs"]), "evidence");
  if (value.schemaVersion !== schemaVersion || !kinds.includes(value.kind) ||
      typeof value.status !== "string" || !Object.hasOwn(codes, value.status))
    throw new TypeError("Invalid evidence schema, kind or status");
  if (!Number.isSafeInteger(value.recordedAtMs) || value.recordedAtMs < 0)
    throw new TypeError("Invalid evidence.recordedAtMs");
  const normalized = {
    schemaVersion,
    id: text(value.id, "evidence.id"),
    kind: value.kind,
    status: value.status,
    summary: text(value.summary, "evidence.summary", true),
    source: text(value.source, "evidence.source"),
    recordedAtMs: value.recordedAtMs,
    ...(value.digest === undefined ? {} : { digest: text(value.digest, "evidence.digest") }),
    ...(value.details === undefined ? {} : { details: value.details }),
  };
  const bytes = value.details === undefined ? 0 : detailsBytes(value.details);
  if (!policy().evidence_record(BigInt(value.recordedAtMs), bytes))
    throw new TypeError("evidence.details exceeds 64 KiB");
  return Object.freeze(normalized);
}

export function normalizeEvidenceGate(input) {
  const value = record(input, "evidence gate");
  fields(value, new Set(["schemaVersion", "id", "requiredEvidence"]), "evidenceGate");
  if (value.schemaVersion !== schemaVersion || !Array.isArray(value.requiredEvidence) ||
      !policy().evidence_requirements(value.requiredEvidence.length, value.requiredEvidence.length))
    throw new TypeError("Invalid evidence gate schema or requirements");
  const requiredEvidence = Array.from(value.requiredEvidence, id => text(id, "gate evidence id"));
  if (!policy().evidence_requirements(requiredEvidence.length, new Set(requiredEvidence).size))
    throw new TypeError("Duplicate evidence in gate");
  return Object.freeze({
    schemaVersion,
    id: text(value.id, "gate.id"),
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
  // Only enum codes cross the Wasm boundary. No callback runs while the
  // scratch buffer is live, and every used byte is overwritten before reading.
  const engine = policy();
  const ids = gate.requiredEvidence;
  const rows = new Uint8Array(engine.memory.buffer, engine.evidence_rows(), ids.length);
  for (const [i, id] of ids.entries()) {
    const entry = records.get(id);
    rows[i] = entry ? codes[entry.status] : 0;
  }
  const passed = Boolean(engine.evidence_evaluate(rows.length));
  const missing = [], pending = [], failed = [];
  const lists = { missing, pending, failed };
  for (const [i, bucket] of rows.entries()) {
    const name = bucketNames[bucket];
    if (name !== "passed") lists[name].push(ids[i]);
  }
  return Object.freeze({
    gateId: gate.id,
    passed,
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
