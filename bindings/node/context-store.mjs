import { hash, randomUUID } from "node:crypto";
import { policy } from "./rust-policy.mjs";
import { checked } from "./runtime-connection.mjs";
import { historyLimits } from "./protocol.generated.mjs";
import { interruptible } from "./host-callback.mjs";
const integer = n => n === undefined || Number.isSafeInteger(n) ? n : null;
// SQLite belongs to the caller. A savepoint nests inside a host transaction.
// No asynchronous host callback runs while this module holds a savepoint.
export function openContextStore(db, { contexts, createSessionContext, scopeOf, id, validateSummary, normalizeTurn, entries }) {
    const { schema, queries } = checked("contextSql");
    db.exec(schema);
    const sql = Object.create(null);
    for (const [name, query] of Object.entries(queries))
        sql[name] = db.prepare(query);
    function atomic(fn) {
        db.exec("SAVEPOINT ak_context");
        try {
            const result = fn();
            db.exec("RELEASE ak_context");
            return result;
        }
        catch (error) {
            try {
                db.exec("ROLLBACK TO ak_context; RELEASE ak_context");
            }
            catch (cleanup) {
                // SQLite can already have rolled back the entire transaction, e.g.
                // RAISE(ROLLBACK). Preserve the initiating error for the caller.
                if (!/no such savepoint/.test(cleanup.message))
                    throw new AggregateError([error, cleanup], "Context rollback failed", { cause: error });
            }
            throw error;
        }
    }
    // The write stamp catches ABA after a rollback. Unversioned v1 rows
    // instead bind their complete opaque payload, hashed only on the host.
    const lookup = key => sql.lookup.get(key, key);
    const marker = row => row && JSON.stringify([Number(row.revision), row.stamp,
        row.payload === null ? null : hash("sha256", row.payload)]);
    function read(scope, mode, expected, options = {}, state) {
        const key = JSON.stringify(scopeOf(scope));
        const row = lookup(key), origin = marker(row);
        const legacy = row?.payload != null && createSessionContext(scope, JSON.parse(row.payload));
        const header = checked("contextStore", {
            mode, revision: row && Number(row.revision), expected: integer(expected),
            total: legacy ? contexts.get(legacy).ordered.length : row ? Number(row.total) : 0,
            stamped: !!row?.stamp, legacy: !!legacy, size: state?.ordered.length,
            matches: state?.origin && state.origin === origin, count: integer(options.count),
            before: integer(options.before ?? undefined),
        }, Error);
        const memories = legacy ? JSON.stringify(entries(contexts.get(legacy).memories)) : row?.memories ?? "[]";
        return { ...header, key, origin, legacy, stamp: row?.stamp, memories };
    }
    function window(scope, row, start = row.start, end = row.end, memory = false) {
        const turns = row.legacy ? contexts.get(row.legacy).ordered.slice(start, end) : [];
        for (let i = start; !row.legacy && i < end; i += 128) {
            const stop = Math.min(end, i + 128);
            const page = sql.range.get(row.key, i, stop);
            if (Number(page.n) !== stop - i)
                throw Error("Incomplete context history");
            const items = JSON.parse("[" + page.items + "]");
            if (items.length !== stop - i)
                throw Error("Invalid context history");
            turns.push(...items);
        }
        return createSessionContext(scope, {
            version: 1, scope, turns, memories: memory ? JSON.parse(row.memories) : [],
        });
    }
    function load(scope) {
        return atomic(() => {
            const row = read(scope, "load");
            if (!row.revision)
                return;
            const context = row.legacy || window(scope, row, 0, row.total, true);
            contexts.get(context).origin = row.origin;
            return { context, revision: row.revision };
        });
    }
    function loadPage(scope, { before, limit: count = 64, expectedRevision } = {}) {
        return atomic(() => {
            const row = read(scope, "page", expectedRevision, { count, before });
            if (!row.revision)
                return;
            return {
                revision: row.revision, totalTurns: row.total, nextBefore: row.start || undefined,
                turns: window(scope, row).snapshot().turns,
            };
        });
    }
    function persist(row, ordered, memories, base = 0) {
        const { start, total, revision, range } = row.write;
        if (range)
            throw RangeError(range);
        if (row.reset) {
            sql.clear.run(row.key);
            sql.invalidate.run(row.key);
        }
        for (let i = start; i < total; i++) {
            const turn = ordered[i - base];
            sql.insert.run(row.key, i, JSON.stringify(turn.id), JSON.stringify(turn));
        }
        const stamp = randomUUID();
        sql.write.run(row.key, revision, stamp, total, memories);
        if (row.legacy)
            sql.removeLegacy.run(row.key);
        return { revision, origin: marker({ revision, stamp, payload: null }) };
    }
    function save(context, expectedRevision = 0) {
        const state = contexts.get(context);
        if (!state)
            throw new TypeError("Invalid session context");
        const next = atomic(() => {
            const row = read(context.scope, "save", expectedRevision, {}, state);
            return persist(row, state.ordered, JSON.stringify(entries(state.memories)));
        });
        state.origin = next.origin;
        return next.revision;
    }
    function append(scope, turn, expectedRevision = 0) {
        const identity = scopeOf(scope), value = normalizeTurn(turn);
        return atomic(() => {
            const row = read(identity, "append", expectedRevision);
            if (row.legacy) {
                if (!row.legacy.append(value))
                    return row.revision;
                return persist(row, contexts.get(row.legacy).ordered, row.memories).revision;
            }
            const previous = sql.byId.get(row.key, JSON.stringify(value.id));
            if (!previous)
                return persist(row, [value], row.memories, row.total).revision;
            if (previous.payload !== JSON.stringify(value))
                throw Error("Turn identity conflict");
            return row.revision;
        });
    }
    function check(row) {
        if (marker(lookup(row.key)) !== row.origin)
            throw Error("Context revision conflict");
    }
    async function summarize(scope, row, config, end, maxBytes, signal) {
        const signature = JSON.stringify([config.key, maxBytes]);
        const batch = policy().context_summary_batch;
        const cache = row.stamp && sql.cached.get(row.key, signature);
        let through = 0, previous;
        const at = Number(cache?.through);
        if (cache && (!Number.isSafeInteger(at) || at < 1 || at > 0xffffffff))
            throw RangeError("Invalid checkpoint");
        if (cache && batch(at, end) >= 0) {
            through = at;
            previous = validateSummary(JSON.parse(cache.payload), maxBytes);
        }
        while (through < end) {
            signal?.throwIfAborted();
            const next = through + batch(through, end);
            const slice = atomic(() => {
                check(row);
                return contexts.get(window(scope, row, through, next)).ordered;
            });
            const value = await interruptible(signal, () => config.summarize({ previous, turns: slice, maxBytes, signal }));
            signal?.throwIfAborted();
            previous = validateSummary(value, maxBytes);
            atomic(() => {
                check(row);
                if (row.stamp)
                    sql.checkpoint.run(row.key, signature, next, JSON.stringify(previous));
            });
            through = next;
        }
        return previous;
    }
    async function prepare(scope, spec, options = {}) {
        options.signal?.throwIfAborted();
        const identity = scopeOf(scope);
        const config = options.incrementalSummary === undefined ? undefined : { ...options.incrementalSummary };
        if (options.summarize !== undefined ||
            (config !== undefined && typeof config.summarize !== "function"))
            throw new TypeError("Store preparation requires incrementalSummary");
        if (config)
            id(config.key);
        const count = options.maxMessages ?? historyLimits.maxMessages;
        const row = atomic(() => {
            const row = read(identity, "prepare", options.expectedRevision, { count });
            if (!row.revision)
                return;
            row.context = window(identity, row, row.start, row.total, true);
            return row;
        });
        if (!row)
            return;
        const prefix = config && ((...args) => summarize(identity, row, config, ...args));
        const result = await contexts.get(row.context).prepareWindow(spec, options, row.start, prefix);
        options.signal?.throwIfAborted();
        check(row);
        return result;
    }
    return Object.freeze({ load, loadPage, save, append, prepare });
}
//# sourceMappingURL=context-store.mjs.map