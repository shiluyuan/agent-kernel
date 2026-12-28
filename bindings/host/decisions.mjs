import { isDeepStrictEqual } from "node:util";
import { questionKinds } from "./contracts.generated.mjs";
import { policy } from "./rust-policy.mjs";
import { fail } from "./store-values.mjs";

// Only published, committed choices confer authority to respond. Native
// resolution/expiry revokes access even if that notification was filtered.
export function recordDecision(t, fact, frames) {
  if (
    [
      "approval.resolved",
      "approval.expired",
      "interaction.answered",
      "interaction.expired",
    ].includes(fact.type)
  )
    t.offers.delete(fact.data.requestId);
  if (!["approval.requested", "interaction.requested"].includes(fact.type))
    return;
  const offer = frames.find(
    (e) => e.type === fact.type && e.data.requestId === fact.data.requestId,
  );
  if (offer) t.offers.set(fact.data.requestId, structuredClone(offer));
}

export function checkAnswers(questions, answers) {
  if (
    !Array.isArray(questions) ||
    !answers ||
    Array.isArray(answers) ||
    typeof answers !== "object"
  )
    fail("INVALID");
  const ids = new Set(questions.map((q) => q.id));
  if (Object.keys(answers).some((key) => !ids.has(key))) fail("DENIED");
  for (const q of questions) {
    if (q.required !== undefined && typeof q.required !== "boolean") fail("INVALID");
    const present = Object.hasOwn(answers, q.id);
    const value = present ? answers[q.id] : undefined;
    const single = typeof value === "string" && value.isWellFormed();
    const multiple = Array.isArray(value);
    const choices = multiple ? Array.from(value) : [value];
    // Rust str::trim follows Unicode White_Space (unlike JS String.trim).
    const result = policy().answer_check(
      questionKinds.indexOf(q.kind), q.required === true,
      !present ? 0 : single ? 1 : multiple ? 2 : 3,
      single ? /\P{White_Space}/u.test(value) : choices.length > 0,
      new Set(choices).size === choices.length,
      choices.every((v) => typeof v === "string" && q.options?.some((o) => o.id === v)),
    );
    if (result === 1) fail("DENIED");
    if (result !== 2) fail("INVALID");
  }
}

export async function resolveDecision(
  t,
  { requestId, optionId, answers, clientRequestId },
) {
  if (!t.started || t.stopping || t.settled) fail("BUSY");
  if (
    !clientRequestId ||
    !requestId ||
    (optionId !== undefined) === (answers !== undefined)
  )
    fail("INVALID");
  const body = { requestId, optionId, answers },
    cached = t.controls.get(clientRequestId);
  if (cached) {
    if (!isDeepStrictEqual(cached.body, body)) fail("CONFLICT");
    return cached.pending;
  }
  const offer = t.offers.get(requestId);
  if (!offer) fail("DENIED");
  if (offer.busy || t.controls.size >= 256) fail("BUSY");
  if (offer.type === "approval.requested") {
    if (!offer.data.options?.some((o) => o.id === optionId)) fail("DENIED");
  } else checkAnswers(offer.data.questions, answers);
  offer.busy = true;
  const pending =
    optionId !== undefined
      ? t.client.resolveApproval(requestId, optionId, clientRequestId)
      : t.client.answer(requestId, answers, clientRequestId);
  t.controls.set(clientRequestId, { body: structuredClone(body), pending });
  // Unconfirmed receipt: do not allow a new ID to resubmit blindly.
  return pending;
}
