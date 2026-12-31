import { createHash } from "node:crypto";

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface LeaseIdentity {
  ownerId: string;
  actorId?: string;
  sessionId: string;
  runId: string;
  executionId: string;
  epoch: string;
}

export interface EventEnvelope {
  type: string;
  data: JsonValue;
  createdAt: string;
}

export function fail(code = "INVALID_INPUT"): never {
  throw Object.assign(Error("Host store: " + code), { code });
}

// Distinct keys must not collapse when converted to UTF-8 by the driver.
export function validId(value: unknown, protocol = false): value is string {
  return typeof value === "string" && value.length <= 1024 && !!value.trim() &&
    value.isWellFormed() && !value.includes("\0") &&
    (protocol ? Array.from(value).length : Buffer.byteLength(value)) <= 512;
}
export function id(value: unknown, protocol = false): string {
  if (!validId(value, protocol)) fail();
  return value;
}

export function actor({ ownerId, actorId }: Pick<LeaseIdentity, "ownerId" | "actorId">): [string, string] {
  if (!actorId) fail();
  return [id(ownerId), id(actorId)];
}

export function scope({ ownerId, sessionId }: Pick<LeaseIdentity, "ownerId" | "sessionId">): [string, string] {
  return [id(ownerId), id(sessionId)];
}

export function identity({ ownerId, sessionId, runId, executionId, epoch }: LeaseIdentity): Omit<LeaseIdentity, "actorId"> {
  return {
    ownerId: id(ownerId),
    sessionId: id(sessionId),
    runId: id(runId, true),
    executionId: id(executionId, true),
    epoch: id(epoch),
  };
}

export function json(value: JsonValue): string {
  return JSON.stringify(value, (_key: string, item: unknown) => {
    const type = typeof item;
    if (type === "undefined" || type === "function" || type === "symbol") fail();
    if (type === "number" && !Number.isFinite(item)) fail();
    if (item && type === "object" && !Array.isArray(item)) {
      const object = item as Record<string, JsonValue>;
      return Object.fromEntries(Object.keys(object).sort().map(key => [key, object[key]]));
    }
    return item;
  });
}

export function digest(value: JsonValue): string {
  return createHash("sha256").update(json(value)).digest("hex");
}

// Exclude runId: a lease identity cannot be reused by another run.
export function key(lease: Pick<LeaseIdentity, "ownerId" | "sessionId" | "executionId" | "epoch">): string {
  return digest([...scope(lease), id(lease.executionId, true), id(lease.epoch)]);
}

export function number(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) fail();
  return value;
}

export function envelope(sessionId: string, runId: string, sequence: number, { type, data, createdAt }: EventEnvelope) {
  return { version: 1, id: sessionId + "." + sequence, sessionId, sequence, runId, createdAt, type, data };
}

export function textSize(value: unknown): number | null {
  if (value === "") return 0;
  return typeof value === "string" && value.trim().length > 0 && value.isWellFormed() && !value.includes("\0")
    ? value.length : null;
}
