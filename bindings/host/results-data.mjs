import { digest, fail, id, json, key, scope } from "./store-values.mjs";

// Store only explicit, host-authorized JSON values. A raw tool result cannot
// become shareable by putting a matching resource id in an answer.
export const dataSchema = [
  `CREATE TABLE IF NOT EXISTS ak_host_v1_results (
    lease_key TEXT NOT NULL, resource_id TEXT NOT NULL, version TEXT NOT NULL,
    name TEXT NOT NULL, media_type TEXT NOT NULL, bytes BIGINT NOT NULL,
    shareable INTEGER NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY(lease_key,resource_id,version))`,
  `CREATE INDEX IF NOT EXISTS ak_host_v1_run_lookup ON ak_host_v1_runs(run_id)`,
];

export function coordinates(ref) {
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) fail();
  const { resourceId, version } = ref;
  return { resourceId: id(resourceId), version: id(version) };
}

export async function lookupRun(q, target, runId) {
  const rows = await q(
    `SELECT lease_key,status,execution_id,epoch FROM ak_host_v1_runs
    WHERE owner_id=? AND session_id=? AND run_id=? LIMIT 2`,
    ...scope(target),
    id(runId, true),
  );
  if (rows.length !== 1) fail("NOT_FOUND");
  return rows[0];
}

const where = " WHERE lease_key=? AND resource_id=? AND version=?";
const fields = "resource_id,version,name,media_type,bytes,shareable";

export async function readFile(
  q,
  token,
  ref,
  { shareable = false, includeBody = false } = {},
) {
  const { resourceId, version } = coordinates(ref);
  const [row] = await q(
    "SELECT " +
      fields +
      (includeBody ? ",body" : "") +
      " FROM ak_host_v1_results" +
      where,
    token,
    resourceId,
    version,
  );
  if (!row || (shareable && !Number(row.shareable))) fail("NOT_FOUND");
  return {
    resourceId,
    version,
    name: row.name,
    mediaType: row.media_type,
    bytes: Number(row.bytes),
    ...(includeBody ? { content: JSON.parse(row.body) } : {}),
  };
}

export function encodeFile(file) {
  const ref = coordinates(file);
  const { name, mediaType, content } = file;
  if (
    /[\x00-\x1f\x7f/\\]/.test(id(name)) ||
    name === "." ||
    name === ".." ||
    !/^[\w.+-]+\/[\w.+-]+$/.test(id(mediaType))
  )
    fail();
  const body = json(content);
  return {
    ...ref,
    name,
    mediaType,
    body,
    bytes: Buffer.byteLength(typeof content === "string" ? content : body),
  };
}

export async function saveFile(q, token, file, shareable = true) {
  const { name, mediaType, body, resourceId, version } = file;
  const encodedBytes = Buffer.byteLength(body),
    bytes = file.bytes ?? encodedBytes;
  if (encodedBytes > 16 * 1024 * 1024) fail("TOO_LARGE");
  const [row] = await q(
    "SELECT " + fields + ",body FROM ak_host_v1_results" + where,
    token,
    resourceId,
    version,
  );
  if (row) {
    if (
      row.body !== body ||
      row.name !== name ||
      row.media_type !== mediaType ||
      Number(row.shareable) !== Number(shareable)
    )
      fail("CONFLICT");
  } else {
    await q(
      `INSERT INTO ak_host_v1_results
      (lease_key,resource_id,version,name,media_type,bytes,shareable,body)
      VALUES(?,?,?,?,?,?,?,?)`,
      token,
      resourceId,
      version,
      name,
      mediaType,
      bytes,
      Number(shareable),
      body,
    );
  }
  return { resourceId, version, name, mediaType, bytes };
}

export function unavailable(status) {
  return { status, output: { availability: "unavailable" } };
}

export async function saveToolOutput(q, lease, operationId, body) {
  const { status } = JSON.parse(body);
  if (status !== "succeeded") return unavailable(status);
  // Preserve a verified outcome even if the content store fails. Do not catch
  // failures of the outer receipt transaction or acknowledge an uncertain commit.
  await q("SAVEPOINT ak_result_storage");
  let result;
  try {
    const token = key(lease);
    const { resourceId, version, bytes } = await saveFile(
      q,
      token,
      {
        resourceId: "tool-" + digest([token, operationId]),
        version: "1",
        name: "result.json",
        mediaType: "application/json",
        body,
      },
      false,
    );
    result = {
      status,
      output: {
        availability: "stored",
        contentRef: { runId: lease.runId, resourceId, version },
        bytes,
      },
    };
  } catch {
    await q("ROLLBACK TO SAVEPOINT ak_result_storage");
    result = unavailable(status);
  }
  await q("RELEASE SAVEPOINT ak_result_storage");
  return result;
}
