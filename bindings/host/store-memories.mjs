import { TurnConflict } from "./agent-turns.mjs";
import { evolveMemory } from "./memory-bank.mjs";
import { loadDeliveries } from "./results-tasks.mjs";
import { fail, id, json, key, number, scope } from "./store-values.mjs";
import { visibility } from "./store-workspace-directory.mjs";

export const memorySchema = [
  `CREATE TABLE IF NOT EXISTS ak_host_v1_memories (
    owner_id TEXT NOT NULL, actor_id TEXT NOT NULL, revision BIGINT NOT NULL,
    items TEXT NOT NULL, PRIMARY KEY (owner_id,actor_id))`,
  // An answer influenced by private memory is ineligible for future prompts
  // after revocation, correction or expiry. No prompt or saved text is duplicated.
  `CREATE TABLE IF NOT EXISTS ak_host_v1_context_runs (
    lease_key TEXT PRIMARY KEY, actor_id TEXT NOT NULL, revision BIGINT NOT NULL,
    expires_at BIGINT)`,
];

const actor = (s) => [id(s.ownerId), id(s.actorId)];
const byActor = " WHERE owner_id=? AND actor_id=?";
const clock = async (q, now) => number(Number((await q("SELECT " + now + " AS ms"))[0].ms));
const cursor = async (q, s) => {
  const [row] = await q(
    "SELECT cursor_seq FROM ak_host_v1_sessions WHERE owner_id=? AND session_id=?",
    ...scope(s),
  );
  return number(Number(row?.cursor_seq ?? 0));
};

async function lockOwner(q, s) {
  await q(
    "INSERT INTO ak_host_v1_memories(owner_id,actor_id,revision,items) VALUES(?,?,0,'[]') ON CONFLICT DO NOTHING",
    ...actor(s),
  );
}

async function snapshot(q, s, now, lock = "") {
  const [row] = await q(
    "SELECT revision,items FROM ak_host_v1_memories" + byActor + lock,
    ...actor(s),
  );
  const ms = await clock(q, now);
  return {
    revision: number(Number(row?.revision ?? 0)),
    now: ms,
    items: JSON.parse(row?.items ?? "[]").filter(
      (m) => !m.expiresAt || Date.parse(m.expiresAt) > ms,
    ),
  };
}

// Called while holding the session lock. Use the same lock order on both DBs.
// Never wait on a summarizer, provider or ACL service inside a transaction.
export async function verifyMemoryFence(q, request, lock, now) {
  const fence = request.submission?.contextFence;
  if (!fence) return;
  await verify(q, request, fence, now, lock);
  if (fence.usesMemory)
    await q(
      "INSERT INTO ak_host_v1_context_runs(lease_key,actor_id,revision,expires_at) VALUES(?,?,?,?)",
      key(request),
      id(request.actorId),
      fence.revision,
      fence.expiresAt,
    );
}

async function verify(q, s, fence, now, lock) {
  if (
    !fence ||
    s.ownerId !== fence.ownerId ||
    s.actorId !== fence.actorId ||
    s.sessionId !== fence.sessionId
  )
    fail("DENIED");
  if ((await cursor(q, s)) !== number(fence.through)) fail("CONFLICT");
  if (!fence.usesMemory) return;
  if (lock !== undefined) await lockOwner(q, s);
  const [row] = await q(
    "SELECT revision FROM ak_host_v1_memories" + byActor + (lock ?? ""),
    ...actor(s),
  );
  if (
    !row ||
    Number(row.revision) !== number(fence.revision) ||
    (fence.expiresAt !== null && number(fence.expiresAt) <= (await clock(q, now)))
  )
    fail("CONFLICT");
}

async function change(q, s, request, lock, now) {
  if (
    !request ||
    typeof request !== "object" ||
    Object.keys(request).some((k) => k !== "revision" && k !== "update")
  )
    fail();
  const { revision, update } = request;
  number(revision);
  if (!update || typeof update !== "object" || Array.isArray(update)) fail();
  const fields =
    update.action === "forget"
      ? ["action", "key"]
      : ["action", "key", "content", "expiresAt", "hints"];
  if (
    Object.keys(update).some((k) => !fields.includes(k)) ||
    (update.expiresAt !== undefined && typeof update.expiresAt !== "string")
  )
    fail();
  await lockOwner(q, s);
  const prev = await snapshot(q, s, now, lock);
  if (prev.revision !== revision) fail("CONFLICT");
  let items;
  try {
    items = evolveMemory(prev.items, update, () => prev.now).next;
  } catch (error) {
    if (error instanceof TurnConflict) fail("CONFLICT");
    if (error instanceof TypeError || error instanceof RangeError) fail();
    throw error;
  }
  const encoded = json(items);
  if (items.length > 128 || Buffer.byteLength(encoded) > 512 * 1024) fail("TOO_LARGE");
  const saved = await q(
    "UPDATE ak_host_v1_memories SET revision=revision+1,items=?" +
      byActor +
      " AND revision=? RETURNING revision",
    encoded,
    ...actor(s),
    revision,
  );
  if (!saved.length) fail("CONFLICT");
  return { revision: number(Number(saved[0].revision)), items };
}

