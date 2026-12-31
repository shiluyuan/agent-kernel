// Hash only normalized public snapshots. Preserve v1 JSON key order and array order.
import { createHash } from "node:crypto";

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record).sort().map((key) => [key, canonicalize(record[key])]),
  );
}

export const canonicalJson = (value: unknown): string => JSON.stringify(canonicalize(value));
export const hashCanonical = (value: unknown): string =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");
