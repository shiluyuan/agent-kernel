import { historyLimits } from "./protocol.generated.mjs";

// RPC lengths count Unicode scalar values. Avoid expanding typical short strings.
export function historyText(
  value: unknown,
  field: string,
  max: number = historyLimits.contentChars,
  allowEmpty = false,
): string {
  if (typeof value !== "string" || value.length > max * 2 || !value.isWellFormed() ||
      (!allowEmpty && !value.trim()) || (value.length > max && [...value].length > max))
    throw new TypeError("Invalid " + field);
  return value;
}
