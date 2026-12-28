import { createHash } from "node:crypto";
import { runtimeEventTypes } from "./process-recorder.mjs";
import { validateSource } from "./event-scope.mjs";

import { drivers, transitions, earlyOutcomes } from "./protocol.generated.mjs";

const backends = new Set(drivers.map((d) => d.backend));
const strategies = new Set(["shared", "session", "ephemeral"]);
const resumes = new Set(["native", "replay", "none"]);
const features = new Set([
  "stream",
  "resume",
  "cancel",
  "approval",
  "mcp",
  "callback-tools",
  "skills",
  "steer",
]);
const driverFields = new Set([
  "backend",
  "version",
  "sessionStrategy",
  "resume",
  "capabilities",
]);

function text(value, name, max = 64) {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new TypeError(`Invalid driver ${name}`);
  return value;
}
function list(value, name) {
  if (!Array.isArray(value) || value.length > 32)
    throw new TypeError(`Invalid driver ${name}`);
  const result = value.map((item) => text(item, name));
  if (new Set(result).size !== result.length)
    throw new TypeError(`Duplicate driver ${name}`);
  return Object.freeze(result);
}
function driverSpec(input) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new TypeError("Invalid driver definition");
  for (const key of Object.keys(input))
    if (!driverFields.has(key)) throw new TypeError(`Unknown driver field ${key}`);
  const backend = text(input.backend, "backend");
  if (!backends.has(backend)) throw new TypeError("Unsupported driver backend");
  const version = input.version === undefined ? 1 : input.version;
  if (!Number.isSafeInteger(version) || version < 1)
    throw new TypeError("Invalid driver version");
  const sessionStrategy = text(input.sessionStrategy, "sessionStrategy");
  if (!strategies.has(sessionStrategy)) throw new TypeError("Unsupported session strategy");
  const resume = text(input.resume, "resume");
  if (!resumes.has(resume)) throw new TypeError("Unsupported driver resume mode");
  const capabilities = list(input.capabilities, "capabilities");
  if (!capabilities.every((feature) => features.has(feature)))
    throw new TypeError("Unsupported driver capability");
  return Object.freeze({ backend, version, sessionStrategy, resume, capabilities });
}

// This is an adapter inventory, not a claim that every deployment has every
// feature enabled. Policy and capability checks still gate each execution.
export const builtinDrivers = Object.freeze(
  drivers.map(({ backend, sessionStrategy, resume, native, adapters }) => {
    const capabilities = native.filter((feature) => features.has(feature));
    capabilities.push("cancel");
    if (resume === "native") capabilities.push("resume");
    if (adapters.includes("host-mcp")) capabilities.push("callback-tools");
    if (adapters.includes("instructions")) capabilities.push("skills");
    return driverSpec({ backend, sessionStrategy, resume, capabilities });
  }),
);

export function createDriverRegistry({ drivers = builtinDrivers } = {}) {
  if (!Array.isArray(drivers) || drivers.length > backends.size)
    throw new TypeError("Invalid driver registry");
  const entries = new Map();
  for (const raw of drivers) {
    const spec = driverSpec(raw);
    if (entries.has(spec.backend)) throw new TypeError("Duplicate driver backend");
    entries.set(spec.backend, spec);
  }
  function get(backend) {
    const name = text(backend, "backend");
    return entries.get(name) ?? null;
  }
  function supports(backend, capability) {
    const spec = get(backend);
    return !!spec && spec.capabilities.includes(text(capability, "capability"));
  }
  function listDrivers() {
    return Object.freeze(Array.from(entries.values()));
  }
  function snapshot() {
    return Object.freeze({
      kind: "agent-kernel.driver-registry",
      version: 1,
      drivers: listDrivers(),
    });
  }
  return Object.freeze({ get, supports, list: listDrivers, snapshot });
}

