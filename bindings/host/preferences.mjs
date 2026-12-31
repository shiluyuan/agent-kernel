import { privateStore } from "./private-store.mjs";
import { boundedBody } from "./workspace-validation.mjs";
import { decide } from "./rust-policy.mjs";
const scopes = ["product", "agent", "session", "user"];
function key({ org, scope, subject }) {
    if (!scopes.includes(scope) ||
        [org, subject].some(s => typeof s !== "string" || !s.trim() || s.length > 512 || s.includes("\0")))
        throw TypeError("Invalid preference identity");
    return JSON.stringify([org, scope, subject]);
}
export class PreferenceConflict extends Error {
}
function version(n) {
    if (!Number.isSafeInteger(n) || n < 0)
        throw TypeError("Invalid revision");
    return n;
}
export function openPreferenceStore({ path, validate }) {
    if (typeof validate !== "function")
        throw TypeError("A preference validator is required");
    const { db, atomic, commands: q, rules } = privateStore(path, "preferences", { timeout: 3000 });
    function read(identity, revision) {
        const id = key(identity);
        if (revision === 0)
            return { revision: 0, value: {} };
        const row = revision === undefined ? q.latest(id) : q.at(id, version(revision));
        if (!row && revision)
            throw RangeError("Unknown revision");
        return row ? { revision: row.revision, value: JSON.parse(row.value) } : { revision: 0, value: {} };
    }
    function commit(identity, expected, change) {
        const id = key(identity);
        version(expected);
        return atomic(() => {
            if ((q.latest(id)?.revision ?? 0) !== expected)
                throw new PreferenceConflict("Reload before editing");
            const fields = change && typeof change === "object" ? Object.keys(change) : [];
            if (fields.length !== 1 || !rules.mutations.includes(fields[0]))
                throw TypeError("Invalid mutation");
            const value = fields[0] === "rollback" ? read(identity, version(change.rollback)).value : change.value;
            const json = JSON.stringify(value);
            if (!value || typeof value !== "object" || Array.isArray(value) ||
                Buffer.byteLength(json) > rules.valueBytes || validate(JSON.parse(json), identity) !== true)
                throw TypeError("Invalid preferences");
            const revision = version(expected + 1);
            q.append(id, revision, json);
            return { revision, value: JSON.parse(json) };
        });
    }
    return { read, commit, close: () => db.close() };
}
/** Resolve permissions server-side on every request, including polls. */
export function createPreferenceHandler({ store, authorize }) {
    const { methods, status, bodyBytes } = decide("workspace", "preferenceHttp", null);
    return async function handle(req) {
        const headers = { "cache-control": "private, no-store" };
        const fail = (status) => new Response(null, { status, headers });
        const scope = new URL(req.url).searchParams.get("scope");
        if (!scopes.includes(scope))
            return fail(status.invalid);
        if (!Object.hasOwn(methods, req.method))
            return fail(status.method);
        const action = methods[req.method], write = action === "write";
        if (write && req.headers.get("content-type")?.split(";")[0] !== "application/json")
            return fail(status.unsupported);
        const owner = await authorize(req, scope, action);
        if (!owner)
            return fail(status.denied);
        const identity = { org: owner.org, subject: owner.subject, scope };
        try {
            let row;
            if (write) {
                const match = /^"(0|[1-9]\d*)"$/.exec(req.headers.get("if-match") ?? "");
                if (!match)
                    return fail(status.required);
                if (!req.body)
                    return fail(status.invalid);
                const text = await boundedBody(req.body, bodyBytes);
                if (text === null)
                    return fail(status.large);
                row = store.commit(identity, Number(match[1]), JSON.parse(text));
            }
            else
                row = store.read(identity);
            headers.etag = '"' + row.revision + '"';
            if (!write && req.headers.get("if-none-match") === headers.etag)
                return fail(status.unchanged);
            return Response.json(row, { headers });
        }
        catch (e) {
            if (e instanceof PreferenceConflict)
                return fail(status.conflict);
            if ([TypeError, SyntaxError, RangeError].some(Type => e instanceof Type))
                return fail(status.invalid);
            throw e;
        }
    };
}
//# sourceMappingURL=preferences.mjs.map