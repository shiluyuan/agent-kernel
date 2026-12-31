import { fail, number } from "./store-values.mjs";
import { decide } from "../rust-policy.mjs";
// Cache only SQL shapes, never values, statements or connections.
const dialects = [new Map(), new Map()];
export function queries(query, pg = false) {
    const cache = dialects[+pg];
    const plan = (op, facts) => decide("storage", op, { ...facts, pg });
    function all(key, ...args) {
        const count = args.length, id = key + "/" + count;
        let sql = cache.get(id);
        if (!sql) {
            sql = plan("query", { key, count });
            if (cache.size >= 512)
                cache.clear();
            if (count <= 256)
                cache.set(id, sql);
        }
        return query(sql, ...args);
    }
    const one = async (...args) => (await all(...args))[0];
    const required = async (...args) => await one(...args) ?? fail("NOT_FOUND");
    const now = async () => number(Number((await one("clock.ms")).ms));
    async function batch(key, rows, bind) {
        for (let start = 0; start < rows.length; start += 250)
            await all(key, ...rows.slice(start, start + 250).flatMap(bind));
    }
    // Both history and rebuild consume a contiguous prefix of the same snapshot.
    async function events(ids, after, latest, limit) {
        if (after > latest)
            fail("BAD_CURSOR");
        const size = Math.min(latest - after, limit);
        if (!size)
            return [];
        const rows = await all("event.history", ...ids, after, size);
        if (rows.length !== size)
            fail("GAP");
        return rows.map(({ seq, payload }) => {
            if (Number(seq) !== ++after)
                fail("GAP");
            return { ...JSON.parse(payload), sequence: after };
        });
    }
    return Object.assign(query, { plan, all, run: all, one, required, now, batch, events });
}
async function migrate(q, setup) {
    if (setup.lock)
        await q(setup.lock);
    const catalog = await q(setup.catalog);
    for (const sql of q.plan("migrate", { catalog }))
        await q(sql);
}
// SQLite's synchronous busy handler must not spin while the current writer is
// awaiting a JS microtask on the same thread. Never run user callbacks here.
let sqliteTail = Promise.resolve();
function serialized(task) {
    const pending = sqliteTail.then(task);
    sqliteTail = pending.catch(() => { });
    return pending;
}
async function execute(q, setup, work, readOnly) {
    await q(readOnly ? setup.read : setup.write);
    const result = await work(q);
    await q("COMMIT");
    return result;
}
export async function sqlite(filename) {
    const { DatabaseSync } = await import("node:sqlite");
    return serialized(async () => {
        const setup = decide("storage", "setup", {});
        const db = new DatabaseSync(filename);
        const q = queries((sql, ...params) => db.prepare(sql).all(...params));
        try {
            db.exec(setup.init);
            await execute(q, setup, q => migrate(q, setup));
        }
        catch (error) {
            db.close();
            throw error;
        }
        return {
            transaction: (work, readOnly) => serialized(async () => {
                try {
                    return await execute(q, setup, work, readOnly);
                }
                catch (error) {
                    if (db.isTransaction)
                        db.exec("ROLLBACK");
                    throw error;
                }
            }),
            close: () => serialized(() => db.close()),
        };
    });
}
export async function postgres(pool) {
    const setup = decide("storage", "setup", { pg: true });
    // The application owns the pool. Discard a client only if rollback fails.
    const transaction = async (work, readOnly) => {
        const client = await pool.connect();
        let discard;
        try {
            const q = queries(async (sql, ...params) => (await client.query(sql, params)).rows, true);
            return await execute(q, setup, work, readOnly);
        }
        catch (error) {
            try {
                await client.query("ROLLBACK");
            }
            catch (failure) {
                discard = failure;
            }
            throw error;
        }
        finally {
            client.release(discard);
        }
    };
    await transaction(q => migrate(q, setup));
    return { transaction, close: async () => { } };
}
//# sourceMappingURL=store-sql.mjs.map