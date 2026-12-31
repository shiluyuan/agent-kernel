import { historyLimits } from "./protocol.generated.mjs";
// RPC lengths count Unicode scalar values. Avoid expanding typical short strings.
export function historyText(value, field, max = historyLimits.contentChars, allowEmpty = false) {
    if (typeof value !== "string" || value.length > max * 2 || !value.isWellFormed() ||
        (!allowEmpty && !value.trim()) || (value.length > max && [...value].length > max))
        throw new TypeError("Invalid " + field);
    return value;
}
//# sourceMappingURL=history-text.mjs.map