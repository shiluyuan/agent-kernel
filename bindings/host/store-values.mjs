import { createHash } from "node:crypto";

export function fail(code = "INVALID_INPUT") {
  throw Object.assign(Error("Host store: " + code), { code });
}

// Distinct keys must not collapse when converted to UTF-8 by the driver.
export function id(value, protocol = false) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    !value.isWellFormed() ||
    value.includes("\0") ||
    value.length > 1024 ||
    (protocol ? Array.from(value).length : Buffer.byteLength(value)) > 512
  )
    fail();
  return value;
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
  return JSON.stringify(value, (_, item) => {
    if (
      item === undefined ||
      typeof item === "function" ||
      typeof item === "symbol" ||
      (typeof item === "number" && !Number.isFinite(item))
    )
      fail();
    if (item && typeof item === "object" && !Array.isArray(item))
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, item[key]]),
      );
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
  if (!Number.isSafeInteger(value) || value < 0) fail();
  return value;
}
