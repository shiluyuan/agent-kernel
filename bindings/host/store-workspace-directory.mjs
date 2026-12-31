import { actor, digest, fail, id, number } from "./store-values.mjs";
import { tick } from "./store-workspace-index.mjs";
export function limit(value, standard, max = 100) {
    if (value === undefined)
        return standard;
    if (!number(value) || value > max)
        fail();
    return value;
}
export function encode(tag, ...parts) {
    return Buffer.from(JSON.stringify([tag, ...parts])).toString("base64url");
}
export function decode(tag, cursor) {
    try {
        if (typeof cursor === "string" && cursor.length <= 8192 && /^[\w-]+$/.test(cursor)) {
            const [signature, ...parts] = JSON.parse(Buffer.from(cursor, "base64url").toString());
            if (signature === tag)
                return parts;
        }
    }
    catch { }
    fail("BAD_CURSOR");
}
export function search(value) {
    if (value === undefined || value === "")
        return "%";
    return "%" + id(value).trim().toLowerCase().replace(/[!_%]/g, "!$&") + "%";
}
// Resolved by the trusted Host, never part of client options. One bound
// JSON array also handles workspaces beyond the database parameter limit.
export function visibility(scope) {
    if (scope.visibleSessionIds === undefined)
        return [];
    if (!Array.isArray(scope.visibleSessionIds))
        fail();
    const ids = [...new Set(scope.visibleSessionIds.map((x) => id(x)))].sort();
    if (scope.sessionId !== undefined && !ids.includes(id(scope.sessionId)))
        fail("DENIED");
    return [JSON.stringify(ids)];
}
// An async query may not re-read mutable identity or grant fields after the
// visibility check. The ACL is already a serialized copy of the permitted IDs.
export function readScope({ ownerId, actorId, sessionId, visibleSessionIds }) {
    const acl = visibility({ sessionId, visibleSessionIds });
    return { ownerId, actorId, sessionId, acl };
}
// directory.columns is a public whitelist. Never expose the page token or
// the private lease. SQLite returns integer flags, PostgreSQL uses booleans.
function session({ page_key, active_lease, starred, archived, unread, pending, ...view }) {
    const active = active_lease ? { runId: JSON.parse(active_lease).runId } : null;
    return { ...view, active, starred: !!starred, archived: !!archived, unread: !!unread, pending: !!pending };
}
function flag(value) {
    if (value === undefined)
        return null;
    if (typeof value !== "boolean")
        fail();
    return value;
}
async function page(q, scope, o, changes) {
    const { acl } = scope;
    const who = actor(scope);
    const pattern = search(o.query);
    const plan = q.plan("listing", {
        restricted: !!acl.length, changes, cursor: o.cursor != null,
        filters: [o.starred, o.archived, o.unread, o.running, o.pending].map(flag),
        grouped: o.groupId === undefined ? null : o.groupId !== null, search: pattern !== "%",
    });
    const [version] = await q(plan.revision, who[0], ...acl, ...who, ...acl, ...who);
    const rev = Number(version.n ?? 0);
    const params = o.groupId == null ? [] : [id(o.groupId)];
    if (pattern !== "%")
        params.push(pattern, pattern);
    const tag = digest(["directory", who, plan.filter, params, rev, acl]);
    const base = [who[1], who[0], ...acl], args = [...base, ...params];
    const size = limit(o.limit, 50, 250);
    let candidates = [];
    if (changes) {
        if (number(o.after) > rev)
            fail("BAD_CURSOR");
        args.push(o.after, o.after);
        if (plan.removed)
            candidates = await q(plan.removed, ...base, o.after, o.after);
    }
    else if (plan.edge) {
        const [pageKey] = decode(tag, o.cursor);
        const [edge] = await q(plan.edge, ...base, id(pageKey));
        if (!edge)
            fail("BAD_CURSOR");
        args.push(edge.activity_at, edge.activity_at, edge.session_id);
    }
    const rows = await q(plan.page, ...args, changes ? 1001 : size + 1);
    const metadata = { groups: (await q.all("groups.list", ...who)).map(row => ({ ...row })), revision: rev };
    if (changes) {
        if (rows.length > 1000 || candidates.length > 1000)
            fail("BAD_CURSOR");
        const ids = new Set(rows.map(r => r.sessionId));
        const removed = candidates.map(r => r.session_id).filter(s => !ids.has(s));
        return { ...metadata, items: rows.map(session), removed };
    }
    const items = rows.slice(0, size).map(session);
    const nextCursor = rows.length > size ? encode(tag, rows[size - 1].page_key) : null;
    return { ...metadata, items, nextCursor };
}
export function createDirectory(tx, read) {
    // All view mutations take only the owner's clock lock. markRead deliberately
    // does not advance the view's edit revision, so browsing cannot clobber edits.
    async function edit(scope, o, mark) {
        const who = actor(scope), sessionId = id(scope.sessionId);
        const one = async (q) => session(await q.required("directory.one", who[1], who[0], sessionId));
        await read(scope, one);
        return tx(async (q) => {
            const changed = await tick(q, who[0]);
            const current = await one(q);
            if (mark) {
                const through = number(o.through);
                if (through > current.cursor)
                    fail("BAD_CURSOR");
                if (through <= current.readThrough)
                    return current;
                await q.run("directory.mark", ...who, sessionId, through, changed);
            }
            else {
                if (number(o.revision) !== current.revision)
                    fail("CONFLICT");
                const { starred, archived, title, groupId } = o;
                const mask = [starred, archived, groupId, title].map(v => v !== undefined);
                const sql = q.plan("edit", { mask });
                if (!sql)
                    fail();
                const args = [starred, archived].map(flag).filter(v => v !== null).map(Number);
                if (groupId !== undefined) {
                    if (groupId !== null)
                        await q.required("groups.exists", ...who, id(groupId));
                    args.push(groupId);
                }
                if (title !== undefined)
                    args.push(title === null ? null : id(title).trim());
                await q.run("directory.create", ...who, sessionId, changed);
                await q(sql, changed, ...args, ...who, sessionId);
            }
            return one(q);
        });
    }
    return {
        listSessions: (s, o = {}) => read(s, (q, scope) => page(q, scope, o, false)),
        readDirectoryChanges: (s, o) => read(s, (q, scope) => page(q, scope, o, true)),
        updateSessionView: (scope, o) => edit(scope, o, false),
        markRead: (scope, o) => edit(scope, o, true),
        async updateGroup(scope, o) {
            const who = actor(scope), groupId = id(o.groupId);
            const expected = number(o.revision);
            const remove = flag(o.remove) ?? false;
            const hasChanges = o.name !== undefined || o.position !== undefined;
            if (remove === hasChanges)
                fail();
            return tx(async (q) => {
                const changed = await tick(q, who[0]);
                const current = await q.one("groups.read", ...who, groupId);
                if (Number(current?.revision ?? 0) !== expected)
                    fail("CONFLICT");
                if (current?.name === null || (!current && remove))
                    fail("NOT_FOUND");
                const { name: title = current?.name, position: index = Number(current?.position ?? 0) } = o;
                const name = remove ? null : id(title).trim();
                const position = number(index);
                const revision = expected + 1;
                await q.run("groups.upsert", ...who, groupId, name, position, revision, changed);
                if (remove)
                    await q.run("groups.detach", changed, ...who, groupId);
                return { groupId, name, position, revision };
            });
        },
    };
}
//# sourceMappingURL=store-workspace-directory.mjs.map