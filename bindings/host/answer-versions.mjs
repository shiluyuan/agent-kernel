// A revision starts a fresh model turn. A branch copies no native session,
// files, tool credentials, operation bodies or mutable source pointers.
import { digest, fail, id, number, scope } from "./store-values.mjs";
import { checkDelivery } from "./results-tasks.mjs";
import { present, readAnswer } from "./workspace-store.mjs";
import { limit, visibility } from "./store-workspace-directory.mjs";
import { allowed } from "./workspace-validation.mjs";

export const revisionsSchema = [
  `CREATE TABLE IF NOT EXISTS ak_host_v1_revisions (
     owner_id TEXT NOT NULL, session_id TEXT NOT NULL, run_id TEXT NOT NULL,
     source_session TEXT NOT NULL, source_run TEXT NOT NULL, source_version TEXT NOT NULL,
     kind TEXT NOT NULL, PRIMARY KEY(owner_id,session_id,run_id))`,
  "CREATE INDEX IF NOT EXISTS ak_host_v1_version_order ON ak_host_v1_turns(owner_id,session_id,question_id,first_seq)",
];

const session = " WHERE owner_id=? AND session_id=?";
const question = session + " AND question_id=? AND author_id=?";

export function validateRevision(p) {
  const r = p.revise;
  if (r === undefined) return;
  allowed(r, ["kind", "sourceSessionId", "questionId", "runId", "version"]);
  id(r.sourceSessionId);
  id(r.questionId);
  id(r.runId);
  if (!/^[1-9]\d{0,15}$/.test(id(r.version)) || !Number.isSafeInteger(Number(r.version)))
    fail();
  if (
    !["branch", "regenerate"].includes(r.kind) ||
    (r.kind === "branch") === (p.sessionId === r.sourceSessionId)
  )
    fail();
  if (
    p.mode === "queue" ||
    p.resumeRunId !== undefined ||
    p.useMemory === true ||
    p.references?.length ||
    p.skills?.length
  )
    fail("UNSUPPORTED");
}

// Bound to the original actor as well as the workspace, session and exact
// committed message. Returning NOT_FOUND for a foreign author's question
// avoids confirming that a guessed question or run exists.
async function source(q, s, r, clock, lock = "") {
  const src = { ...s, sessionId: r.sourceSessionId };
  visibility(src, lock);
  const ids = scope(src);
  const actor = id(s.actorId);
  const [head] = await q(
    "SELECT cursor_seq FROM ak_host_v1_sessions" + session + lock,
    ...ids,
  );
  if (!head) fail("NOT_FOUND");
  const [row] = await q(
    "SELECT lease_key,question,version,message_id,anchor,status,tool_count FROM ak_host_v1_turns" +
      question +
      " AND run_id=?",
    ...ids,
    id(r.questionId),
    actor,
    id(r.runId),
  );
  if (!row) fail("NOT_FOUND");
  if (
    !row.version ||
    row.version !== r.version ||
    !row.message_id ||
    row.status !== "succeeded"
  )
    fail("CONFLICT");
  if (r.kind === "regenerate") {
    const [latest] = await q(
      "SELECT run_id FROM ak_host_v1_turns" +
        session +
        " AND question_id=? ORDER BY first_seq DESC LIMIT 1",
      ...ids,
      r.questionId,
    );
    if (latest?.run_id !== r.runId) fail("CONFLICT");
  }
  const message = await readAnswer(q, src, { ...r, messageId: row.message_id });
  if (message.questionId !== r.questionId || !message.text.trim()) fail("CONFLICT");
  const delivery = await checkDelivery(q, src, r.runId, clock);
  if (delivery.delivery !== "complete") fail("CONFLICT");
  const [op] = await q(
    "SELECT receipt FROM ak_host_v1_operations" + session + " AND run_id=? AND kind='turn'",
    ...ids,
    r.runId,
  );
  const frozen = JSON.parse(op?.receipt ?? "{}");
  const [effect] = await q(
    `SELECT 1 FROM ak_host_v1_tools WHERE lease_key=?
     UNION ALL SELECT 1 FROM ak_host_v1_results WHERE lease_key=? LIMIT 1`,
    row.lease_key,
    row.lease_key,
  );
  if (
    effect ||
    Number(row.tool_count) ||
    delivery.tasks.length ||
    frozen.skills?.length ||
    frozen.references?.length ||
    frozen.resumeRunId
  )
    fail("UNSUPPORTED");
  return {
    actor,
    source: ids,
    ref: r,
    question: row.question,
    before: number(Number(row.anchor)),
    through: number(Number(head.cursor_seq)),
  };
}

export function versionQueries(tx, clock) {
  return {
    revisionSource: (s, r) =>
      tx(async (q) => {
        if (r.kind === "branch") {
          const [used] = await q(
            "SELECT 1 FROM ak_host_v1_sessions" + session,
            ...scope(s),
          );
          if (used) fail("CONFLICT");
        }
        return source(q, s, r, clock);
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
        const rows = await q(
          "SELECT * FROM ak_host_v1_turns" +
            question +
            " AND first_seq<? AND last_seq>=first_seq ORDER BY first_seq DESC LIMIT ?",
          ...args,
          size + 1,
        );
        const more = rows.length > size;
        if (more) rows.pop();
        return {
          items: rows.map((row) => present(row, true)),
          before: more ? Number(rows.at(-1).first_seq) : null,
        };
      }, true);
    },
  };
}

// Inside the target session transaction. For a branch, the unused target is
// already locked and the source must exist, so two such writes cannot form a
// cycle. PostgreSQL must lock the source before comparing its committed head.
export async function verifyRevision(q, request, clock, lock) {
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
    const [waiting] = await q(
      `SELECT 1 FROM ak_host_v1_operations ${session} AND kind='turn'
         AND state='queued' AND expires>${clock}
       UNION ALL SELECT 1 FROM ak_host_v1_runs ${session} AND run_id<>? LIMIT 1`,
      ...scope(request),
      ...scope(request),
      request.runId,
    );
    if (waiting) fail("CONFLICT");
  } else if (request.questionId !== r.questionId) fail("CONFLICT");
  if (proof !== digest(await source(q, request, r, clock, lock))) fail("CONFLICT");
  await q(
    `INSERT INTO ak_host_v1_revisions(owner_id,session_id,run_id,source_session,source_run,source_version,kind)
      VALUES(?,?,?,?,?,?,?)`,
    ...scope(request),
    request.runId,
    r.sourceSessionId,
    r.runId,
    r.version,
    r.kind,
  );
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
