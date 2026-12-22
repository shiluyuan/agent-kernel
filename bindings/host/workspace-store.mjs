import { digest, fail, id, number, scope as keys } from "./store-values.mjs";
import {
  createDirectory,
  decode,
  encode,
  limit,
  search,
  visibility,
} from "./store-workspace-directory.mjs";
import { eventEnvelope, rebuild } from "./store-workspace-index.mjs";

const match = " WHERE owner_id=? AND session_id=?";

export async function readAnswer(q, scope, { runId, messageId, version }) {
  const ids = keys(scope);
  if (typeof version !== "string" || !/^[1-9]\d{0,15}$/.test(version)) fail("NOT_FOUND");
  const [row] = await q(
    `SELECT t.question_id,e.payload FROM ak_host_v1_turns t
    JOIN ak_host_v1_events e ON e.owner_id=t.owner_id AND e.session_id=t.session_id
    WHERE t.owner_id=? AND t.session_id=? AND t.run_id=? AND t.message_id=?
    AND t.version=? AND e.seq=? AND e.seq BETWEEN t.first_seq AND t.last_seq AND t.status='succeeded'`,
    ...ids,
    id(runId, true),
    id(messageId, true),
    version,
    number(Number(version)),
  );
  if (!row) fail("NOT_FOUND");
  const { type, data, runId: source } = JSON.parse(row.payload);
  if (source != null && source !== runId) fail("NOT_FOUND");
  if (
    type !== "message.completed" ||
    data?.role !== "assistant" ||
    data.messageId !== messageId ||
    typeof data.text !== "string"
  )
    fail("NOT_FOUND");
  return {
    sessionId: ids[1],
    questionId: row.question_id,
    runId,
    messageId,
    version,
    text: data.text,
  };
}

async function pending(q, scope, acl) {
  const single = scope.sessionId !== undefined;
  const rows = await q(
    "SELECT pending FROM ak_host_v1_activity" +
      (single ? match : " WHERE owner_id=?") +
      acl.clause("session_id") +
      " AND pending<>'[]' ORDER BY activity_at DESC,session_id",
    ...(single ? keys(scope) : [id(scope.ownerId)]),
    ...acl.args,
  );
  return rows.flatMap((row) => JSON.parse(row.pending));
}

export function present(row, body) {
  return {
    questionId: row.question_id,
    runId: row.run_id,
    authorId: row.author_id,
    question: row.question,
    ...(body ? { answer: row.answer } : {}),
    status: row.status,
    messageId: row.message_id,
    version: row.version,
    toolCount: Number(row.tool_count),
    createdAt: Number(row.created_at),
    firstSequence: Number(row.first_seq),
    lastSequence: Number(row.last_seq),
  };
}

// The latest attempt occupies the position of the original question. The page
// cursors are scoped to the query and committed sequence, never an OFFSET.
async function windowPage(q, scope, o, body) {
  const ids = keys(scope);
  const [state] = await q(
    "SELECT through_seq,pending FROM ak_host_v1_activity" + match,
    ...ids,
  );
  if (!state) fail("NOT_FOUND");
  const through = Number(state.through_seq),
    size = limit(o.limit, body ? 10 : 30);
  if ([o.before, o.after, o.questionId].filter((x) => x != null).length > 1)
    fail("BAD_CURSOR");
  const pattern = search(o.query);
  const tag = digest(["turns", ...ids, scope.actorId, through, pattern, body]);
  const sql =
    `SELECT t.question_id,t.run_id,t.author_id,t.question,t.status,t.message_id,t.version,
    t.tool_count,t.created_at,t.first_seq,t.last_seq,t.anchor${body ? ",t.answer" : ""}
    FROM ak_host_v1_turns t WHERE t.owner_id=? AND t.session_id=? AND t.last_seq>=t.first_seq
    AND NOT EXISTS (SELECT 1 FROM ak_host_v1_turns n WHERE n.owner_id=t.owner_id AND n.session_id=t.session_id
      AND n.anchor=t.anchor AND n.first_seq>t.first_seq AND n.last_seq>=n.first_seq)` +
    (pattern === "%" ? "" : " AND LOWER(t.question) LIKE ? ESCAPE '!'");
  const args = pattern === "%" ? ids : [...ids, pattern];
  const fetch = (op, anchor, ascending, count) =>
    q(
      sql +
        " AND t.anchor" +
        op +
        "? ORDER BY t.anchor " +
        (ascending ? "ASC" : "DESC") +
        " LIMIT ?",
      ...args,
      anchor,
      count,
    );
  let rows;
  if (o.questionId != null) {
    const [target] = await q(sql + " AND t.question_id=?", ...args, id(o.questionId, true));
    if (!target) fail("NOT_FOUND");
    const older = await fetch("<", target.anchor, false, size - 1);
    const newer = await fetch(">", target.anchor, true, size - 1);
    const left = Math.min(
      older.length,
      Math.max(Math.floor(size / 2), size - 1 - newer.length),
    );
    rows = [...older.slice(0, left).reverse(), target, ...newer.slice(0, size - 1 - left)];
  } else {
    const forward = o.after != null,
      cursor = o.after ?? o.before;
    const edge = cursor == null ? Number.MAX_SAFE_INTEGER : number(decode(tag, cursor)[0]);
    rows = await fetch(forward ? ">" : "<", edge, forward, size);
    if (!forward) rows.reverse();
  }
  const first = Number(rows[0]?.anchor),
    last = Number(rows.at(-1)?.anchor);
  const before =
    rows.length && (await fetch("<", first, false, 1)).length ? encode(tag, first) : null;
  const after =
    rows.length && (await fetch(">", last, true, 1)).length ? encode(tag, last) : null;
  return {
    items: rows.map((r) => present(r, body)),
    before,
    after,
    through,
    ...(body ? { pendingRequests: JSON.parse(state.pending) } : {}),
  };
}

