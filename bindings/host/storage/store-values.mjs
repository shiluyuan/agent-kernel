import { createHash } from "node:crypto";
export function fail(code = "INVALID_INPUT") {
    throw Object.assign(Error("Host store: " + code), { code });
}
// Distinct keys must not collapse when converted to UTF-8 by the driver.
export function validId(value, protocol = false) {
    return typeof value === "string" && value.length <= 1024 && !!value.trim() &&
        value.isWellFormed() && !value.includes("\0") &&
        (protocol ? Array.from(value).length : Buffer.byteLength(value)) <= 512;
}
export function id(value, protocol = false) {
    if (!validId(value, protocol))
        fail();
    return value;
}
export function actor({ ownerId, actorId }) {
    if (!actorId)
        fail();
    return [id(ownerId), id(actorId)];
}
export function scope({ ownerId, sessionId }) {
    return [id(ownerId), id(sessionId)];
}
export function identity({ ownerId, sessionId, runId, executionId, epoch }) {
    return {
        ownerId: id(ownerId),
        sessionId: id(sessionId),
        runId: id(runId, true),
        executionId: id(executionId, true),
        epoch: id(epoch),
    };
}
export function json(value) {
    return JSON.stringify(value, (_key, item) => {
        const type = typeof item;
        if (type === "undefined" || type === "function" || type === "symbol")
            fail();
        if (type === "number" && !Number.isFinite(item))
            fail();
        if (item && type === "object" && !Array.isArray(item)) {
            const object = item;
            return Object.fromEntries(Object.keys(object).sort().map(key => [key, object[key]]));
        }
        return item;
    });
}
export function digest(value) {
    return createHash("sha256").update(json(value)).digest("hex");
}
// Exclude runId: a lease identity cannot be reused by another run.
export function key(lease) {
    return digest([...scope(lease), id(lease.executionId, true), id(lease.epoch)]);
}
export function number(value) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
        fail();
    return value;
}
export function envelope(sessionId, runId, sequence, { type, data, createdAt }) {
    return { version: 1, id: sessionId + "." + sequence, sessionId, sequence, runId, createdAt, type, data };
}
export function textSize(value) {
    if (value === "")
        return 0;
    return typeof value === "string" && value.trim().length > 0 && value.isWellFormed() && !value.includes("\0")
        ? value.length : null;
}
//# sourceMappingURL=store-values.mjs.map