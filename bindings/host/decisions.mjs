import { isDeepStrictEqual } from "node:util";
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
    if (!Object.hasOwn(answers, q.id)) {
      if (q.required) fail("INVALID");
      continue;
    }
    const value = answers[q.id];
    if (q.kind === "text") {
      if (typeof value !== "string" || (q.required && !value.trim()))
        fail("INVALID");
      continue;
    }
    if (
      (q.kind === "single" && typeof value !== "string") ||
      (q.kind === "multiple" && !Array.isArray(value)) ||
      !["single", "multiple"].includes(q.kind)
    )
      fail("INVALID");
    const choices = q.kind === "multiple" ? value : [value];
    if (
      (q.required && !choices.length) ||
      new Set(choices).size !== choices.length
    )
      fail("INVALID");
    if (choices.some((v) => !q.options?.some((o) => o.id === v)))
      fail("DENIED");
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