const reference = (row) => ({
  runId: row.run_id,
  question: row.question,
  answer: row.answer,
});

// Fetch at most one character past the client context limit. Dropping the
// entire pair is safer than quoting an answer without its final qualification.
function fitsMessage(value) {
  return value.trim() && (value.length <= 65536 || [...value].length <= 65536);
}

// Select current, successful attempts authored by this member. A branch may
// inherit only memory-independent answers. Legacy rows with no author stay out.
// After a regeneration, later questions answered from the superseded version
// remain browsable but are not automatically used as context for new answers.
async function history(q, s, { revision, ms, limit, before, includeOpening }, now) {
  const where = ` FROM ak_host_v1_turns t
    LEFT JOIN ak_host_v1_context_runs c ON t.lease_key=c.lease_key
    WHERE t.owner_id=? AND t.session_id=? AND t.author_id=?
      AND t.status='succeeded' AND t.version IS NOT NULL AND t.last_seq<?
      AND t.question<>'' AND t.answer<>''
      AND (c.lease_key IS NULL OR (c.actor_id=? AND c.revision=?
        AND (c.expires_at IS NULL OR c.expires_at>?)))
      AND NOT EXISTS (SELECT 1 FROM ak_host_v1_turns n WHERE n.owner_id=t.owner_id
        AND n.session_id=t.session_id AND n.anchor=t.anchor AND n.first_seq>t.first_seq)
      AND NOT EXISTS (SELECT 1 FROM ak_host_v1_revisions v
        JOIN ak_host_v1_turns n ON n.owner_id=v.owner_id AND n.session_id=v.session_id
          AND n.run_id=v.run_id
        WHERE v.owner_id=t.owner_id AND v.session_id=t.session_id AND v.kind='regenerate'
          AND n.author_id=t.author_id AND n.anchor<t.anchor AND n.first_seq>t.first_seq)`;
  const params = [...scope(s), id(s.actorId), number(before), id(s.actorId), revision, ms];
  const columns = `SELECT t.run_id,t.anchor,substr(t.question,1,65537) AS question,
    substr(t.answer,1,65537) AS answer,c.revision,c.expires_at`;
  const recent = await q(
    columns + where + " ORDER BY t.anchor DESC LIMIT ?",
    ...params,
    limit,
  );
  recent.reverse();
  let skipped = 0;
  if (includeOpening && recent.length === limit) {
    const [count] = await q("SELECT COUNT(*) AS n" + where, ...params);
    if (Number(count.n) > limit) {
      const [opening] = await q(columns + where + " ORDER BY t.anchor LIMIT 1", ...params);
      recent.unshift(opening);
      skipped = Number(count.n) - recent.length;
    }
  }
  const deliveries = await loadDeliveries(
    q,
    s,
    recent.map((r) => r.run_id),
    now,
  );
  const rows = recent.filter(
    (r, i) =>
      deliveries[i].state.delivery === "complete" &&
      fitsMessage(r.question) &&
      fitsMessage(r.answer),
  );
  return {
    rows: rows.map(reference),
    skipped: skipped + recent.length - rows.length,
    inherited: rows.some((row) => row.revision !== null),
    expiry: rows.flatMap((row) =>
      row.expires_at === null ? [] : [Number(row.expires_at)],
    ),
  };
}

export function createMemoryStore(tx, lock, now) {
  return {
    list(s) {
      return tx(async (q) => {
        const { revision, items } = await snapshot(q, s, now);
        return { revision, items };
      }, true);
    },
    change(s, p) {
      const who = structuredClone(s),
        update = structuredClone(p);
      return tx((q) => change(q, who, update, lock, now));
    },
    check(s, fence) {
      return tx((q) => verify(q, s, fence, now), true);
    },
    branchHistory(s, { before, limit = 96 }) {
      return tx(async (q) => {
        visibility(s, lock);
        if (!number(limit) || limit > 96) fail();
        const { rows } = await history(
          q,
          s,
          { before, limit, revision: -1, ms: 0, includeOpening: false },
          now,
        );
        return rows;
      }, true);
    },
    contextRows(s, { memory, history: readHistory }) {
      return tx(async (q) => {
        visibility(s, lock);
        const saved = memory
          ? await snapshot(q, s, now)
          : { revision: 0, items: [], now: await clock(q, now) };
        const through = await cursor(q, s);
        const prior = readHistory
          ? await history(
              q,
              s,
              {
                before: Number.MAX_SAFE_INTEGER,
                limit: 96,
                includeOpening: true,
                revision: memory ? saved.revision : -1,
                ms: saved.now,
              },
              now,
            )
          : { rows: [], skipped: 0, inherited: false, expiry: [] };
        return { ...prior, ...saved, through };
      }, true);
    },
  };
}
