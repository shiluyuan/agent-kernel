import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { databases, pair, start } from "./support/workspace-context.mjs";

const me = { ownerId: "workspace", actorId: "alice", sessionId: "orders" };
const branch = { ...me, sessionId: "separate" };
const bob = { ...me, actorId: "bob" };
const remote = { ...me, ownerId: "another" };
const turn = (text, s = me, extra = {}) => ({
  sessionId: s.sessionId,
  clientRequestId: randomUUID(),
  text,
  ...extra,
});
const revise = (row, s = me, text = row.question) =>
  turn(text, s, {
    revise: {
      kind: s.sessionId === me.sessionId ? "regenerate" : "branch",
      sourceSessionId: me.sessionId,
      questionId: row.questionId,
      runId: row.runId,
      version: row.version,
    },
  });
const send = (api, p, actor = me) => api.service.call(actor, "submitTurn", p);
const versions = (api, row, extra = {}, actor = me) =>
  api.service.call(actor, "listAnswerVersions", {
    sessionId: me.sessionId,
    questionId: row.questionId,
    ...extra,
  });
async function answer(api, p, actor = me) {
  const receipt = await send(api, p, actor);
  const row = await api.complete({ ...actor, sessionId: p.sessionId }, receipt.questionId);
  assert.equal(row.runId, receipt.runId);
  return row;
}

