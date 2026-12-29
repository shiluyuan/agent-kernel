// A revision starts a fresh model turn. A branch copies no native session,
// files, tool credentials, operation bodies or mutable source pointers.
import { digest, fail, id, number, scope } from "./store-values.mjs";
import { deliveryPlan } from "./results-data.mjs";
import { checkDelivery } from "./results-tasks.mjs";
import { readAnswer } from "./workspace-store.mjs";
import { limit, visibility } from "./store-workspace-directory.mjs";
import { allowed } from "./workspace-validation.mjs";

export function validateRevision(p) {
  const r = p.revise;
  if (r === undefined) return;
  allowed(r, ["kind", "sourceSessionId", "questionId", "runId", "version"]);
  id(r.sourceSessionId);
  id(r.questionId);
  id(r.runId);
  if (!/^[1-9]\d{0,15}$/.test(id(r.version)) || !Number.isSafeInteger(Number(r.version)))
    fail();
  const kind = r.kind === "branch" || r.kind === "regenerate" ? r.kind : null;
  deliveryPlan("revision", [
    kind, p.sessionId === r.sourceSessionId, p.mode === "queue", p.resumeRunId !== undefined,
    p.useMemory === true, !!p.references?.length, !!p.skills?.length,
  ]);
}

// Bound to the original actor as well as the workspace, session and exact
// committed message. Returning NOT_FOUND for a foreign author's question
// avoids confirming that a guessed question or run exists.
async function source(q, s, r, lock = false) {
  const src = { ...s, sessionId: r.sourceSessionId };
  visibility(src, lock);
  const ids = scope(src);
  const actor = id(s.actorId);
  const head = await q.one(lock ? "revision.lock" : "revision.head", ...ids);
  if (!head) fail("NOT_FOUND");
  const row = await q.one("revision.source", ...ids, id(r.questionId), actor, id(r.runId));
  if (!row) fail("NOT_FOUND");
  if (!row.version || row.version !== r.version || !row.message_id || row.status !== "succeeded")
    fail("CONFLICT");
  if (r.kind === "regenerate" && row.latest !== r.runId) fail("CONFLICT");
  const message = await readAnswer(q, src, { ...r, messageId: row.message_id });
  if (message.questionId !== r.questionId || !message.text.trim()) fail("CONFLICT");
  const delivery = await checkDelivery(q, src, r.runId);
  const frozen = JSON.parse(row.receipt ?? "{}");
  deliveryPlan("source", [
    delivery.delivery === "complete", !!row.used_tool || !!Number(row.tool_count),
    !!row.used_file, !!delivery.tasks.length, !!frozen.skills?.length,
    !!frozen.references?.length, !!frozen.resumeRunId,
  ]);
  return {
    actor,
    source: ids,
    ref: r,
    question: row.question,
    before: number(Number(row.anchor)),
    through: number(Number(head.cursor_seq)),
  };
}

export function versionQueries(tx) {
  return {
    revisionSource: (s, r) =>
      tx(async (q) => {
        if (r.kind === "branch") {
          const used = await q.one("revision.head", ...scope(s));
          if (used) fail("CONFLICT");
        }
        return source(q, s, r);
      }, true),
    listAnswerVersions(s, p) {
      allowed(p, ["sessionId", "questionId", "before", "limit"]);
      visibility(s);
      if (p.sessionId !== s.sessionId) fail("DENIED");
      const size = limit(p.limit, 10, 30);
      const args = [
        ...scope(s),
        id(p.questionId),
        id(s.actorId),
        number(p.before === undefined ? Number.MAX_SAFE_INTEGER : p.before),
      ];
      return tx(async (q) => {
        const rows = await q.all("revision.page", ...args, size + 1);
        const more = rows.length > size;
        if (more) rows.pop();
        return {
          items: rows.map(row => ({ ...row })),
          before: more ? rows.at(-1).firstSequence : null,
        };
      }, true);
    },
  };
}

// Inside the target session transaction. For a branch, the unused target is
// already locked and the source must exist, so two such writes cannot form a
// cycle. PostgreSQL must lock the source before comparing its committed head.
export async function verifyRevision(q, request) {
  const op = request.submission,
    rev = op?.revision;
  if (!rev) return;
  const { ref: r, proof } = rev;
  if (!r || op.queued || op.resume || !op.contextFence || op.contextFence.usesMemory)
    fail("CONFLICT");
  validateRevision({ sessionId: request.sessionId, revise: r });
  if (request.questionId !== op.receipt.questionId) fail("CONFLICT");
  if (r.kind === "branch") {
    if (request.questionId === r.questionId || op.contextFence.through !== 0)
      fail("CONFLICT");
    const ids = scope(request);
    const waiting = await q.one("revision.used", ...ids, ...ids, request.runId);
    if (waiting) fail("CONFLICT");
  } else if (request.questionId !== r.questionId) fail("CONFLICT");
  if (proof !== digest(await source(q, request, r, true))) fail("CONFLICT");
  await q.run("revision.record", ...scope(request), request.runId,
    r.sourceSessionId, r.runId, r.version, r.kind);
}

export function revisionPolicy({ store, guard, context }) {
  async function check(s, p) {
    if (!context) fail("UNSUPPORTED");
    const src = { ...s, sessionId: p.revise.sourceSessionId };
    if (src.sessionId !== s.sessionId)
      await guard(s, "readTurnWindow", { sessionId: s.sessionId });
    await guard(src, "readTurnWindow", { sessionId: src.sessionId });
    await guard(src, p.revise.kind, p);
    return src;
  }
  async function prepare(s, p) {
    const ref = p.revise;
    if (!ref) return;
    const src = await check(s, p);
    const original = await store.operations.revisionSource(s, ref);
    if (ref.kind === "regenerate" && p.text !== original.question) fail("CONFLICT");
    const prior = await store.memories.branchHistory(src, { before: original.before });
    return { ref, proof: digest(original), prior };
  }
  return { check, prepare };
}