async function details(q, scope, { runId, after = 0, limit: requested }) {
  const ids = keys(scope),
    size = limit(requested, 100, 500);
  const [run] = await q(
    "SELECT lease_key,first_seq,last_seq FROM ak_host_v1_turns" + match + " AND run_id=?",
    ...ids,
    id(runId, true),
  );
  if (!run) fail("NOT_FOUND");
  const through = Number(run.last_seq);
  if (number(after) > through || (after && after < Number(run.first_seq)))
    fail("BAD_CURSOR");
  const rows = await q(
    `SELECT e.seq,e.payload FROM ak_host_v1_details d JOIN ak_host_v1_events e
    ON e.owner_id=? AND e.session_id=? AND e.seq=d.seq
    WHERE d.lease_key=? AND d.seq>? AND d.seq<=? ORDER BY d.seq LIMIT ?`,
    ...ids,
    run.lease_key,
    after,
    through,
    size + 1,
  );
  const events = rows
    .slice(0, size)
    .map((row) => eventEnvelope(ids[1], runId, Number(row.seq), JSON.parse(row.payload)));
  return {
    events,
    nextCursor: rows.length > size ? events.at(-1).sequence : null,
    through,
  };
}

export function createWorkspaceStore(tx, lock) {
  async function repair(scope, force = false) {
    const ids = keys(scope);
    return tx(async (q) => {
      const [row] = await q("SELECT * FROM ak_host_v1_sessions" + match + lock, ...ids);
      if (!row) fail("NOT_FOUND");
      const [indexed] = await q(
        "SELECT through_seq FROM ak_host_v1_activity" + match,
        ...ids,
      );
      if (force || Number(indexed?.through_seq) !== Number(row.cursor_seq))
        await rebuild(q, row);
      return { through: Number(row.cursor_seq) };
    });
  }
  // Legacy data is rebuilt on first access. Normal reads are repeatable-read
  // snapshots and never touch the event table (except explicit process pages).
  async function read(scope, work) {
    id(scope.actorId);
    const acl = visibility(scope, lock);
    const single = scope.sessionId !== undefined;
    const args = single ? keys(scope) : [id(scope.ownerId)];
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await tx(async (q) => {
        const missing = await q(
          `SELECT s.session_id FROM ak_host_v1_sessions s LEFT JOIN ak_host_v1_activity a
          ON s.owner_id=a.owner_id AND s.session_id=a.session_id WHERE s.owner_id=?
          ${single ? "AND s.session_id=?" : ""}${acl.clause("s.session_id")} AND (a.through_seq IS NULL OR a.through_seq<>s.cursor_seq)`,
          ...args,
          ...acl.args,
        );
        return missing.length ? { missing } : { value: await work(q, acl) };
      }, true);
      if (!result.missing) return result.value;
      for (const r of result.missing) await repair({ ...scope, sessionId: r.session_id });
    }
    fail("CONFLICT");
  }
  return {
    ...createDirectory(tx, read),
    listQuestions: (scope, o = {}) => read(scope, (q) => windowPage(q, scope, o, false)),
    readTurnWindow: (scope, o = {}) => read(scope, (q) => windowPage(q, scope, o, true)),
    readRunDetails: (scope, o) => read(scope, (q) => details(q, scope, o)),
    pendingRequests: (scope) => read(scope, (q, acl) => pending(q, scope, acl)),
    rebuild: (scope) => repair(scope, true),
  };
}
