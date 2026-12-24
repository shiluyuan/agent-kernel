import { fail, id, json } from "./store-values.mjs";
import { checkAnswers } from "./decisions.mjs";
export function allowed(body, fields) {
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).some((k) => !fields.includes(k))
  )
    fail("UNSUPPORTED");
}
function text(value) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    !value.isWellFormed() ||
    value.includes("\0") ||
    value.length > 20000
  )
    fail();
}
export function validateTurn(p) {
  allowed(p, [
    "sessionId",
    "clientRequestId",
    "text",
    "mode",
    "references",
    "expectedConfigRevision",
    "required",
    "resumeRunId",
    "modelId",
    "revise",
    "useMemory",
    "skills",
  ]);
  id(p.clientRequestId);
  if (!["send", "queue", "insert", undefined].includes(p.mode)) fail();
  if (p.resumeRunId !== undefined) {
    id(p.resumeRunId);
    if (p.useMemory !== undefined) fail("UNSUPPORTED");
    if (
      p.mode === "queue" ||
      p.mode === "insert" ||
      p.skills?.length ||
      p.modelId !== undefined ||
      p.references?.length ||
      p.required?.length ||
      p.expectedConfigRevision !== undefined
    )
      fail("UNSUPPORTED");
  }
  if (p.text !== "" || !p.references?.length) text(p.text);
  if (p.expectedConfigRevision !== undefined) id(p.expectedConfigRevision);
  if (p.useMemory !== undefined && typeof p.useMemory !== "boolean") fail();
  if (p.modelId !== undefined) id(p.modelId);
  if (p.skills !== undefined) {
    if (!Array.isArray(p.skills) || p.skills.length > 64) fail();
    const seen = new Set();
    for (const skill of p.skills) {
      allowed(skill, ["skillId", "version"]);
      if (seen.has(id(skill.skillId))) fail();
      seen.add(skill.skillId);
      id(skill.version);
    }
  }
  if (p.references !== undefined) {
    if (!Array.isArray(p.references) || p.references.length > 64) fail();
    const seen = new Set();
    for (const r of p.references) {
      allowed(r, ["resourceId", "version", "selectionId"]);
      id(r.resourceId);
      id(r.version);
      if (r.selectionId !== undefined) id(r.selectionId);
      if (seen.has(json(r))) fail();
      seen.add(json(r));
    }
  }
  if (
    p.required !== undefined &&
    (!Array.isArray(p.required) ||
      p.required.some((f) => !["versionedReferences", "pinnedConfig"].includes(f)))
  )
    fail("UNSUPPORTED");
  if (p.required?.includes("pinnedConfig") && !p.expectedConfigRevision) fail("CONFLICT");
  if (p.mode === "insert" && (
    p.references?.length ||
    p.expectedConfigRevision !== undefined ||
    p.required?.length ||
    p.resumeRunId !== undefined ||
    p.modelId !== undefined ||
    p.useMemory !== undefined ||
    p.revise !== undefined ||
    p.skills?.length
  )) fail("UNSUPPORTED");
}
export function validateControl(p) {
  const fields = {
    approve: ["requestId", "optionId"],
    answer: ["requestId", "answers"],
    cancel: [],
    steer: ["text", "expectedTurnId"],
  };
  if (!Object.hasOwn(fields, p.type)) fail();
  allowed(p, ["type", "sessionId", "runId", "clientRequestId", ...fields[p.type]]);
  id(p.runId);
  id(p.clientRequestId);
  if (p.type === "steer") {
    text(p.text);
    id(p.expectedTurnId);
  }
  if (p.type === "approve" || p.type === "answer") {
    id(p.requestId);
    if (p.type === "approve") id(p.optionId);
    else if (!p.answers || typeof p.answers !== "object" || Array.isArray(p.answers)) fail();
  }
}
export function validateDecision(input, requests) {
  if (!["approve", "answer"].includes(input.type)) return;
  const offer = requests.find(
    (x) => x.runId === input.runId && x.data.requestId === input.requestId,
  );
  if (!offer) fail("STALE_LEASE");
  if (input.type === "approve") {
    if (
      offer.type !== "approval.requested" ||
      !offer.data.options?.some((x) => x.id === input.optionId)
    )
      fail("DENIED");
  } else {
    if (offer.type !== "interaction.requested") fail("DENIED");
    checkAnswers(offer.data.questions, input.answers);
  }
}
