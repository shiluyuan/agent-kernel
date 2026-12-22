import { randomUUID } from "node:crypto";
// Session lock first, directory clock second. Neither callbacks nor external I/O
// belong here. A raw worker frame or a private request body is never indexed.
import { fail, id, json, key, number } from "./store-values.mjs";

export const workspaceSchema = [
  `CREATE TABLE IF NOT EXISTS ak_host_v1_clock (
     owner_id TEXT PRIMARY KEY, revision BIGINT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ak_host_v1_activity (
     owner_id TEXT NOT NULL, session_id TEXT NOT NULL, activity_at BIGINT NOT NULL,
     page_key TEXT NOT NULL UNIQUE, through_seq BIGINT NOT NULL, attention BIGINT NOT NULL, pending TEXT NOT NULL,
     changed BIGINT NOT NULL, PRIMARY KEY(owner_id,session_id))`,
  `CREATE INDEX IF NOT EXISTS ak_host_v1_recent ON ak_host_v1_activity
     (owner_id,activity_at DESC,session_id)`,
  `CREATE TABLE IF NOT EXISTS ak_host_v1_views (
     owner_id TEXT NOT NULL, actor_id TEXT NOT NULL, session_id TEXT NOT NULL,
     title TEXT, group_id TEXT, starred INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
     revision BIGINT NOT NULL DEFAULT 0, read_seq BIGINT NOT NULL DEFAULT 0,
     changed BIGINT NOT NULL, PRIMARY KEY(owner_id,actor_id,session_id))`,
  `CREATE TABLE IF NOT EXISTS ak_host_v1_groups (
     owner_id TEXT NOT NULL, actor_id TEXT NOT NULL, group_id TEXT NOT NULL,
     name TEXT, position BIGINT NOT NULL, revision BIGINT NOT NULL, changed BIGINT NOT NULL,
     PRIMARY KEY(owner_id,actor_id,group_id))`,
  // The stable public identity of a turn survives rebuilding every derived row.
  `CREATE TABLE IF NOT EXISTS ak_host_v1_origins (
     lease_key TEXT PRIMARY KEY, question_id TEXT NOT NULL, author_id TEXT,
     created_at BIGINT NOT NULL, first_seq BIGINT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ak_host_v1_retired (
     lease_key TEXT NOT NULL, seq BIGINT NOT NULL, PRIMARY KEY(lease_key,seq))`,
  `CREATE TABLE IF NOT EXISTS ak_host_v1_details (
     lease_key TEXT NOT NULL, seq BIGINT NOT NULL, PRIMARY KEY(lease_key,seq))`,
  `CREATE TABLE IF NOT EXISTS ak_host_v1_turns (
     lease_key TEXT PRIMARY KEY, owner_id TEXT NOT NULL, session_id TEXT NOT NULL,
     run_id TEXT NOT NULL, question_id TEXT NOT NULL, author_id TEXT, created_at BIGINT NOT NULL,
     anchor BIGINT NOT NULL, first_seq BIGINT NOT NULL, last_seq BIGINT NOT NULL,
     question TEXT NOT NULL, answer TEXT NOT NULL, message_id TEXT, version TEXT,
     status TEXT NOT NULL, calls TEXT NOT NULL, tool_count BIGINT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS ak_host_v1_questions ON ak_host_v1_turns
     (owner_id,session_id,anchor,first_seq)`,
  `CREATE INDEX IF NOT EXISTS ak_host_v1_attempts ON ak_host_v1_turns
     (question_id,first_seq)`,
  `CREATE INDEX IF NOT EXISTS ak_host_v1_turn_lookup ON ak_host_v1_turns (run_id)`,
];

// A revision is allocated under a database row lock, so commits cannot become
// visible in reverse order. Actor-only edits are filtered on read.
export async function tick(q, owner) {
  const [row] = await q(
    `INSERT INTO ak_host_v1_clock(owner_id,revision) VALUES(?,1)
     ON CONFLICT(owner_id) DO UPDATE SET revision=ak_host_v1_clock.revision+1
     RETURNING revision`,
    owner,
  );
  return number(Number(row.revision));
}

const match = " WHERE owner_id=? AND session_id=?";
const clean = (s) => s.toWellFormed().replaceAll("\0", "�");

