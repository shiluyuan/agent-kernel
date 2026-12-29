import { controller, identifier } from "./runtime-connection.mjs";
import { hash } from "node:crypto";
import { runtimeEventTypes } from "./process-recorder.mjs";
import { validateSource } from "./event-scope.mjs";
import { drivers as builtinDrivers, closeOutcomes, cleanups } from "./protocol.generated.mjs";
import { assemble } from "./runtime-profile.mjs";

export const driverSpec = input => assemble("driver", input);

// The static adapter inventory is an upper bound. Rust authorizes each run.
export { builtinDrivers };

export function createDriverRegistry({ drivers = builtinDrivers } = {}) {
  const specs = assemble("registry", drivers);
  function get(backend) {
    const name = identifier(backend, "Invalid driver backend", 64);
    return specs.find(spec => spec.backend === name) ?? null;
  }
  function supports(backend, capability) {
    const spec = get(backend);
    return !!spec && spec.capabilities.includes(identifier(capability, "Invalid driver capability", 64));
  }
  const snapshot = () => Object.freeze({ kind: "agent-kernel.driver-registry", version: 1, drivers: specs });
  return Object.freeze({ get, supports, list: () => specs, snapshot });
}

function stable(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
    .join(",")}}`;
}

// The adapter retains private event bodies. Only a digest, public request
// handle and recognized protocol values enter the Rust replay state.
export function createCanonicalEventLog(source, { driver } = {}) {
  const spec = driver === undefined ? undefined : driverSpec(driver);
  const binding = Object.fromEntries(["sessionId", "runId", "executionId", "epoch"]
    .map(key => [key, identifier(source?.[key], "Invalid " + key)]));
  const decide = controller("ledger", "", error =>
    error.startsWith("Invalid ") ? TypeError(error) : Error(error));
  const apply = (op, arg) => Object.freeze(decide(op, arg));

  function record(event) {
    if (!event || !runtimeEventTypes.includes(event.type))
      throw new TypeError("Unknown runtime event");
    const sequence = String(validateSource(event, binding));
    const { type, scope, data, eventVersion, runId } = event;
    const facts = {
      sequence, type,
      digest: hash("sha256", stable({ ...binding, runId, eventVersion, scope, type, data })),
    };
    if (type.startsWith("approval.")) {
      const id = data?.requestId;
      if (typeof id === "string" && id.trim() && id.length <= 512)
        facts.requestId = JSON.stringify(id);
    }
    if (type === "run.closed" || type === "run.native_ended") {
      const { outcome, cleanup } = data ?? {};
      if (outcome !== undefined)
        facts.outcome = typeof outcome === "string" && Object.hasOwn(closeOutcomes, outcome) ? outcome : null;
      if (cleanup !== undefined) facts.cleanup = cleanups.includes(cleanup) ? cleanup : null;
    }
    return apply("record", facts);
  }
  function snapshot() {
    const state = apply("snapshot", null);
    return Object.freeze({
      kind: "agent-kernel.canonical-event-log",
      version: 1,
      ...(spec && { backend: spec.backend, driverVersion: spec.version }),
      ...binding,
      ...state,
      pendingApprovals: Object.freeze(state.pendingApprovals.map(id => JSON.parse(id)).sort()),
    });
  }
  const requestCancel = (scope = "turn") =>
    apply("cancel", typeof scope === "string" && scope.length <= 7 && scope.isWellFormed() ? scope : null);
  return Object.freeze({ record, requestCancel, snapshot });
}
