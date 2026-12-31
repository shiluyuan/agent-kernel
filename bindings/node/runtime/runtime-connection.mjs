import { spawn } from "node:child_process";
import { decide, createDecider } from "../rust-policy.mjs";
export const preflight = Symbol("kernel pool preview");
export const connect = Symbol("kernel pool admission");
export function openRuntime(pool, request) {
    if (!pool?.[connect])
        throw TypeError("Expected a Kernel runtime pool");
    return pool[connect](request);
}
export function spawnWorker(binary, config, env, argv = ["serve", "--stdio", "--config", config]) {
    return spawn(binary, argv, { env, stdio: ["pipe", "pipe", "ignore"] });
}
export function freezeDeep(value) {
    if (!value || typeof value !== "object" || Object.isFrozen(value))
        return value;
    for (const nested of Object.values(value))
        freezeDeep(nested);
    return Object.freeze(value);
}
// Only projected facts may cross this boundary. The Rust result preserves
// the public error class and any machine-readable runtime code.
export function checked(op, facts, ErrorType = TypeError) {
    const result = decide("node", op, facts);
    if (result?.range)
        throw RangeError(result.range);
    if (result?.code)
        throw Object.assign(Error(result.error), { code: result.code });
    if (result?.error)
        throw new ErrorType(result.error);
    return result;
}
let contract;
export function wire() {
    return contract ??= freezeDeep(decide("node", "wire", null));
}
export function identifier(value, message, max = 512) {
    if (typeof value !== "string" || !value.trim() || value.length > max)
        throw TypeError(message);
    return value;
}
export const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export const plainRecord = (v) => isRecord(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
// A private policy instance owns all mutable decisions for this object.
// Process handles, callbacks and raw routes stay on the adapter side.
export function controller(domain, prefix = "", failure = (code, message = code) => Object.assign(Error(message), { code })) {
    const decide = createDecider(domain);
    return (op, input) => {
        const result = decide(prefix + op, input);
        if (result?.range)
            throw RangeError(result.range);
        if (result?.type)
            throw TypeError(result.type);
        if (result?.error) {
            const { error, message, ...details } = result;
            throw Object.assign(failure(error, message), details);
        }
        return result;
    };
}
//# sourceMappingURL=runtime-connection.mjs.map