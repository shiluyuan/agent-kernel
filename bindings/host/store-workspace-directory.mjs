import { digest, fail, id, number } from "./store-values.mjs";
import { tick } from "./store-workspace-index.mjs";

export function limit(value, standard, max = 100) {
  if (value === undefined) return standard;
  if (!number(value) || value > max) fail();
  return value;
}
export function encode(tag, ...parts) {
  return Buffer.from(JSON.stringify([tag, ...parts])).toString("base64url");
}
export function decode(tag, cursor) {
  try {
    if (typeof cursor === "string" && cursor.length <= 8192 && /^[\w-]+$/.test(cursor)) {
      const [signature, ...parts] = JSON.parse(Buffer.from(cursor, "base64url").toString());
      if (signature === tag) return parts;
    }
  } catch {}
  fail("BAD_CURSOR");
}

export function search(value) {
  if (value === undefined || value === "") return "%";
  return "%" + id(value).trim().toLowerCase().replace(/[!_%]/g, "!$&") + "%";
}

// Resolved by the trusted Host, never part of client options. One bound
// JSON array also handles workspaces beyond the database parameter limit.
export function visibility(scope, lock) {
  if (scope.visibleSessionIds === undefined) return { clause: () => "", args: [] };
  if (!Array.isArray(scope.visibleSessionIds)) fail();
  const ids = [...new Set(scope.visibleSessionIds.map((x) => id(x)))].sort();
  if (scope.sessionId !== undefined && !ids.includes(id(scope.sessionId))) fail("DENIED");
  const select = lock
    ? "SELECT jsonb_array_elements_text(CAST(? AS JSONB))"
    : "SELECT value FROM json_each(?)";
  return {
    clause: (column) => ` AND ${column} IN (${select})`,
    args: [JSON.stringify(ids)],
  };
}

const personal = " WHERE owner_id=? AND actor_id=?";
const views = " FROM ak_host_v1_views" + personal;
const groups = " FROM ak_host_v1_groups" + personal;
function actor(scope) {
  return [id(scope.ownerId), id(scope.actorId)];
}
function group(row) {
  return {
    groupId: row.group_id,
    name: row.name,
    position: Number(row.position),
    revision: Number(row.revision),
  };
}

async function revision(q, who, acl) {
  const authorized = acl.clause("session_id");
  const [row] = await q(
    `SELECT MAX(n) AS n FROM (
    SELECT MAX(changed) AS n FROM ak_host_v1_activity WHERE owner_id=?${authorized}
    UNION ALL SELECT MAX(changed)${views}${authorized}
    UNION ALL SELECT MAX(changed)${groups}) AS changes`,
    who[0],
    ...acl.args,
    ...who,
    ...acl.args,
    ...who,
  );
  return Number(row.n ?? 0);
}

const from = ` FROM ak_host_v1_activity a JOIN ak_host_v1_sessions s
  ON a.owner_id=s.owner_id AND a.session_id=s.session_id
  LEFT JOIN ak_host_v1_views v ON a.owner_id=v.owner_id AND a.session_id=v.session_id
  AND v.actor_id=? WHERE a.owner_id=?`;
const directory =
  `SELECT s.session_id,COALESCE(v.title,s.title) AS title,s.active_lease,
  s.cursor_seq,a.activity_at,a.attention,a.pending,a.page_key,v.group_id,v.starred,v.archived,v.read_seq,v.revision` +
  from;
function session(row) {
  if (!row) fail("NOT_FOUND");
  const active = row.active_lease ? { runId: JSON.parse(row.active_lease).runId } : null;
  return {
    sessionId: row.session_id,
    title: row.title,
    active,
    cursor: Number(row.cursor_seq),
    groupId: row.group_id,
    starred: !!row.starred,
    archived: !!row.archived,
    unread: Number(row.attention) > Number(row.read_seq),
    readThrough: Number(row.read_seq ?? 0),
    pending: row.pending !== "[]",
    lastActivityAt: Number(row.activity_at),
    revision: Number(row.revision ?? 0),
  };
}
async function one(q, [owner, actor], sessionId) {
  const [row] = await q(directory + " AND a.session_id=?", actor, owner, sessionId);
  return session(row);
}

