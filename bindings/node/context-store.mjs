import { hash, randomUUID } from "node:crypto";
import { policy } from "./rust-policy.mjs";
import { historyLimits } from "./protocol.generated.mjs";
import { interruptible } from "./host-callback.mjs";

const MAX_TURNS = 0xffffffff;
const conflict = () => {
  throw Error("Context revision conflict");
};

// SQLite belongs to the caller. A savepoint nests inside a host transaction.
// No asynchronous host callback runs while this module holds a savepoint.
export function openContextStore(
  db,
  { contexts, createSessionContext, scopeOf, limit, id, validateSummary },
) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_context_v1 (
      scope TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_context_v2 (
      scope TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL, stamp TEXT NOT NULL,
      total INTEGER NOT NULL, memories TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_context_turn_v2 (
      scope TEXT NOT NULL, ordinal INTEGER NOT NULL, turn_id TEXT NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY(scope, ordinal), UNIQUE(scope, turn_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS agent_context_summary_v2 (
      scope TEXT PRIMARY KEY NOT NULL, signature TEXT NOT NULL, through INTEGER NOT NULL, payload TEXT NOT NULL
    );
  `);
  const query = (sql) => db.prepare(sql);
  const header = query("SELECT * FROM agent_context_v2 WHERE scope=?");
  const legacy = query("SELECT * FROM agent_context_v1 WHERE scope=?");
  const removeLegacy = query("DELETE FROM agent_context_v1 WHERE scope=?");
  // Group only a bounded range. This preserves the original get/run database
  // interface and avoids allocating a driver object per turn on a full load.
  const range = query(`SELECT count(*) AS n, group_concat(payload) AS items FROM (
    SELECT payload FROM agent_context_turn_v2
    WHERE scope=? AND ordinal>=? AND ordinal<? ORDER BY ordinal
  )`);
  const byId = query("SELECT payload FROM agent_context_turn_v2 WHERE scope=? AND turn_id=?");
  const insert = query("INSERT INTO agent_context_turn_v2 VALUES(?,?,?,?)");
  const clear = query("DELETE FROM agent_context_turn_v2 WHERE scope=?");
  const invalidate = query("DELETE FROM agent_context_summary_v2 WHERE scope=?");
  const cached = query("SELECT * FROM agent_context_summary_v2 WHERE scope=? AND signature=?");
  const checkpoint = query("INSERT OR REPLACE INTO agent_context_summary_v2 VALUES(?,?,?,?)");
  const write = query(`INSERT INTO agent_context_v2 VALUES(?,?,?,?,?)
    ON CONFLICT(scope) DO UPDATE SET revision=excluded.revision, stamp=excluded.stamp,
    total=excluded.total, memories=excluded.memories`);

  function atomic(fn) {
    db.exec("SAVEPOINT ak_context");
    try {
      const result = fn();
      db.exec("RELEASE ak_context");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK TO ak_context; RELEASE ak_context");
      } catch (cleanup) {
        // SQLite can already have rolled back the entire transaction, e.g.
        // RAISE(ROLLBACK). Preserve the initiating error for the caller.
        if (!/no such savepoint/.test(cleanup.message))
          throw new AggregateError([error, cleanup], "Context rollback failed", { cause: error });
      }
      throw error;
    }
  }

  function encodeMemories(memories) {
    return JSON.stringify(Array.from(memories, ([key, text]) => ({ key, text })));
  }

  function read(scope, expected) {
    const key = JSON.stringify(scopeOf(scope));
    const row = header.get(key) ?? legacy.get(key);
    const revision = row
      ? limit(Number(row.revision), 1, Number.MAX_SAFE_INTEGER, "context revision")
      : 0;
    if (
      expected !== undefined &&
      revision !== limit(expected, 0, Number.MAX_SAFE_INTEGER, "expectedRevision")
    )
      conflict();
    if (!row) return { key, revision, total: 0, memories: "[]" };
    if (row.payload !== undefined) {
      const context = createSessionContext(scope, JSON.parse(row.payload));
      const { ordered, memories } = contexts.get(context);
      return {
        key,
        revision,
        total: ordered.length,
        old: context,
        fingerprint: hash("sha256", row.payload),
        memories: encodeMemories(memories),
      };
    }
    const total = limit(Number(row.total), 0, MAX_TURNS, "turn count");
    return { key, revision, total, stamp: row.stamp, memories: row.memories };
  }

  function turns(row, start, end) {
    if (row.old) return contexts.get(row.old).ordered.slice(start, end);
    const result = [];
    for (let first = start; first < end; first += 128) {
      const stop = Math.min(end, first + 128);
      const page = range.get(row.key, first, stop);
      if (Number(page.n) !== stop - first) throw Error("Incomplete context history");
      const items = JSON.parse("[" + page.items + "]");
      if (items.length !== stop - first) throw Error("Invalid context history");
      result.push(...items);
    }
    return result;
  }

  function window(scope, row, start, end = row.total, memories = false) {
    return createSessionContext(scope, {
      version: 1,
      scope,
      turns: turns(row, start, end),
      memories: memories ? JSON.parse(row.memories) : [],
    });
  }

  function load(scope) {
    return atomic(() => {
      const row = read(scope);
      if (!row.revision) return;
      const context = row.old ?? window(scope, row, 0, row.total, true);
      contexts.get(context).origin = {
        revision: row.revision,
        stamp: row.stamp,
        fingerprint: row.fingerprint,
      };
      return { context, revision: row.revision };
    });
  }

  function loadPage(scope, { before, limit: count = 64, expectedRevision } = {}) {
    limit(count, 1, 256, "page limit");
    return atomic(() => {
      const row = read(scope, expectedRevision);
      if (!row.revision) return;
      const end = limit(before ?? row.total, 0, row.total, "before");
      const start = Math.max(0, end - count);
      return {
        revision: row.revision,
        totalTurns: row.total,
        nextBefore: start || undefined,
        turns: window(scope, row, start, end).snapshot().turns,
      };
    });
  }

  function persist(row, ordered, start, memories, base = 0) {
    const total = limit(base + ordered.length, 0, MAX_TURNS, "turn count");
    const revision = limit(row.revision + 1, 1, Number.MAX_SAFE_INTEGER, "context revision");
    for (let i = start; i < ordered.length; i++) {
      const turn = ordered[i];
      insert.run(row.key, base + i, JSON.stringify(turn.id), JSON.stringify(turn));
    }
    const stamp = randomUUID();
    write.run(row.key, revision, stamp, total, memories);
    if (row.old) removeLegacy.run(row.key);
    return { revision, stamp };
  }

  function save(context, expectedRevision = 0) {
    if (!contexts.has(context)) throw new TypeError("Invalid session context");
    const state = contexts.get(context);
    const { ordered, memories, origin } = state;
    const next = atomic(() => {
      const row = read(context.scope, expectedRevision);
      // Provenance travels with the context, even across connections. After
      // an outer rollback a peer can reuse one or more numeric revisions.
      // Neither a stale suffix nor a full replacement may overwrite that peer.
      if (
        row.revision &&
        origin &&
        (origin.revision !== row.revision ||
          origin.stamp !== row.stamp ||
          origin.fingerprint !== row.fingerprint)
      )
        conflict();
      const continuing = row.stamp && origin?.stamp === row.stamp;
      if (row.stamp && !continuing) {
        clear.run(row.key);
        invalidate.run(row.key);
      }
      const encoded = encodeMemories(memories);
      return persist(row, ordered, continuing ? row.total : 0, encoded);
    });
    state.origin = next;
    return next.revision;
  }

  function append(scope, turn, expectedRevision = 0) {
    const context = createSessionContext(scope);
    context.append(turn);
    const { ordered } = contexts.get(context);
    return atomic(() => {
      const row = read(context.scope, expectedRevision);
      if (row.old) {
        if (!row.old.append(ordered[0])) return row.revision;
        return persist(row, contexts.get(row.old).ordered, 0, row.memories).revision;
      }
      const previous = byId.get(row.key, JSON.stringify(ordered[0].id));
      if (previous) {
        if (previous.payload !== JSON.stringify(ordered[0])) throw Error("Turn identity conflict");
        return row.revision;
      }
      return persist(row, ordered, 0, row.memories, row.total).revision;
    });
  }

  function check(row) {
    const current = header.get(row.key) ?? legacy.get(row.key);
    if (current?.stamp !== row.stamp || Number(current?.revision) !== row.revision) conflict();
    if (row.old && hash("sha256", current.payload) !== row.fingerprint) conflict();
  }

  async function summarize(scope, row, config, end, maxBytes, signal) {
    const signature = JSON.stringify([config.key, maxBytes]);
    const batch = policy().context_summary_batch;
    const cache = row.stamp && cached.get(row.key, signature);
    let through = 0,
      previous;
    if (cache && batch(limit(Number(cache.through), 1, MAX_TURNS, "checkpoint"), end) >= 0) {
      through = Number(cache.through);
      previous = validateSummary(JSON.parse(cache.payload), maxBytes);
    }
    while (through < end) {
      signal?.throwIfAborted();
      const next = through + batch(through, end);
      const slice = atomic(() => {
        check(row);
        return contexts.get(window(scope, row, through, next)).ordered;
      });
      const value = await interruptible(signal, () =>
        config.summarize({ previous, turns: slice, maxBytes, signal }),
      );
      signal?.throwIfAborted();
      previous = validateSummary(value, maxBytes);
      atomic(() => {
        check(row);
        if (row.stamp) checkpoint.run(row.key, signature, next, JSON.stringify(previous));
      });
      through = next;
    }
    return previous;
  }

  async function prepare(scope, spec, options = {}) {
    options.signal?.throwIfAborted();
    const identity = scopeOf(scope);
    const config =
      options.incrementalSummary === undefined ? undefined : { ...options.incrementalSummary };
    if (
      options.summarize !== undefined ||
      (config !== undefined && typeof config.summarize !== "function")
    )
      throw new TypeError("Store preparation requires incrementalSummary");
    if (config) id(config.key);
    const max = historyLimits.maxMessages;
    const count = policy().context_tail(limit(options.maxMessages ?? max, 0, max, "maxMessages"));
    const page = atomic(() => {
      const row = read(identity, options.expectedRevision);
      if (!row.revision) return;
      const start = Math.max(0, row.total - count);
      return { row, start, context: window(identity, row, start, row.total, true) };
    });
    if (!page) return;
    const { row, start, context } = page;
    const result = await contexts
      .get(context)
      .prepareWindow(
        spec,
        options,
        start,
        config && ((...args) => summarize(identity, row, config, ...args)),
      );
    options.signal?.throwIfAborted();
    check(row);
    return result;
  }

  return Object.freeze({ load, loadPage, save, append, prepare });
}
