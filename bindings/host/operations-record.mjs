import { fail, id, scope } from "./store-values.mjs";

export const table = "ak_host_v1_operations";
export const where = " WHERE owner_id=? AND session_id=? AND actor_id=? AND request_id=?";
export const args = (s, r) => [...scope(s), id(s.actorId), id(r.clientRequestId)];
export const find = async (q, s, r) => (await q("SELECT * FROM " + table + where, ...args(s, r)))[0];
export function read(row, signature) {
  if (!row) return null;
  if (signature && row.signature !== signature) fail("CONFLICT");
  const receipt = JSON.parse(row.receipt);
  // Older durable-only requests had no lease and used submitted for both
  // deferred and uncertain handoffs. Preserve their public receipt on upgrade.
  const deferred = row.kind === "injection" &&
    (row.state === "deferred" || (row.state === "submitted" && receipt.state === "unconfirmed"));
  return { ...receipt, state: deferred ? receipt.state : row.state };
}
