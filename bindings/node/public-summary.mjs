import { bindSource, validateSource } from "./event-scope.mjs";

const maxEntries = 8;
const maxLength = 2000;
const highSurrogate = /[\uD800-\uDBFF]$/;

// Keep line breaks and tabs. A dangling UTF-16 pair may span two delta frames.
function clip(value, complete) {
  const truncated = value.length > maxLength;
  const prefix = truncated ? value.slice(0, maxLength - 1) : value;
  const clean = prefix
    .replace(
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
      "",
    )
    .replace(highSurrogate, "")
    .toWellFormed();
  const text = truncated ? clean + "…" : clean;
  const tail =
    !truncated && !complete && highSurrogate.test(prefix) ? prefix.at(-1) : "";
  return { text, tail, truncated };
}

/**
 * One instance per lease. Pass every committed v1 event in source order,
 * including non-summary events. A replay cannot append text twice. A gap
 * waits for replay instead of concatenating nonadjacent reasoning fragments.
 */
export function createPublicSummaryReader(source) {
  const binding = bindSource(null, source);
  const entries = new Map();
  let next = 1n;
  let closed = false;

  return (event) => {
    if (
      closed ||
      event?.executionId !== binding.executionId ||
      event.epoch !== binding.epoch
    )
      return;
    try {
      if (validateSource(event, binding) !== next) return;
    } catch {
      return;
    }
    next++;
    if (event.type === "run.closed") {
      closed = true;
      entries.clear();
      return;
    }
    const complete = event.type === "reasoning.completed";
    if (
      event.scope !== "run" ||
      (!complete && event.type !== "reasoning.delta")
    )
      return;
    // Never inspect native thinking, tool arguments, or arbitrary event payloads.
    const data = event.data;
    if (
      !data ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      !Object.hasOwn(data, "visibility") ||
      data.visibility !== "public-summary" ||
      !Object.hasOwn(data, "messageId") ||
      !Object.hasOwn(data, "text") ||
      Object.keys(data).length !== 3
    )
      return;
    const { messageId, text } = data;
    if (
      typeof messageId !== "string" ||
      messageId.length > 512 ||
      !messageId.trim() ||
      typeof text !== "string"
    )
      return;
    const old = entries.get(messageId);
    if (
      old?.complete ||
      (!complete && old?.truncated) ||
      (!old && entries.size >= maxEntries) ||
      (!text && (!old || !complete))
    )
      return;
    // A completed summary replaces the provisional text, including retractions.
    const base = old && !complete ? old.text + old.tail : "";
    const fragment = text.slice(0, maxLength + 1);
    const part = clip(base + fragment, complete);
    const index = old?.index ?? entries.size + 1;
    entries.set(messageId, { ...part, index, complete });
    if (!complete && part.text === (old?.text ?? "")) return;
    return { index, text: part.text, complete };
  };
}