function blank() {
  return { activity_at: 0, through_seq: 0, attention: 0, pending: "[]", changed: 0 };
}
function initial(token, runId, questionId, author, created, start, original) {
  return {
    lease_key: token,
    run_id: runId,
    question_id: questionId,
    author_id: original ? original.author_id : author,
    created_at: original?.created_at ?? created,
    first_seq: start,
    last_seq: start - 1,
    anchor: original?.anchor ?? start,
    question: original?.question ?? "",
    answer: "",
    version: null,
    message_id: null,
    status: "running",
    calls: "[]",
  };
}

export function eventEnvelope(sessionId, runId, sequence, event) {
  return {
    version: 1,
    id: sessionId + "." + sequence,
    sessionId,
    runId,
    sequence,
    type: event.type,
    data: event.data ?? {},
    createdAt: typeof event.createdAt === "string" ? event.createdAt : "",
  };
}

// Only publicly projected user messages, final answers and actionable requests
// affect the activity sort and unread marker. Delta frames advance coverage.
function fold(ids, state, turn, entries) {
  const offers = new Map(JSON.parse(state.pending).map((e) => [e.data.requestId, e]));
  const calls = new Set(JSON.parse(turn.calls));
  let changed = false;
  for (const [seq, e] of entries) {
    state.through_seq = turn.last_seq = seq;
    const data = e.data ?? {};
    const type = e.type;
    let activity = false;
    if (
      (type === "message.completed" ||
        type === "message.delta" ||
        type === "message.snapshot") &&
      typeof data.text === "string" &&
      data.phase !== "commentary"
    ) {
      if (
        data.role === "user" &&
        type === "message.completed" &&
        !turn.question &&
        turn.first_seq === turn.anchor
      ) {
        turn.question = clean(data.text);
        activity = true;
      } else if (data.role === "assistant") {
        const messageId = typeof data.messageId === "string" ? clean(data.messageId) : null;
        const append =
          type === "message.delta" && messageId === turn.message_id && !turn.version;
        turn.answer = (append ? turn.answer : "") + clean(data.text);
        turn.message_id = messageId;
        turn.version = type === "message.completed" ? String(seq) : null;
        activity = turn.version !== null;
      }
    } else if (
      (type === "tool.started" || type === "tool.completed") &&
      typeof data.callId === "string"
    ) {
      calls.add(data.callId);
    } else if (typeof data.requestId === "string") {
      if (type === "approval.requested" || type === "interaction.requested") {
        offers.set(data.requestId, eventEnvelope(ids[1], turn.run_id, seq, e));
        activity = true;
      } else if (
        [
          "approval.resolved",
          "approval.expired",
          "interaction.answered",
          "interaction.expired",
        ].includes(type)
      ) {
        if (offers.delete(data.requestId)) changed = true;
      }
    }
    if (activity) {
      const at = Date.parse(e.createdAt);
      state.activity_at = Math.max(
        Number(state.activity_at),
        Number.isFinite(at) ? at : Number(turn.created_at),
      );
      state.attention = seq;
      changed = true;
    }
  }
  turn.calls = json([...calls]);
  state.pending = turn.status === "running" ? json([...offers.values()]) : "[]";
  return changed;
}

