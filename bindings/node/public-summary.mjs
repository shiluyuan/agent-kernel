import { bindSource, dataString, eventFacts, validateSource } from "./event-scope.mjs";
import { createDecider } from "./rust-policy.mjs";

// Keep native thinking, tool arguments, accessors and extra payload keys
// outside the projection. Send at most the preview and one overflow unit.
export function publicFragment(event) {
  if (
    event.scope !== "run" ||
    (event.type !== "reasoning.delta" && event.type !== "reasoning.completed")
  )
    return;
  const data = event.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  const keys = Object.keys(data);
  if (keys.length !== 3 || !keys.every((key) => ["visibility", "messageId", "text"].includes(key)))
    return;
  const own = (key) => Object.getOwnPropertyDescriptor(data, key)?.value;
  if (own("visibility") !== "public-summary") return;
  const messageId = dataString(own("messageId"));
  const text = own("text");
  if (!messageId || typeof text !== "string") return;
  // JSON strings cannot round-trip a half surrogate through serde_json.
  const units = [];
  for (let i = 0; i < Math.min(text.length, 2001); i++) units.push(text.charCodeAt(i));
  return { messageId, units };
}

/** One reader per execution. Pass all committed frames in source order. */
export function createPublicSummaryReader(source) {
  const binding = bindSource(null, source);
  const decide = createDecider("telemetry");
  return (event) => {
    try {
      validateSource(event, binding);
      const part = decide("observe", { ...eventFacts(event), ...publicFragment(event) });
      if (part && typeof part === "object") return part;
    } catch {
      // Invalid envelopes cannot consume a position or expose text.
    }
  };
}