function stable(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
    .join(",")}}`;
}
function digest(event) {
  // Keep only a digest, never prompt, tool arguments, or model output.
  return createHash("sha256").update(stable(event)).digest("hex");
}
function boundedId(value, name) {
  return typeof value === "string" && value.trim() && value.length <= 512
    ? value
    : (() => {
        throw new TypeError(`Invalid ${name}`);
      })();
}
const stateEvents = new Set(transitions.map(([, event]) => event));
function nextPhase(state, event) {
  if (!stateEvents.has(event.type)) return state;
  if (
    state === "idle" &&
    event.type === "run.closed" &&
    !earlyOutcomes.includes(event.data?.outcome)
  )
    throw new Error("runtime_close_before_input");
  if (state === "idle" && event.type === "run.native_ended")
    throw new Error("runtime_native_end_before_input");
  const rule = transitions.find(([from, kind]) => state === from && event.type === kind);
  if (!rule) throw new Error("runtime_invalid_transition");
  return rule[2];
}
const allowedCancelScopes = new Set(["turn", "session"]);

/**
 * A small canonical ledger over already committed runtime events. It enforces
 * contiguous sequence numbers, idempotent replay, approval pairing and a
 * single terminal boundary. It deliberately stores metadata and digests only.
 */
export function createCanonicalEventLog(source, { driver } = {}) {
  const checkedDriver = driver === undefined ? undefined : driverSpec(driver);
  const binding = {
    sessionId: boundedId(source?.sessionId, "sessionId"),
    runId: boundedId(source?.runId, "runId"),
    executionId: boundedId(source?.executionId, "executionId"),
    epoch: boundedId(source?.epoch, "epoch"),
  };
  const seen = new Map();
  const approvals = new Set();
  let through = 0n;
  let state = "idle";
  let cancelRequested = null;
  let closed = false;
  let nativeOutcome;

  function record(event) {
    if (!event || !runtimeEventTypes.includes(event.type))
      throw new TypeError("Unknown runtime event");
    const seq = validateSource(event, binding);
    const key = String(seq);
    const fingerprint = digest({
      eventVersion: event.eventVersion,
      executionId: event.executionId,
      epoch: event.epoch,
      sessionId: event.sessionId,
      runId: event.runId,
      scope: event.scope,
      type: event.type,
      data: event.data,
    });
    const prior = seen.get(key);
    if (prior !== undefined) {
      if (prior !== fingerprint) throw new Error("runtime_event_conflict");
      return Object.freeze({ accepted: false, duplicate: true, through: String(through) });
    }
    if (closed) throw new Error("runtime_event_after_close");
    if (seq !== through + 1n) throw new Error("runtime_event_gap");
    if (event.type === "approval.requested") {
      const requestId = boundedId(event.data?.requestId, "approval requestId");
      if (approvals.has(requestId)) throw new Error("approval_request_duplicate");
      approvals.add(requestId);
    } else if (event.type === "approval.resolved" || event.type === "approval.expired") {
      const requestId = boundedId(event.data?.requestId, "approval requestId");
      if (!approvals.has(requestId)) throw new Error("approval_request_missing");
      approvals.delete(requestId);
    }
    const next = nextPhase(state, event);
    if (
      next === "closed" &&
      nativeOutcome &&
      event.data?.outcome !== nativeOutcome &&
      event.data?.outcome !== "interrupted"
    )
      throw new Error("runtime_outcome_conflict");
    if (event.type === "run.native_ended") nativeOutcome = event.data?.outcome;
    state = next;
    closed = state === "closed";
    if (closed) approvals.clear();
    seen.set(key, fingerprint);
    through = seq;
    return Object.freeze({ accepted: true, duplicate: false, through: String(through) });
  }
  function requestCancel(scope = "turn") {
    if (!allowedCancelScopes.has(scope)) throw new TypeError("Invalid cancellation scope");
    if (closed) throw new Error("runtime_event_after_close");
    cancelRequested = scope;
    return Object.freeze({ scope, through: String(through) });
  }
  function snapshot() {
    return Object.freeze({
      kind: "agent-kernel.canonical-event-log",
      version: 1,
      ...(checkedDriver === undefined
        ? {}
        : { backend: checkedDriver.backend, driverVersion: checkedDriver.version }),
      sessionId: binding.sessionId,
      runId: binding.runId,
      executionId: binding.executionId,
      epoch: binding.epoch,
      through: String(through),
      state,
      closed,
      cancelRequested,
      pendingApprovals: Object.freeze(Array.from(approvals).sort()),
      eventCount: seen.size,
    });
  }
  return Object.freeze({ record, requestCancel, snapshot });
}

export { driverSpec };