async function detailRows(q, token, entries) {
  const details = entries.filter(
    ([, event]) =>
      ![
        "run.started",
        "run.status",
        "message.completed",
        "message.delta",
        "message.snapshot",
      ].includes(event.type),
  );
  for (let i = 0; i < details.length; i += 250) {
    const chunk = details.slice(i, i + 250);
    await q(
      "INSERT INTO ak_host_v1_details(lease_key,seq) VALUES " +
        chunk.map(() => "(?,?)").join(","),
      ...chunk.flatMap(([seq]) => [token, seq]),
    );
  }
}
async function saveTurn(q, ids, t) {
  await q(
    `INSERT INTO ak_host_v1_turns
    (owner_id,session_id,lease_key,run_id,question_id,author_id,created_at,anchor,
     first_seq,last_seq,question,answer,message_id,version,status,calls,tool_count)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(lease_key) DO UPDATE SET last_seq=excluded.last_seq,question=excluded.question,
    answer=excluded.answer,message_id=excluded.message_id,version=excluded.version,
    status=excluded.status,calls=excluded.calls,tool_count=excluded.tool_count`,
    ...ids,
    t.lease_key,
    t.run_id,
    t.question_id,
    t.author_id,
    t.created_at,
    t.anchor,
    t.first_seq,
    t.last_seq,
    t.question,
    t.answer,
    t.message_id,
    t.version,
    t.status,
    t.calls,
    JSON.parse(t.calls).length,
  );
}
async function saveActivity(q, ids, state, changed) {
  if (!changed && Number(state.changed) > 0) {
    await q(
      "UPDATE ak_host_v1_activity SET through_seq=?" + match,
      state.through_seq,
      ...ids,
    );
    return;
  }
  state.changed = await tick(q, ids[0]);
  await q(
    `INSERT INTO ak_host_v1_activity
    (owner_id,session_id,activity_at,through_seq,attention,pending,changed,page_key) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(owner_id,session_id) DO UPDATE SET activity_at=excluded.activity_at,
    through_seq=excluded.through_seq,attention=excluded.attention,pending=excluded.pending,
    changed=excluded.changed`,
    ...ids,
    state.activity_at,
    state.through_seq,
    state.attention,
    state.pending,
    state.changed,
    randomUUID(),
  );
}

export async function projectWorkspace(
  q,
  row,
  lease,
  payloads,
  { request, status, retired } = {},
) {
  const ids = [row.owner_id, row.session_id],
    token = key(lease),
    cursor = Number(row.cursor_seq);
  let [state] = await q("SELECT * FROM ak_host_v1_activity" + match, ...ids);
  if (Number(state?.through_seq ?? 0) !== cursor) state = await rebuild(q, row);
  state ??= blank();
  const entries = payloads.map((p, i) => [cursor + 1 + i, JSON.parse(p)]);
  // Avoid sending the entire growing answer over the PostgreSQL connection
  // twice on every token. The terminal snapshot still replaces every delta.
  if (
    !request &&
    !status &&
    !retired &&
    entries.length === 1 &&
    entries[0][1].type === "message.delta"
  ) {
    const [seq, { data }] = entries[0];
    if (
      data?.role === "assistant" &&
      data.phase !== "commentary" &&
      typeof data.messageId === "string" &&
      typeof data.text === "string"
    ) {
      const messageId = clean(data.messageId),
        text = clean(data.text);
      const [saved] = await q(
        `UPDATE ak_host_v1_turns
        SET last_seq=?,answer=CASE WHEN message_id=? AND version IS NULL THEN answer || ? ELSE ? END,
        message_id=?,version=NULL WHERE lease_key=? RETURNING lease_key`,
        seq,
        messageId,
        text,
        text,
        messageId,
        token,
      );
      if (saved) {
        state.through_seq = seq;
        return saveActivity(q, ids, state, false);
      }
    }
  }
  let turn;
  if (request) {
    const questionId =
      request.questionId == null ? lease.runId : id(request.questionId, true);
    const author = request.actorId == null ? null : id(request.actorId);
    const created = Date.now();
    await q(
      `INSERT INTO ak_host_v1_origins(lease_key,question_id,author_id,created_at,first_seq)
        VALUES(?,?,?,?,?)`,
      token,
      questionId,
      author,
      created,
      cursor + 1,
    );
    const [prior] =
      request.questionId == null
        ? []
        : await q(
            "SELECT anchor,author_id,created_at,question FROM ak_host_v1_turns" +
              match +
              " AND question_id=? ORDER BY first_seq LIMIT 1",
            ...ids,
            questionId,
          );
    turn = initial(token, lease.runId, questionId, author, created, cursor + 1, prior);
    state.activity_at = Math.max(Number(state.activity_at), created);
  } else {
    [turn] = await q("SELECT * FROM ak_host_v1_turns WHERE lease_key=?", token);
    turn ??= initial(
      token,
      lease.runId,
      lease.runId,
      null,
      Number(row.touched),
      cursor + 1,
    );
    // pg returns BIGINT as a string.
    turn.first_seq = Number(turn.first_seq);
    turn.anchor = Number(turn.anchor);
  }
  if (status) turn.status = status;
  let changed = fold(ids, state, turn, entries);
  // A filtered resolution must invalidate the published request even when its
  // private answer is not projected. Retain only its former public sequence.
  if (retired && state.pending !== "[]") {
    const offers = JSON.parse(state.pending);
    const expired = offers.find((e) => e.data.requestId === retired);
    if (expired) {
      state.pending = json(offers.filter((e) => e !== expired));
      await q(
        "INSERT INTO ak_host_v1_retired(lease_key,seq) VALUES(?,?) ON CONFLICT DO NOTHING",
        token,
        expired.sequence,
      );
      changed = true;
    }
  }
  if (status) await q("DELETE FROM ak_host_v1_retired WHERE lease_key=?", token);
  await detailRows(q, token, entries);
  await saveTurn(q, ids, turn);
  await saveActivity(q, ids, state, changed || request || status);
}

