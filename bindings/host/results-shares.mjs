import { randomUUID } from "node:crypto";
import { digest, fail, id, json, number, scope } from "./store-values.mjs";
import { coordinates, lookupRun, readFile } from "./results-data.mjs";
import { checkDelivery } from "./results-tasks.mjs";
import { readAnswer } from "./workspace-store.mjs";

export const sharesSchema = [
  `CREATE TABLE IF NOT EXISTS ak_host_v1_answer_shares (
    share_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, session_id TEXT NOT NULL,
    creator_id TEXT NOT NULL, recipient_id TEXT NOT NULL, lease_key TEXT NOT NULL,
    run_id TEXT NOT NULL, request_key TEXT UNIQUE NOT NULL, request_hash TEXT NOT NULL,
    files TEXT NOT NULL, snapshot TEXT NOT NULL, created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL, revoked_at BIGINT)`,
];
const fields =
  "share_id,owner_id,session_id,creator_id,recipient_id,lease_key,run_id,files,expires_at,revoked_at";
const table = " FROM ak_host_v1_answer_shares";
const actor = (target) => id(target.actorId);
const response = (row) => ({
  ...JSON.parse(row.snapshot),
  shareId: row.share_id,
  expiresAt: Number(row.expires_at),
});
function usable(row) {
  if (
    !row ||
    row.revoked_at !== null ||
    !(Number(row.expires_at) > Number(row.current_ms))
  )
    fail("NOT_FOUND");
  return row;
}
function choose({ runId, messageId, version, files = [] }) {
  if (!Array.isArray(files) || files.length > 64) fail();
  const refs = files.map(coordinates);
  if (new Set(refs.map(json)).size !== refs.length) fail();
  return {
    runId: id(runId, true),
    messageId: id(messageId, true),
    version: id(version),
    files: refs,
  };
}
async function snapshot(q, target, selection, token, dbClock) {
  const { runId, messageId, version } = selection;
  const state = await checkDelivery(q, target, runId, dbClock);
  if (
    state.delivery !== "complete" ||
    state.tasks.some(
      (t) =>
        t.required &&
        (t.answer?.messageId !== messageId || t.answer?.version !== version),
    )
  )
    fail("NOT_FOUND");
  const answer = await readAnswer(q, target, { runId, messageId, version });
  if (
    !answer ||
    !answer.text?.trim() ||
    answer.version !== version ||
    answer.messageId !== messageId ||
    answer.runId !== runId
  )
    fail("NOT_FOUND");
  const files = [];
  for (const ref of selection.files)
    files.push(await readFile(q, token, ref, { shareable: true }));
  // Never serialize a full conversation, tool record or trusted file location.
  return { runId, messageId, version, text: answer.text, files };
}

async function recipientRow(q, target, shareId, dbClock, body = false) {
  const [row] = await q(
    "SELECT " +
      fields +
      "," +
      dbClock +
      " AS current_ms" +
      (body ? ",snapshot" : "") +
      table +
      " WHERE share_id=? AND owner_id=? AND session_id=? AND recipient_id=?",
    id(shareId),
    ...scope(target),
    actor(target),
  );
  return usable(row);
}

export function shareMethods(tx, lockSession, dbClock) {
  return {
    async previewAnswerShare(target, input) {
      const selected = choose(input);
      actor(target);
      return tx(async (q) => {
        const run = await lookupRun(q, target, selected.runId);
        return snapshot(q, target, selected, run.lease_key, dbClock);
      }, true);
    },
    async createAnswerShare(target, input) {
      const selected = choose(input);
      const [ownerId, sessionId] = scope(target);
      const creatorId = actor(target),
        recipientId = id(input.recipientId);
      const expiresAt = number(input.expiresAt);
      const requestKey = digest([
        ownerId,
        sessionId,
        creatorId,
        id(input.clientRequestId),
      ]);
      const requestHash = digest([selected, recipientId, expiresAt]);
      const auth = { ownerId, sessionId };
      return tx(async (q) => {
        const run = await lookupRun(q, auth, selected.runId);
        await lockSession(
          q,
          {
            ...auth,
            runId: selected.runId,
            executionId: run.execution_id,
            epoch: run.epoch,
          },
          false,
        );
        const [prior] = await q(
          "SELECT *, " +
            dbClock +
            " AS current_ms" +
            table +
            " WHERE request_key=?",
          requestKey,
        );
        if (prior) {
          if (prior.request_hash !== requestHash) fail("CONFLICT");
          return response(usable(prior));
        }
        const answer = await snapshot(
          q,
          auth,
          selected,
          run.lease_key,
          dbClock,
        );
        const [clock] = await q("SELECT " + dbClock + " AS current_ms");
        const now = Number(clock.current_ms),
          shareId = randomUUID();
        if (expiresAt <= now) fail("EXPIRED");
        await q(
          `INSERT INTO ak_host_v1_answer_shares
          (share_id,owner_id,session_id,creator_id,recipient_id,lease_key,run_id,
           request_key,request_hash,files,snapshot,created_at,expires_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          shareId,
          ownerId,
          sessionId,
          creatorId,
          recipientId,
          run.lease_key,
          selected.runId,
          requestKey,
          requestHash,
          json(selected.files),
          json(answer),
          now,
          expiresAt,
        );
        return { ...answer, shareId, expiresAt };
      });
    },
    // Server-only routing hint. The application must still check its current
    // access policy, then make a scoped read which rechecks expiry/revocation.
    async resolveShare({ shareId, actorId }) {
      return tx(async (q) => {
        const [row] = await q(
          "SELECT " +
            fields +
            "," +
            dbClock +
            " AS current_ms" +
            table +
            " WHERE share_id=? AND recipient_id=?",
          id(shareId),
          id(actorId),
        );
        usable(row);
        return {
          ownerId: row.owner_id,
          sessionId: row.session_id,
          runId: row.run_id,
          creatorId: row.creator_id,
          recipientId: row.recipient_id,
          files: JSON.parse(row.files),
          expiresAt: Number(row.expires_at),
        };
      }, true);
    },
    async readShare(target, { shareId }) {
      return tx(
        async (q) =>
          response(await recipientRow(q, target, shareId, dbClock, true)),
        true,
      );
    },
    async readSharedFile(target, { shareId, resourceId, version }) {
      const ref = coordinates({ resourceId, version });
      return tx(async (q) => {
        const row = await recipientRow(q, target, shareId, dbClock);
        if (
          !JSON.parse(row.files).some(
            (f) => f.resourceId === ref.resourceId && f.version === ref.version,
          )
        )
          fail("NOT_FOUND");
        const file = await readFile(q, row.lease_key, ref, {
          shareable: true,
          includeBody: true,
        });
        const [clock] = await q("SELECT " + dbClock + " AS current_ms");
        usable({ ...row, ...clock });
        return { runId: row.run_id, ...file };
      }, true);
    },
    async revokeShare(target, { shareId }) {
      const ids = [id(shareId), ...scope(target), actor(target)];
      return tx(async (q) => {
        const rows = await q(
          `UPDATE ak_host_v1_answer_shares
          SET revoked_at=COALESCE(revoked_at,${dbClock})
          WHERE share_id=? AND owner_id=? AND session_id=? AND creator_id=?
          RETURNING revoked_at`,
          ...ids,
        );
        if (!rows[0]) fail("NOT_FOUND");
        return {
          shareId,
          revoked: true,
          revokedAt: Number(rows[0].revoked_at),
        };
      });
    },
  };
}