function filters(o) {
  const sql = [],
    args = [];
  for (const [key, expr] of Object.entries({
    starred: "COALESCE(v.starred,0)=1",
    archived: "COALESCE(v.archived,0)=1",
    unread: "a.attention>COALESCE(v.read_seq,0)",
    running: "s.active_lease IS NOT NULL",
    pending: "a.pending<>'[]'",
  })) {
    if (o[key] === undefined) continue;
    if (typeof o[key] !== "boolean") fail();
    sql.push((o[key] ? "" : "NOT ") + "(" + expr + ")");
  }
  if (o.groupId === null) sql.push("v.group_id IS NULL");
  else if (o.groupId !== undefined) {
    sql.push("v.group_id=?");
    args.push(id(o.groupId));
  }
  if (o.query !== undefined && o.query !== "") {
    sql.push(`(LOWER(COALESCE(v.title,s.title)) LIKE ? ESCAPE '!' OR EXISTS (
      SELECT 1 FROM ak_host_v1_turns t WHERE t.owner_id=s.owner_id AND t.session_id=s.session_id
      AND LOWER(t.question) LIKE ? ESCAPE '!'))`);
    args.push(search(o.query), search(o.query));
  }
  return [sql.length ? " AND " + sql.join(" AND ") : "", args];
}

async function page(q, scope, o, changes, acl) {
  const who = actor(scope);
  const rev = await revision(q, who, acl);
  const authorized = acl.clause("a.session_id");
  const [where, params] = filters(o);
  const tag = digest(["directory", who, where, params, rev, acl.args]);
  let sql = directory + authorized + where;
  const args = [who[1], who[0], ...acl.args, ...params];
  let candidates;
  const size = limit(o.limit, 50, 250);
  if (changes) {
    if (number(o.after) > rev) fail("BAD_CURSOR");
    const delta = " AND (a.changed>? OR v.changed>?)";
    sql += delta;
    args.push(o.after, o.after);
    // A filtered-out session needs a removal marker. The service must apply
    // the same authorization policy to these identifiers as to visible rows.
    if (where)
      candidates = await q(
        "SELECT a.session_id" + from + authorized + delta + " LIMIT 1001",
        who[1],
        who[0],
        ...acl.args,
        o.after,
        o.after,
      );
  } else if (o.cursor != null) {
    const [pageKey] = decode(tag, o.cursor);
    const [edge] = await q(
      "SELECT a.activity_at,a.session_id" + from + authorized + " AND a.page_key=?",
      who[1],
      who[0],
      ...acl.args,
      id(pageKey),
    );
    if (!edge) fail("BAD_CURSOR");
    sql += " AND (a.activity_at<? OR (a.activity_at=? AND a.session_id>?))";
    args.push(edge.activity_at, edge.activity_at, edge.session_id);
  }
  const rows = await q(
    sql + " ORDER BY a.activity_at DESC,a.session_id LIMIT ?",
    ...args,
    changes ? 1001 : size + 1,
  );
  const metadata = {
    groups: (
      await q(
        "SELECT *" + groups + " AND name IS NOT NULL ORDER BY position,group_id",
        ...who,
      )
    ).map(group),
    revision: rev,
  };
  if (changes) {
    if (rows.length > 1000 || candidates?.length > 1000) fail("BAD_CURSOR");
    const ids = new Set(rows.map((r) => r.session_id));
    return {
      ...metadata,
      items: rows.map(session),
      removed: (candidates ?? []).map((r) => r.session_id).filter((s) => !ids.has(s)),
    };
  }
  const items = rows.slice(0, size).map(session);
  const nextCursor = rows.length > size ? encode(tag, rows[size - 1].page_key) : null;
  return { ...metadata, items, nextCursor };
}