for (const db of databases) {
  const open = (t) => pair(t, db === "PostgreSQL");

  test(
    db +
      " fresh Rust revisions isolate old and downstream answers, actor history and branches",
    async (t) => {
      const { a, b, live } = await open(t);
      const one = await live(a),
        two = await live(b);
      const opening = await answer(one, turn("EARLY_CONTEXT"));
      await answer(two, turn("BOB_ONLY"), bob);
      await one.service.call(me, "changeMemory", {
        revision: 0,
        update: {
          action: "remember",
          key: "weekly",
          content: "PRIVATE_WEEKLY",
          hints: ["工单周报"],
        },
      });
      const original = await answer(one, turn("工单周报"));
      assert.match(original.answer, /PRIVATE_WEEKLY/);
      assert.doesNotMatch(original.answer, /BOB_ONLY/);
      const later = await answer(one, turn("AFTER_SOURCE", me, { useMemory: false }));
      const request = revise(original);
      const first = await send(one, request);
      assert.equal(first.questionId, original.questionId);
      assert.notEqual(first.runId, original.runId);
      assert.deepEqual(await send(two, request), first);
      const fresh = await two.complete(me, first.questionId);
      assert.equal(fresh.runId, first.runId);
      assert.match(fresh.answer, /EARLY_CONTEXT/);
      assert.doesNotMatch(fresh.answer, /PRIVATE_WEEKLY|AFTER_SOURCE|BOB_ONLY/);
      assert.deepEqual(await send(two, request), first);
      assert.equal(one.launches + two.launches, 5);
      await assert.rejects(send(two, { ...request, text: "change" }), { code: "CONFLICT" });
      await assert.rejects(send(two, revise(original)), { code: "CONFLICT" });
      await assert.rejects(send(two, revise(fresh, me, "edited")), { code: "CONFLICT" });

      await b.workspace.rebuild(me);
      const page = await versions(two, original, { limit: 1 });
      assert.deepEqual(
        page.items.map((x) => x.runId),
        [fresh.runId],
      );
      assert.ok(Number.isSafeInteger(page.before));
      const old = await versions(one, original, { before: page.before, limit: 1 });
      assert.equal(old.before, null);
      assert.equal(old.items[0].answer, original.answer);
      assert.deepEqual((await versions(two, original, {}, bob)).items, []);
      assert.deepEqual((await versions(two, original, {}, remote)).items, []);
      const window = await one.service.call(me, "readTurnWindow", {
        sessionId: me.sessionId,
      });
      assert.deepEqual(
        window.items.filter((r) => r.authorId === me.actorId).map((r) => r.runId),
        [opening.runId, fresh.runId, later.runId],
      );

      const fork = revise(original, branch, "ALT_QUESTION");
      const receipt = await send(two, fork);
      const edited = await one.complete(branch, receipt.questionId);
      assert.equal(edited.question, "ALT_QUESTION");
      assert.notEqual(edited.questionId, original.questionId);
      assert.match(edited.answer, /EARLY_CONTEXT/);
      assert.doesNotMatch(edited.answer, /PRIVATE_WEEKLY|AFTER_SOURCE|BOB_ONLY|工单周报/);
      assert.deepEqual(await send(one, fork), receipt);
      await assert.rejects(send(two, revise(fresh, branch, "second edit")), {
        code: "CONFLICT",
      });
      const onlyOriginal = await answer(
        two,
        turn("ORIGINAL_FOLLOWUP", me, { useMemory: false }),
      );
      assert.doesNotMatch(onlyOriginal.answer, /ALT_QUESTION|AFTER_SOURCE|PRIVATE_WEEKLY/);
      assert.match(onlyOriginal.answer, /工单周报/);
      const onlyBranch = await answer(
        one,
        turn("BRANCH_FOLLOWUP", branch, { useMemory: false }),
      );
      assert.match(onlyBranch.answer, /ALT_QUESTION/);
      assert.doesNotMatch(onlyBranch.answer, /ORIGINAL_FOLLOWUP|AFTER_SOURCE|工单周报/);
      assert.equal(one.launches + two.launches, 8);
    },
  );

  test(
    db + " version access is checked at source, target, admission, readback and replay",
    async (t) => {
      const { a, b, live } = await open(t);
      const state = { denied: "", hide: false };
      const options = {
        authorize: (s, op) => state.denied !== s.sessionId + "-" + op,
        visibleSessionIds: () =>
          state.hide ? [branch.sessionId] : [me.sessionId, branch.sessionId],
        prepareTurn: (_s, p, settings) => {
          if (p.text === "REVOKE") state.hide = true;
          return {
            settings,
            input: p.text,
            ...(p.references && { references: p.references }),
          };
        },
      };
      const first = await live(a, options),
        second = await live(b, options);
      const initial = await answer(first, turn("SOURCE"));
      const fork = revise(initial, branch, "EDIT");
      for (const actor of [bob, remote])
        await assert.rejects(send(second, fork, actor), { code: "NOT_FOUND" });
      for (const op of ["branch", "readTurnWindow"]) {
        state.denied = me.sessionId + "-" + op;
        await assert.rejects(send(first, fork), { code: "DENIED" });
      }
      state.denied = branch.sessionId + "-submitTurn";
      await assert.rejects(send(first, fork), { code: "DENIED" });
      state.denied = me.sessionId + "-readTurnWindow";
      await assert.rejects(versions(first, initial), { code: "DENIED" });
      state.denied = me.sessionId + "-listAnswerVersions";
      await assert.rejects(versions(first, initial), { code: "DENIED" });
      state.denied = "";
      await assert.rejects(send(second, revise(initial, branch, "REVOKE")), {
        code: "DENIED",
      });
      state.hide = false;
      await assert.rejects(versions(first, initial, { limit: 31 }), {
        code: "INVALID_INPUT",
      });
      await assert.rejects(versions(first, initial, { before: -1 }), {
        code: "INVALID_INPUT",
      });
      const changed = (patch) =>
        send(first, { ...fork, revise: { ...fork.revise, ...patch } });
      await assert.rejects(changed({ version: "99999" }), { code: "CONFLICT" });
      await assert.rejects(changed({ version: "0" }), { code: "INVALID_INPUT" });
      await assert.rejects(changed({ questionId: "other" }), { code: "NOT_FOUND" });
      await assert.rejects(changed({ actorId: "bob" }), { code: "UNSUPPORTED" });
      await assert.rejects(changed({ kind: "regenerate" }), { code: "INVALID_INPUT" });
      for (const extra of [
        { mode: "queue" },
        { useMemory: true },
        { resumeRunId: "run" },
        { skills: [{ skillId: "s", version: "1" }] },
      ])
        await assert.rejects(send(first, { ...fork, ...extra }), { code: "UNSUPPORTED" });
      const withFile = await answer(
        first,
        turn("WITH_FILE", me, { references: [{ resourceId: "file", version: "1" }] }),
      );
      await assert.rejects(send(first, revise(withFile)), { code: "UNSUPPORTED" });
      await assert.rejects(send(first, revise(withFile, branch)), { code: "UNSUPPORTED" });
      const saved = await send(first, fork);
      await second.complete(branch, saved.questionId);
      state.hide = true;
      await assert.rejects(send(second, fork), { code: "DENIED" });
      assert.equal(first.launches + second.launches, 3);
    },
  );

  test(
    db + " a changed source invalidates a prepared branch without reserving the target",
    async (t) => {
      const { a, b, live } = await open(t);
      const ready = Promise.withResolvers(),
        release = Promise.withResolvers();
      const slow = await live(a, {
        prepareTurn: async (_s, p, settings) => {
          ready.resolve();
          await release.promise;
          return { settings, input: p.text };
        },
      });
      const fast = await live(b);
      const initial = await answer(fast, turn("SOURCE"));
      const fork = revise(initial, branch, "EDIT");
      const waiting = send(slow, fork);
      await ready.promise;
      await answer(fast, turn("NEWER"));
      release.resolve();
      await assert.rejects(waiting, { code: "CONFLICT" });
      assert.equal(slow.launches, 0);
      assert.equal(await fast.service.call(me, "getReceipt", fork), null);
      assert.deepEqual(
        (await a.sessions(me.ownerId)).map((s) => s.sessionId),
        [me.sessionId],
      );
      const child = await answer(fast, fork);
      assert.doesNotMatch(child.answer, /NEWER|SOURCE/);
    },
  );

  test(
    db +
      " two hosts racing an identical revision observe one committed receipt and one worker",
    async (t) => {
      const { a, b, live } = await open(t);
      const ready = Promise.withResolvers(),
        release = Promise.withResolvers();
      const slow = await live(a, {
        prepareTurn: async (_s, p, settings) => {
          ready.resolve();
          await release.promise;
          return { settings, input: p.text };
        },
      });
      const fast = await live(b);
      const initial = await answer(fast, turn("SOURCE"));
      const p = revise(initial);
      const waiting = send(slow, p);
      await ready.promise;
      const winner = await send(fast, p);
      release.resolve();
      assert.deepEqual(await waiting, winner);
      await fast.complete(me, winner.questionId);
      assert.equal(slow.launches + fast.launches, 2);
      assert.equal((await versions(slow, initial)).items.length, 2);
    },
  );

  test(
    db +
      " completed writes, expired required tasks and pending branch targets never replay",
    async (t) => {
      const { a, b, live } = await open(t);
      const api = await live(a);
      const plain = await answer(api, turn("CLEAN"));
      const queued = turn("QUEUE", branch, { mode: "queue" });
      assert.equal((await send(api, queued)).state, "queued");
      await assert.rejects(send(api, revise(plain, branch)), { code: "CONFLICT" });
      for (const n of [1, 2]) {
        const request = start(me, n);
        const { lease } = await b.begin(request);
        if (n === 1) {
          await b.claimTool(lease, {
            operationId: "write",
            tool: "export",
            input: { id: "book" },
          });
          await b.settleTool(lease, "write", "succeeded", { saved: true });
        } else {
          await b.results.registerTask(lease, {
            taskId: "calc",
            required: true,
            deadline: (await b.operations.now()) + 250,
          });
        }
        await b.finish(lease, "succeeded", [
          {
            type: "message.completed",
            runId: lease.runId,
            data: { role: "assistant", messageId: "a" + n, text: "confirmed text" },
          },
          { type: "run.status", runId: lease.runId, data: { status: "succeeded" } },
        ]);
        const row = await api.complete(me, request.questionId);
        if (n === 2) {
          await wait(280);
          const data = await api.service.call(me, "delivery", {
            sessionId: me.sessionId,
            runId: lease.runId,
          });
          assert.equal(data.tasks[0].status, "timed_out");
        }
        const code = n === 1 ? "UNSUPPORTED" : "CONFLICT";
        await assert.rejects(send(api, revise(row)), { code });
        await assert.rejects(send(api, revise(row, { ...branch, sessionId: "fresh" })), {
          code,
        });
      }
      assert.equal(api.launches, 1);
    },
  );
}
