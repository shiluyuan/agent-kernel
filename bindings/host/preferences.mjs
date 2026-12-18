import { DatabaseSync } from "node:sqlite";
import { Buffer } from "node:buffer";
const scopes = ["product", "agent", "session", "user"];
function key({ org, scope, subject }) {
  if (
    !scopes.includes(scope) ||
    [org, subject].some(
      (s) =>
        typeof s !== "string" ||
        !s.trim() ||
        s.length > 512 ||
        s.includes("\0"),
    )
  )
    throw TypeError("Invalid preference identity");
  return JSON.stringify([org, scope, subject]);
}
export class PreferenceConflict extends Error {}
function version(n) {
  if (!Number.isSafeInteger(n) || n < 0) throw TypeError("Invalid revision");
  return n;
}
export function openPreferenceStore({ path, validate }) {
  if (typeof validate !== "function")
    throw TypeError("A preference validator is required");
  const db = new DatabaseSync(path, { timeout: 3000 });
  db.exec(
    "CREATE TABLE IF NOT EXISTS agent_preferences (id TEXT NOT NULL,revision INTEGER NOT NULL,value TEXT NOT NULL,PRIMARY KEY(id,revision)) WITHOUT ROWID",
  );
  const latest = db.prepare(
    "SELECT revision,value FROM agent_preferences WHERE id=? ORDER BY revision DESC LIMIT 1",
  );
  const at = db.prepare(
    "SELECT revision,value FROM agent_preferences WHERE id=? AND revision=?",
  );
  const append = db.prepare(
    "INSERT INTO agent_preferences(id,revision,value) VALUES (?,?,?)",
  );
  function read(identity, revision) {
    const id = key(identity);
    const row =
      revision === undefined
        ? latest.get(id)
        : version(revision) === 0
          ? undefined
          : at.get(id, revision);
    if (!row && revision) throw RangeError("Unknown revision");
    return row
      ? { revision: row.revision, value: JSON.parse(row.value) }
      : { revision: 0, value: {} };
  }
  function commit(identity, expected, change) {
    const id = key(identity);
    version(expected);
    db.exec("BEGIN IMMEDIATE");
    try {
      if (read(identity).revision !== expected)
        throw new PreferenceConflict("Reload before editing");
      if (
        !change ||
        typeof change !== "object" ||
        Object.keys(change).length !== 1 ||
        (!Object.hasOwn(change, "rollback") && !Object.hasOwn(change, "value"))
      )
        throw TypeError("Invalid mutation");
      const value = Object.hasOwn(change, "rollback")
        ? read(identity, version(change.rollback)).value
        : change.value;
      const json = JSON.stringify(value);
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        Buffer.byteLength(json) > 65536 ||
        validate(JSON.parse(json), identity) !== true
      )
        throw TypeError("Invalid preferences");
      append.run(id, version(expected + 1), json);
      db.exec("COMMIT");
      return { revision: expected + 1, value: JSON.parse(json) };
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  return { read, commit, close: () => db.close() };
}
/** Mount on a single same-origin route. Resolve identity and permissions
 * server-side on every request, including polls. */
export function createPreferenceHandler({ store, authorize }) {
  return async function handle(req) {
    const headers = { "cache-control": "private, no-store" };
    const fail = (status) => new Response(null, { status, headers });
    const scope = new URL(req.url).searchParams.get("scope");
    if (!scopes.includes(scope)) return fail(400);
    const write = req.method === "PUT";
    if (!write && req.method !== "GET") return fail(405);
    if (
      write &&
      req.headers.get("content-type")?.split(";")[0] !== "application/json"
    )
      return fail(415);
    const owner = await authorize(req, scope, write ? "write" : "read");
    if (!owner) return fail(403);
    const identity = { org: owner.org, subject: owner.subject, scope };
    try {
      let row;
      if (write) {
        const match = /^"(0|[1-9]\d*)"$/.exec(
          req.headers.get("if-match") ?? "",
        );
        if (!match) return fail(428);
        if (!req.body) return fail(400);
        const chunks = [];
        let bytes = 0;
        for await (const part of req.body) {
          bytes += part.length;
          if (bytes > 66560) return fail(413);
          chunks.push(part);
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        row = store.commit(identity, Number(match[1]), body);
      } else row = store.read(identity);
      headers.etag = '"' + row.revision + '"';
      if (!write && req.headers.get("if-none-match") === headers.etag)
        return fail(304);
      return Response.json(row, { headers });
    } catch (e) {
      if (e instanceof PreferenceConflict) return fail(412);
      if (
        e instanceof TypeError ||
        e instanceof SyntaxError ||
        e instanceof RangeError
      )
        return fail(400);
      throw e;
    }
  };
}
