import { controller, identifier } from "./runtime-connection.mjs";
import { hash } from "node:crypto";
import { runtimeEventTypes } from "./process-recorder.mjs";
import { validateSource } from "./event-scope.mjs";
import { drivers as builtinDrivers, harnesses as builtinHarnesses, closeOutcomes, cleanups, } from "./protocol.generated.mjs";
import { assemble } from "./runtime-profile.mjs";
export const driverSpec = input => assemble("driver", input);
// The static adapter inventory is an upper bound. Rust authorizes each run.
export { builtinDrivers, builtinHarnesses };
function normalizeHarness(value) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        throw new TypeError("Invalid Harness descriptor");
    const allowed = new Set([
        "harnessId", "transport", "version", "sessionStrategy", "resumeMode",
        "capabilities", "modelProtocols", "healthProbe", "testedVersions",
        "sandboxRequirements", "backend", "resume",
    ]);
    for (const key of Object.keys(value)) {
        const property = Object.getOwnPropertyDescriptor(value, key);
        if (!property || !Object.hasOwn(property, "value"))
            throw new TypeError("Harness descriptor fields must be data properties");
    }
    if (Object.keys(value).some(key => !allowed.has(key)))
        throw new TypeError("Unknown Harness descriptor field");
    const required = [
        "harnessId", "transport", "version", "sessionStrategy", "resumeMode",
        "capabilities", "modelProtocols", "healthProbe", "testedVersions",
        "sandboxRequirements",
    ];
    if (!required.every(key => Object.hasOwn(value, key)))
        throw new TypeError("Incomplete Harness descriptor");
    if (typeof value.harnessId !== "string" || !value.harnessId.trim() || value.harnessId.length > 256)
        throw new TypeError("Invalid Harness harnessId");
    if (typeof value.transport !== "string" || !value.transport.trim() || value.transport.length > 64)
        throw new TypeError("Invalid Harness transport");
    if (!Number.isSafeInteger(value.version) || value.version < 1)
        throw new TypeError("Invalid Harness version");
    for (const key of ["sessionStrategy", "resumeMode", "healthProbe"])
        if (typeof value[key] !== "string" || !value[key].trim() || value[key].length > 64)
            throw new TypeError("Invalid Harness " + key);
    for (const key of ["capabilities", "modelProtocols", "testedVersions", "sandboxRequirements"]) {
        if (!Array.isArray(value[key]) || value[key].length > 64 ||
            !value[key].every(item => typeof item === "string" && item.trim() && item.length <= 128))
            throw new TypeError("Invalid Harness " + key);
        if (new Set(value[key]).size !== value[key].length)
            throw new TypeError("Duplicate Harness " + key);
    }
    for (const key of ["backend", "resume"])
        if (value[key] !== undefined && (typeof value[key] !== "string" || !value[key].trim() || value[key].length > 64))
            throw new TypeError("Invalid Harness " + key);
    return Object.freeze({
        ...value,
        capabilities: Object.freeze([...value.capabilities]),
        modelProtocols: Object.freeze([...(value.modelProtocols ?? [])]),
        testedVersions: Object.freeze([...(value.testedVersions ?? [])]),
        sandboxRequirements: Object.freeze([...(value.sandboxRequirements ?? [])]),
    });
}
/** Build a dynamic Harness registry from Rust catalog output. */
export function createHarnessRegistry({ harnesses, catalog } = {}) {
    if (harnesses === undefined) {
        if (catalog === undefined)
            harnesses = builtinHarnesses;
        else
            harnesses = catalog.harnesses ?? [...new Map((catalog.backends ?? [])
                    .filter(entry => entry?.harness?.harnessId)
                    .map(entry => [entry.harness.harnessId, entry.harness])).values()];
    }
    if (!Array.isArray(harnesses))
        throw new TypeError("harnesses must be an array");
    const specs = Object.freeze(harnesses.map(normalizeHarness));
    const byId = new Map(specs.map(spec => [spec.harnessId, spec]));
    if (byId.size !== specs.length)
        throw new TypeError("Duplicate Harness harnessId");
    const get = harnessId => byId.get(identifier(harnessId, "Invalid Harness harnessId", 256)) ?? null;
    const supports = (harnessId, capability) => {
        const spec = get(harnessId);
        return !!spec && spec.capabilities.includes(identifier(capability, "Invalid Harness capability", 64));
    };
    return Object.freeze({ get, supports, list: () => specs, snapshot: () => Object.freeze({
            kind: "agent-kernel.harness-registry", version: 1, harnesses: specs,
        }) });
}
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
    if (value === null || typeof value !== "object")
        return JSON.stringify(value);
    if (Array.isArray(value))
        return `[${value.map(stable).join(",")}]`;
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
    const decide = controller("ledger", "", error => error.startsWith("Invalid ") ? TypeError(error) : Error(error));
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
            if (cleanup !== undefined)
                facts.cleanup = cleanups.includes(cleanup) ? cleanup : null;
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
    const requestCancel = (scope = "turn") => apply("cancel", typeof scope === "string" && scope.length <= 7 && scope.isWellFormed() ? scope : null);
    return Object.freeze({ record, requestCancel, snapshot });
}
//# sourceMappingURL=driver-spi.mjs.map