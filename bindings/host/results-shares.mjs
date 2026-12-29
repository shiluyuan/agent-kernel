import { randomUUID } from "node:crypto";
import { digest, fail, id, json, number, scope } from "./store-values.mjs";
import { coordinates, deliveryPlan, lookupRun, readFile } from "./results-data.mjs";
import { checkDelivery } from "./results-tasks.mjs";
import { readAnswer } from "./workspace-store.mjs";

const actor = target => id(target.actorId);
const response = row => ({
  ...JSON.parse(row.snapshot),
  shareId: row.share_id,
  expiresAt: Number(row.expires_at),
});

function choose({ runId, messageId, version, files = [] }) {
  if (!Array.isArray(files) || files.length > 64) fail();
  const refs = files.map(coordinates);
  if (new Set(refs.map(json)).size !== refs.length) fail();
  return { runId: id(runId, true), messageId: id(messageId, true), version: id(version), files: refs };
}

async function snapshot(q, target, selection, token) {
  const { runId, messageId, version } = selection;
  const state = await checkDelivery(q, target, runId);
  deliveryPlan("share", [
    state.delivery === "complete",
    state.tasks.map(({ required, answer }) => [
      required, answer?.messageId === messageId && answer?.version === version,
    ]),
  ]);
  const answer = await readAnswer(q, target, { runId, messageId, version });
  if (!answer?.text?.trim() || answer.version !== version ||
      answer.messageId !== messageId || answer.runId !== runId) fail("NOT_FOUND");
  const files = [];
  for (const ref of selection.files)
    files.push(await readFile(q, token, ref, { shareable: true }));
  // No conversation, tool metadata, storage path or unselected files.
  return { runId, messageId, version, text: answer.text, files };
}

async function recipientRow(q, target, shareId, body = false) {
  const row = await q.one("share.recipient", +body, id(shareId), ...scope(target), actor(target));
  if (!row) fail("NOT_FOUND");
  return row;
}

export function shareMethods(tx, lockSession) {
  return {
    async previewAnswerShare(target, input) {
      const selected = choose(input);
      actor(target);
      return tx(async q => {
        const run = await lookupRun(q, target, selected.runId);
        return snapshot(q, target, selected, run.lease_key);
      }, true);
    },
    async createAnswerShare(target, input) {
      const selected = choose(input);
      const [ownerId, sessionId] = scope(target);
      const creatorId = actor(target), recipientId = id(input.recipientId);
      const expiresAt = number(input.expiresAt);
      const requestKey = digest([ownerId, sessionId, creatorId, id(input.clientRequestId)]);
      const requestHash = digest([selected, recipientId, expiresAt]);
      const auth = { ownerId, sessionId };
      return tx(async q => {
        const run = await lookupRun(q, auth, selected.runId);
        await lockSession(q, {
          ...auth, runId: selected.runId, executionId: run.execution_id, epoch: run.epoch,
        }, false);
        const prior = await q.one("share.existing", requestKey);
        if (prior) {
          if (prior.request_hash !== requestHash) fail("CONFLICT");
          if (prior.revoked_at != null || !(Number(prior.expires_at) > Number(prior.current_ms)))
            fail("NOT_FOUND");
          return response(prior);
        }
        const answer = await snapshot(q, auth, selected, run.lease_key);
        const now = Number((await q.one("results.now")).current_ms);
        if (expiresAt <= now) fail("EXPIRED");
        const shareId = randomUUID();
        await q.run("share.create",
          shareId, ownerId, sessionId, creatorId, recipientId, run.lease_key, selected.runId,
          requestKey, requestHash, json(selected.files), json(answer), now, expiresAt,
        );
        return { ...answer, shareId, expiresAt };
      });
    },
    // Routing hint only. Always authorize the scoped read independently.
    async resolveShare({ shareId, actorId }) {
      return tx(async q => {
        const row = await q.one("share.resolve", id(shareId), id(actorId));
        if (!row) fail("NOT_FOUND");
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
      return tx(async q => response(await recipientRow(q, target, shareId, true)), true);
    },
    async readSharedFile(target, { shareId, resourceId, version }) {
      const ref = coordinates({ resourceId, version });
      return tx(async q => {
        const row = await recipientRow(q, target, shareId);
        if (!JSON.parse(row.files).some(f => f.resourceId === ref.resourceId && f.version === ref.version))
          fail("NOT_FOUND");
        const file = await readFile(q, row.lease_key, ref, { shareable: true, includeBody: true });
        // Large reads may outlive the grant, even in the same transaction.
        await recipientRow(q, target, shareId);
        return { runId: row.run_id, ...file };
      }, true);
    },
    async revokeShare(target, { shareId }) {
      const ids = [id(shareId), ...scope(target), actor(target)];
      return tx(async q => {
        const row = await q.one("share.revoke", ...ids);
        if (!row) fail("NOT_FOUND");
        return { shareId, revoked: true, revokedAt: Number(row.revoked_at) };
      });
    },
  };
}
