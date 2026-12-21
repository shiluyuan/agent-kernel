import { contextRows, excerpts, fitTokens } from "./long-context.mjs";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { recallRanker, skipSavedMemories } from "./recall.mjs";

function fail(code = "INVALID") {
  throw Object.assign(Error(code), { code });
}
function valid(value, max) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.includes("\0") ||
    !value.isWellFormed() ||
    value.length > max
  )
    fail();
  return value;
}
const cut = (text, n) => text.slice(0, n).replace(/[\ud800-\udbff]$/u, "");
const done = new Set(["succeeded", "interrupted", "failed", "cancelled"]);

// One private database per trusted user / workspace / agent / model binding.
// Exclusive ownership is essential: only the new owner may interrupt a lost run.
export function openSingleAgent({ filename, identity, createSessionContext }) {
  const owner = valid(identity, 1024);
  if (typeof createSessionContext !== "function") fail();
  const db = new DatabaseSync(valid(filename, 4096));
  const sql = (s) => db.prepare(s);
  const tx = (fn) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const meta = () =>
    sql(
      "SELECT current AS sessionId,revision FROM single_owner WHERE id=1",
    ).get();
  const running = () =>
    sql("SELECT id,request FROM single_turn WHERE status='running'").get();
  function create(title) {
    const id = randomUUID();
    sql("INSERT INTO single_session(id,title) VALUES(?,?)").run(id, title);
    return id;
  }
  try {
    db.exec(`PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS single_retry(id INTEGER PRIMARY KEY CHECK(id=1),deadline INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS single_owner(id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL,current TEXT NOT NULL,revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS single_session(n INTEGER PRIMARY KEY,id TEXT UNIQUE,title TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS single_turn(n INTEGER PRIMARY KEY,id TEXT UNIQUE,session TEXT NOT NULL,request TEXT UNIQUE,input TEXT NOT NULL,answer TEXT,status TEXT NOT NULL,at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS single_history ON single_turn(session,n);
      CREATE UNIQUE INDEX IF NOT EXISTS single_active ON single_turn(status) WHERE status='running';
      CREATE TABLE IF NOT EXISTS single_note(id TEXT PRIMARY KEY,content TEXT NOT NULL,createdAt TEXT NOT NULL);`);
    tx(() => {
      const row = sql("SELECT owner FROM single_owner").get();
      if (row && row.owner !== owner) fail("WRONG_OWNER");
      if (!row)
        sql("INSERT INTO single_owner VALUES(1,?,?,0)").run(
          owner,
          create("新会话"),
        );
      if (running()) {
        db.exec(
          "UPDATE single_turn SET status='interrupted' WHERE status='running'; UPDATE single_owner SET revision=revision+1",
        );
      }
    });
  } catch (error) {
    db.close();
    throw error;
  }
  function check({ sessionId, revision }) {
    const current = meta();
    if (sessionId !== current.sessionId || revision !== current.revision)
      fail("STALE");
    if (running()) fail("BUSY");
  }
  function bump(sessionId) {
    sql("UPDATE single_owner SET revision=revision+1,current=?").run(sessionId);
  }
  function notes() {
    return sql("SELECT * FROM single_note ORDER BY createdAt DESC,id").all();
  }
  function history(sessionId, limit = 60) {
    return sql(
      "SELECT id,input,answer,status,at FROM single_turn WHERE session=? ORDER BY n DESC LIMIT ?",
    )
      .all(sessionId, limit)
      .reverse();
  }
  function page(scope, before, limit = 60) {
    const state = meta();
    if (
      scope.sessionId !== state.sessionId ||
      scope.revision !== state.revision
    )
      fail("STALE");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail("LIMIT");
    const cursor =
      before === undefined
        ? Number.MAX_SAFE_INTEGER
        : sql("SELECT n FROM single_turn WHERE session=? AND id=?").get(
            scope.sessionId,
            valid(before, 64),
          )?.n;
    if (!cursor) fail("NOT_FOUND");
    const rows = sql(
      "SELECT id,input,answer,status,at FROM single_turn WHERE session=? AND n<? ORDER BY n DESC LIMIT ?",
    ).all(scope.sessionId, cursor, limit + 1);
    const turns = rows.slice(0, limit).reverse();
    return { turns, before: rows.length > limit ? turns[0].id : null };
  }
  function deferUntil(deadline) {
    if (!Number.isSafeInteger(deadline) || deadline < 0) fail();
    sql(
      "INSERT INTO single_retry VALUES(1,?) ON CONFLICT(id) DO UPDATE SET deadline=max(deadline,excluded.deadline)",
    ).run(deadline);
  }
  function retryAt() {
    const deadline = sql("SELECT deadline FROM single_retry WHERE id=1").get()
      ?.deadline;
    return deadline > Date.now() ? deadline : null;
  }
  function snapshot() {
    const scope = meta();
    return {
      ...scope,
      sessions: sql(
        "SELECT id,title FROM single_session ORDER BY n DESC",
      ).all(),
      memories: notes(),
      turns: history(scope.sessionId),
      retryAt: retryAt(),
      activeRequest: running()?.request ?? null,
    };
  }
  function change(scope, action) {
    return tx(() => {
      check(scope);
      let current = scope.sessionId;
      switch (action?.type) {
        case "new":
          current = create("新会话");
          break;
        case "switch": {
          if (
            !sql("SELECT id FROM single_session WHERE id=?").get(
              valid(action.id, 64),
            )
          )
            fail("NOT_FOUND");
          current = action.id;
          break;
        }
        case "fork": {
          const anchor = sql(
            "SELECT n,input,status FROM single_turn WHERE session=? AND id=?",
          ).get(current, valid(action.id, 64));
          if (!anchor) fail("NOT_FOUND");
          if (!["before", "after"].includes(action.position)) fail();
          if (action.position === "after" && anchor.status !== "succeeded")
            fail();
          current = create("分支 · " + cut(anchor.input, 24));
          // Copy complete public turns only. Never clone request IDs, private
          // engine session handles or an interrupted answer into a new branch.
          sql(`INSERT INTO single_turn(id,session,input,answer,status,at)
          SELECT lower(hex(randomblob(16))),?,input,answer,status,at FROM single_turn
          WHERE session=? AND n<=? AND status='succeeded' ORDER BY n`).run(
            current,
            scope.sessionId,
            anchor.n - (action.position === "before" ? 1 : 0),
          );
          break;
        }
        case "remember": {
          const key = valid(action.id, 48).trim(),
            content = valid(action.content, 512).trim();
          if (
            !sql("SELECT 1 FROM single_note WHERE id=?").get(key) &&
            notes().length >= 32
          )
            fail("LIMIT");
          sql("INSERT OR REPLACE INTO single_note VALUES(?,?,?)").run(
            key,
            content,
            new Date().toISOString(),
          );
          break;
        }
        case "forget":
          if (
            !sql("DELETE FROM single_note WHERE id=?").run(valid(action.id, 48))
              .changes
          )
            fail("NOT_FOUND");
          break;
        default:
          fail();
      }
      bump(current);
      return snapshot();
    });
  }
  function begin(scope, request, input) {
    valid(request, 128);
    valid(input, 4000);
    return tx(() => {
      const prior = sql(
        "SELECT id,session,input FROM single_turn WHERE request=?",
      ).get(request);
      if (prior) {
        if (prior.session !== scope.sessionId || prior.input !== input)
          fail("CONFLICT");
        return { id: prior.id, created: false };
      }
      check(scope);
      if (retryAt()) fail("COOLDOWN");
      const id = randomUUID();
      sql(
        "UPDATE single_session SET title=? WHERE id=? AND NOT EXISTS(SELECT 1 FROM single_turn WHERE session=?)",
      ).run(cut(input, 28), scope.sessionId, scope.sessionId);
      sql(
        "INSERT INTO single_turn(id,session,request,input,status,at) VALUES(?,?,?,?,'running',?)",
      ).run(id, scope.sessionId, request, input, new Date().toISOString());
      bump(scope.sessionId);
      return { id, created: true };
    });
  }
  function finish(id, status, answer) {
    if (!done.has(status)) fail();
    if (status === "succeeded") valid(answer, 1048576);
    tx(() => {
      if (
        !sql(
          "UPDATE single_turn SET status=?,answer=? WHERE id=? AND status='running'",
        ).run(status, status === "succeeded" ? answer : null, valid(id, 64))
          .changes
      )
        fail("STALE");
      bump(meta().sessionId);
    });
  }
  async function prepare(id, spec, options = {}) {
    const { sessionId } = meta();
    const turn = sql(
      "SELECT input FROM single_turn WHERE id=? AND session=? AND status='running'",
    ).get(valid(id, 64), sessionId);
    if (
      !turn ||
      spec.sessionId !== sessionId ||
      spec.runId !== id ||
      spec.input !== turn.input
    )
      fail("STALE");
    const { workspaceRef, policyRef, agentRef, botRef } = spec;
    const context = createSessionContext({
      tenantId: "local",
      subjectId: "owner",
      sessionId,
      workspaceRef,
      policyRef,
      agentRef,
      botRef,
    });
    const rank = recallRanker(turn.input, 8);
    if (!skipSavedMemories(turn.input)) rank.add(notes());
    const selected = rank.finish().memories;
    for (const { id, content } of selected) context.remember(id, content);
    const { rows: prior, skipped } = contextRows(sql, sessionId);
    const { tokenBudget, ...limits } = options;
    for (const row of prior)
      context.append({
        id: row.id,
        user: row.input,
        assistant: cut(row.answer, 65536),
      });
    const prepared = await context.prepare(spec, {
      maxBytes: 65536,
      maxMessages: 48,
      summarize: excerpts,
      ...limits,
      memoryKeys: selected.map((n) => n.id),
    });
    if (running()?.id !== id) fail("STALE");
    const result = fitTokens(prepared, tokenBudget, skipped);
    limits.signal?.throwIfAborted();
    if (running()?.id !== id) fail("STALE");
    return result;
  }
  return {
    snapshot,
    page,
    change,
    begin,
    prepare,
    finish,
    deferUntil,
    close: () => db.close(),
  };
}