// Legacy projection records may not have runId. Only infer it when there is
// exactly one possible run or a recorded begin boundary. Never infer a retry.
export async function rebuild(q, row) {
  const ids = [row.owner_id, row.session_id],
    cursor = Number(row.cursor_seq);
  const runs = await q(
    `SELECT r.lease_key,r.run_id,r.status,o.question_id,o.author_id,o.created_at,o.first_seq
    FROM ak_host_v1_runs r LEFT JOIN ak_host_v1_origins o ON r.lease_key=o.lease_key
    WHERE r.owner_id=? AND r.session_id=?`,
    ...ids,
  );
  const lookup = new Map(runs.map((r) => [r.run_id, r]));
  const boundaries = new Map(
    runs.filter((r) => r.first_seq !== null).map((r) => [Number(r.first_seq), r]),
  );
  await q(
    "DELETE FROM ak_host_v1_details WHERE lease_key IN (SELECT lease_key FROM ak_host_v1_runs" +
      match +
      ")",
    ...ids,
  );
  await q("DELETE FROM ak_host_v1_turns" + match, ...ids);
  const state = blank(),
    originals = new Map();
  let source, turn;
  for (let after = 0; after < cursor;) {
    const events = await q(
      "SELECT seq,payload FROM ak_host_v1_events" +
        match +
        " AND seq>? AND seq<=? ORDER BY seq LIMIT 500",
      ...ids,
      after,
      cursor,
    );
    if (!events.length) fail("GAP");
    const batch = [];
    async function flush() {
      if (batch.length) {
        await detailRows(q, turn.lease_key, batch);
        fold(ids, state, turn, batch);
        batch.length = 0;
      }
    }
    for (const event of events) {
      const seq = Number(event.seq),
        e = JSON.parse(event.payload);
      if (seq !== ++after) fail("GAP");
      source = boundaries.get(seq) ?? source;
      const run = source ?? lookup.get(e.runId) ?? (runs.length === 1 ? runs[0] : null);
      if (!run) continue;
      if (turn?.lease_key !== run.lease_key) {
        if (turn) {
          await flush();
          await saveTurn(q, ids, turn);
          const { anchor, created_at, question, author_id } = turn;
          originals.set(turn.question_id, { anchor, created_at, question, author_id });
        }
        const questionId = run.question_id ?? run.run_id;
        const at = Number(run.created_at ?? (Date.parse(e.createdAt) || 0));
        turn = initial(
          run.lease_key,
          run.run_id,
          questionId,
          run.author_id,
          at,
          seq,
          originals.get(questionId),
        );
        turn.status = run.status;
        state.activity_at = Math.max(Number(state.activity_at), at);
      }
      batch.push([seq, e]);
    }
    await flush();
  }
  if (turn) {
    await saveTurn(q, ids, turn);
    if (state.pending !== "[]") {
      const retired = await q(
        "SELECT seq FROM ak_host_v1_retired WHERE lease_key=?",
        turn.lease_key,
      );
      const expired = new Set(retired.map((r) => Number(r.seq)));
      state.pending = json(
        JSON.parse(state.pending).filter((e) => !expired.has(e.sequence)),
      );
    }
  }
  state.through_seq = cursor;
  await saveActivity(q, ids, state, true);
  return state;
}