export function createDirectory(tx, read) {
  // All view mutations take only the owner's clock lock. markRead deliberately
  // does not advance the view's edit revision, so browsing cannot clobber edits.
  async function edit(scope, o, mark) {
    const who = actor(scope),
      sessionId = id(scope.sessionId);
    await read(scope, (q) => one(q, who, sessionId));
    return tx(async (q) => {
      const changed = await tick(q, who[0]);
      const current = await one(q, who, sessionId);
      if (mark) {
        const through = number(o.through);
        if (through > current.cursor) fail("BAD_CURSOR");
        if (through <= current.readThrough) return current;
        await q(
          `INSERT INTO ak_host_v1_views(owner_id,actor_id,session_id,read_seq,changed)
           VALUES(?,?,?,?,?) ON CONFLICT(owner_id,actor_id,session_id)
           DO UPDATE SET read_seq=excluded.read_seq,changed=excluded.changed`,
          ...who,
          sessionId,
          through,
          changed,
        );
      } else {
        if (number(o.revision) !== current.revision) fail("CONFLICT");
        const fields = [],
          args = [];
        for (const key of ["starred", "archived"]) {
          if (o[key] === undefined) continue;
          if (typeof o[key] !== "boolean") fail();
          fields.push(key + "=?");
          args.push(Number(o[key]));
        }
        if (o.groupId !== undefined) {
          if (
            o.groupId !== null &&
            !(
              await q(
                "SELECT 1" + groups + " AND group_id=? AND name IS NOT NULL",
                ...who,
                id(o.groupId),
              )
            ).length
          )
            fail("NOT_FOUND");
          fields.push("group_id=?");
          args.push(o.groupId);
        }
        if (o.title !== undefined) {
          fields.push("title=?");
          args.push(o.title === null ? null : id(o.title).trim());
        }
        if (!fields.length) fail();
        await q(
          `INSERT INTO ak_host_v1_views(owner_id,actor_id,session_id,changed)
           VALUES(?,?,?,?) ON CONFLICT(owner_id,actor_id,session_id) DO NOTHING`,
          ...who,
          sessionId,
          changed,
        );
        await q(
          "UPDATE ak_host_v1_views SET revision=revision+1,changed=?," +
            fields.join(",") +
            personal +
            " AND session_id=?",
          changed,
          ...args,
          ...who,
          sessionId,
        );
      }
      return one(q, who, sessionId);
    });
  }

  return {
    listSessions: (scope, o = {}) => read(scope, (q, acl) => page(q, scope, o, false, acl)),
    readDirectoryChanges: (scope, o) =>
      read(scope, (q, acl) => page(q, scope, o, true, acl)),
    updateSessionView: (scope, o) => edit(scope, o, false),
    markRead: (scope, o) => edit(scope, o, true),
    async updateGroup(scope, o) {
      const who = actor(scope),
        groupId = id(o.groupId);
      const expected = number(o.revision);
      if (o.remove !== undefined && typeof o.remove !== "boolean") fail();
      if (
        o.remove
          ? o.name !== undefined || o.position !== undefined
          : o.name === undefined && o.position === undefined
      )
        fail();
      return tx(async (q) => {
        const changed = await tick(q, who[0]);
        const [current] = await q("SELECT *" + groups + " AND group_id=?", ...who, groupId);
        if (Number(current?.revision ?? 0) !== expected) fail("CONFLICT");
        if (current?.name === null || (!current && o.remove)) fail("NOT_FOUND");
        const name = o.remove
          ? null
          : id(o.name === undefined ? current?.name : o.name).trim();
        const position =
          o.position === undefined ? Number(current?.position ?? 0) : number(o.position);
        const revision = expected + 1;
        await q(
          `INSERT INTO ak_host_v1_groups(owner_id,actor_id,group_id,name,position,revision,changed)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT(owner_id,actor_id,group_id) DO UPDATE SET
          name=excluded.name,position=excluded.position,revision=excluded.revision,changed=excluded.changed`,
          ...who,
          groupId,
          name,
          position,
          revision,
          changed,
        );
        if (o.remove)
          await q(
            "UPDATE ak_host_v1_views SET group_id=NULL,revision=revision+1,changed=?" +
              personal +
              " AND group_id=?",
            changed,
            ...who,
            groupId,
          );
        return { groupId, name, position, revision };
      });
    },
  };
}
