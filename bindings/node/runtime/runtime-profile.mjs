import { isRecord, plainRecord, identifier } from "./runtime-connection.mjs";
import { decide } from "../rust-policy.mjs";
let shapes;
function shape(name) {
    shapes ??= decide("assembly", "shapes", null);
    return (shapes ?? {})[name];
}
const runtimeFields = () => Object.keys(shape("runtime").fields);
function unknown(name, key) {
    if (name.startsWith("MCP "))
        throw new TypeError("Unknown " + name + " field " + key);
    if (name === "driver")
        throw new TypeError("Unknown driver field " + key);
    if (name === "tool")
        throw new TypeError("Unknown agent bundle capabilities.tools field");
    if (name === "resource")
        throw new TypeError("Unknown session resource field " + key);
    throw new TypeError("Unknown agent bundle " + (name === "trigger" ? "triggers" : name) + "." + key);
}
function ownData(input, key) {
    const entry = Object.getOwnPropertyDescriptor(input, key);
    if (entry && !Object.hasOwn(entry, "value"))
        throw new TypeError("Expected a data property");
    return entry?.value;
}
// Serialize facts only. Do not stringify an input object or allow a caller to
// supply slot records. Slots expire at return and never contain raw identifiers.
export function assemble(name, value, custom = false, local) {
    const ids = new Map(), strings = [];
    function project(input, spec) {
        if (input == null)
            return input;
        if (spec?.local) {
            if (!local)
                throw new TypeError("Missing local projection");
            input = local(input, spec.local, spec.max, spec.reference);
        }
        if (Array.isArray(spec)) {
            if (!Array.isArray(input) || input.length > spec[0])
                return false;
            return Array.from({ length: input.length }, (_, i) => project(ownData(input, i), spec[1]));
        }
        if (spec?.fields) {
            if (!(name === "runtime" ? isRecord(input) : plainRecord(input)))
                return false;
            if (name !== "runtime") {
                for (const key of Object.keys(input))
                    if (!Object.hasOwn(spec.fields, key))
                        unknown(spec.name, key);
            }
            const result = Object.create(null);
            for (const [key, child] of Object.entries(spec.fields)) {
                const item = ownData(input, key);
                if (item !== undefined)
                    result[key] = project(item, child);
            }
            return result;
        }
        if (typeof input === "boolean" || Number.isSafeInteger(input))
            return input;
        if (typeof input !== "string")
            return { invalid: true };
        if (spec?.choices?.includes(input))
            return input;
        if (!ids.has(input))
            ids.set(input, strings.push(input) - 1);
        return { slot: ids.get(input), units: input.trim() ? input.length : 0 };
    }
    function restore(item) {
        if (!item || typeof item !== "object")
            return item;
        if (Object.hasOwn(item, "slot"))
            return strings[item.slot];
        for (const key of Object.keys(item))
            item[key] = restore(item[key]);
        return Object.freeze(item);
    }
    const input = project(value, shape(name));
    const result = decide("assembly", name, { input, custom });
    if (result.error)
        throw new TypeError(result.error);
    return restore(result.value);
}
const profiles = new WeakMap();
export function continuationSpec(start, route, history) {
    const spec = { ...start, history };
    for (const key of runtimeFields())
        delete spec[key];
    // Harness metadata selects the adapter but is not part of the Worker v1
    // execution envelope. Keep it in the immutable profile and route resolver,
    // while forwarding only fields understood by `run.start`.
    const execution = { ...route };
    for (const key of ["transport", "harnessRef", "sessionStrategy", "resumeMode"])
        delete execution[key];
    return { ...spec, ...execution };
}
export function createRuntimeProfile(input = {}) {
    const identity = { ownerId: "" };
    for (const key of ["ownerId", "actorId", "revision"]) {
        const value = input[key];
        if (key === "ownerId" || value !== undefined)
            identity[key] = identifier(value, "Invalid runtime profile " + key);
    }
    const runtimeSpec = assemble("runtime", input);
    const profile = Object.freeze({
        kind: "agent-kernel.runtime-profile", version: 1, ...identity, runtimeSpec,
        forSession: (sessionId) => createRuntimeProfile({ ...identity, ...runtimeSpec, sessionId }),
    });
    profiles.set(profile, Object.freeze(identity));
    return profile;
}
// Treat a profile from another package like untrusted input. Every consumer
// gets the same immutable, revalidated snapshot, including its forSession.
export function profileInfo(profile) {
    const candidate = profile && typeof profile === "object" ? profile : undefined;
    if (!candidate || !profiles.has(candidate)) {
        const raw = (candidate ?? {});
        const { kind, version, ownerId, actorId, revision, runtimeSpec } = raw;
        const allowed = runtimeFields();
        if (kind !== "agent-kernel.runtime-profile" || version !== 1 || !runtimeSpec ||
            Object.keys(runtimeSpec).some(key => !allowed.includes(key)))
            throw new TypeError("Invalid runtime profile");
        profile = createRuntimeProfile({ ...runtimeSpec, ownerId: ownerId,
            actorId: actorId, revision: revision });
    }
    const typed = profile;
    const identity = profiles.get(typed);
    if (!identity)
        throw new TypeError("Invalid runtime profile");
    return { profile: typed, identity, sessionId: typed.runtimeSpec.sessionId };
}
export function runtimeProfileOptions(profile) {
    const { ownerId, actorId, revision, runtimeSpec } = profileInfo(profile).profile;
    const options = { runtimeOwnerId: ownerId, runtimeSpec };
    if (actorId !== undefined)
        options.runtimeActorId = actorId;
    if (revision !== undefined)
        options.runtimeRevision = revision;
    return options;
}
//# sourceMappingURL=runtime-profile.mjs.map