import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openSqliteStore, openPostgresStore } from "../bindings/host/dist/storage/store.mjs";
import { createToolHandler } from "../bindings/host/dist/tools.mjs";

const sender = { ownerId: "space", sessionId: "same", actorId: "author" };
const viewer = { ...sender, actorId: "viewer" };
const selection = { resourceId: "sheet", version: "7" };
const file = {
  ...selection,
  name: "sales.csv",
  mediaType: "text/csv",
  content: "region,total\n东,17",
};
const click = { recipientId: viewer.actorId, clientRequestId: "share-2" };
const call = {
  operationId: "write",
  input: { count: 4 },
  tool: "export",
  epoch: "1",
  executionId: "exec-2",
  callId: "c",
};
const signal = new AbortController().signal;
const notFound = { code: "NOT_FOUND" };
const conflict = { code: "CONFLICT" };

async function database(t, db) {
  let open, path;
  if (db === "SQLite") {
    const dir = await mkdtemp(join(tmpdir(), "results-"));
    path = join(dir, "host.db");
    t.after(() => rm(dir, { recursive: true, force: true }));
    open = () => openSqliteStore(path);
  } else {
    const { Pool } = await import(
      process.env.AGENT_HOST_TEST_PG_MODULE || "pg"
    );
    const schema = "result_test_" + randomUUID().replaceAll("-", "");
    const connectionString = process.env.AGENT_HOST_TEST_PG_URL;
    const admin = new Pool({ connectionString });
    const pool = new Pool({
      connectionString,
      options: "-c search_path=" + schema,
    });
    await admin.query("CREATE SCHEMA " + schema);
    t.after(async () => {
      await pool.end();
      try {
        await admin.query("DROP SCHEMA " + schema + " CASCADE");
      } finally {
        await admin.end();
      }
    });
    open = () => openPostgresStore(pool);
  }
  const stores = [];
  t.after(() => Promise.all(stores.map((s) => s.close())));
  const connect = async () => {
    const instance = await open();
    stores.push(instance);
    return instance;
  };
  return { store: await connect(), connect, path };
}

function answer(runId, text, messageId = "m-" + runId) {
  return {
    runId,
    type: "message.completed",
    data: { role: "assistant", messageId, text },
  };
}
async function start(store, n) {
  const runId = "run-" + n;
  return (
    await store.begin({
      ...sender,
      runId,
      executionId: "exec-" + n,
      epoch: "1",
      clientRequestId: "q-" + n,
      input: "private question " + n,
      events: [
        {
          runId,
          type: "message.completed",
          data: { role: "user", messageId: "user" + n, text: "question " + n },
        },
      ],
    })
  ).lease;
}
async function close(store, lease, text) {
  await store.finish(lease, "succeeded", [answer(lease.runId, text)]);
  const version = String((await store.history(lease)).cursor);
  return { runId: lease.runId, messageId: "m-" + lease.runId, version };
}

for (const db of process.env.AGENT_HOST_TEST_PG_URL
  ? ["SQLite", "PostgreSQL"]
  : ["SQLite"]) {
  test(
    db +
      " stores an oversized private tool result atomically, replaying one confirmed effect",
    async (t) => {
      const { store, connect } = await database(t, db);
      const lease = await start(store, 2);
      const content = {
        status: "succeeded",
        output: "x".repeat(2 * 1024 * 1024),
      };
      let calls = 0;
      const fn = async () => {
        calls++;
        return content;
      };
      const result = await createToolHandler(store, lease, fn)(call, signal);
      assert.equal(result.status, "succeeded");
      assert.equal(result.output.availability, "stored");
      assert.ok(Buffer.byteLength(JSON.stringify(result)) < 512 * 1024);
      await store.close();
      const next = await connect();
      assert.deepEqual(
        await createToolHandler(next, lease, fn)(call, signal),
        result,
      );
      assert.equal(calls, 1);
      const ref = result.output.contentRef;
      const row = await next.results.readResult(sender, ref);
      assert.deepEqual(row.content, content);
      assert.equal(row.bytes, Buffer.byteLength(JSON.stringify(content)));
      await assert.rejects(
        next.results.readResult({ ...sender, ownerId: "elsewhere" }, ref),
        notFound,
      );
      await assert.rejects(
        next.results.readResult(sender, { ...ref, version: "2" }),
        notFound,
      );
      const selected = await close(next, lease, "total");
      assert.deepEqual(await next.results.listVersions(sender, lease), []);
      assert.ok(JSON.stringify(await next.history(sender)).length < 4096);
      await assert.rejects(
        next.results.previewAnswerShare(sender, { ...selected, files: [ref] }),
        notFound,
      );
    },
  );

  test(
    db +
      " one immutable answer version and one file, recipient-only, exactly scoped and revocable",
    async (t) => {
      const { store, connect } = await database(t, db);
      const a = store.results,
        b = (await connect()).results;
      const first = await close(store, await start(store, 1), "FIRST_PRIVATE");
      const lease = await start(store, 2);
      await a.publishResult(lease, file);
      await a.publishResult(lease, file);
      await assert.rejects(
        a.publishResult(lease, { ...file, content: "changed" }),
        conflict,
      );
      await a.publishResult(lease, {
        ...file,
        resourceId: "not-selected",
        content: "PRIVATE",
      });
      const target = await close(store, lease, "only the selected answer");
      await close(store, await start(store, 3), "THIRD_PRIVATE");
      const selected = { ...target, files: [selection] };
      const preview = await a.previewAnswerShare(sender, selected);
      const versions = await a.listVersions(sender, selected);
      assert.deepEqual(
        versions.map((row) => row.resourceId),
        ["not-selected", "sheet"],
      );
      assert.ok(versions.every((row) => !("content" in row)));
      await assert.rejects(
        a.listVersions({ ...sender, ownerId: "other" }, selected),
        notFound,
      );
      const batch = await b.summaries(sender, [target.runId, first.runId]);
      assert.deepEqual(
        batch.map((row) => row.runId),
        [target.runId, first.runId],
      );
      assert.deepEqual(
        batch.map((row) => row.delivery),
        ["complete", "complete"],
      );
      assert.deepEqual(
        batch.map((row) => row.files),
        [versions, []],
      );
      assert.deepEqual(await b.summaries(sender, []), []);
      await assert.rejects(b.summaries(sender, ["unknown"]), notFound);
      await assert.rejects(
        b.summaries(sender, [first.runId, first.runId]),
        notFound,
      );
      await assert.rejects(b.summaries(sender, Array(101).fill("too-many")), {
        code: "INVALID_INPUT",
      });
      assert.equal(preview.text, "only the selected answer");
      assert.equal(preview.files.length, 1);
      assert.equal(preview.files[0].content, undefined);
      assert.equal(preview.files[0].bytes, Buffer.byteLength(file.content));
      const input = { ...selected, ...click, expiresAt: Date.now() + 60_000 };
      await assert.rejects(
        a.previewAnswerShare(sender, { ...selected, version: first.version }),
        notFound,
      );
      await assert.rejects(
        a.previewAnswerShare(sender, {
          ...selected,
          messageId: first.messageId,
        }),
        notFound,
      );
      await assert.rejects(
        a.createAnswerShare(sender, { ...input, expiresAt: 1 }),
        { code: "EXPIRED" },
      );
      const [shared, duplicate] = await Promise.all([
        a.createAnswerShare(sender, input),
        b.createAnswerShare(sender, input),
      ]);
      assert.deepEqual(shared, duplicate);
      const link = { shareId: shared.shareId };
      assert.deepEqual(shared, {
        ...preview,
        ...link,
        expiresAt: input.expiresAt,
      });
      await assert.rejects(
        a.createAnswerShare(sender, { ...input, recipientId: "other" }),
        conflict,
      );
      const fourth = await start(store, 4);
      await a.publishResult(fourth, {
        ...file,
        version: "8",
        content: "FOURTH_PRIVATE",
      });
      await close(store, fourth, "FOURTH_PRIVATE");
      const routing = await b.resolveShare({
        ...link,
        actorId: viewer.actorId,
      });
      assert.deepEqual(routing.files, [selection]);
      assert.equal(routing.text, undefined);
      assert.deepEqual(await b.readShare(viewer, link), shared);
      const download = { ...link, ...selection };
      assert.equal(
        (await b.readSharedFile(viewer, download)).content,
        file.content,
      );
      await assert.rejects(
        b.readSharedFile(viewer, { ...download, version: "8" }),
        notFound,
      );
      await assert.rejects(
        b.readSharedFile(viewer, { ...download, resourceId: "not-selected" }),
        notFound,
      );
      await assert.rejects(
        b.readShare({ ...viewer, sessionId: "other" }, link),
        notFound,
      );
      await assert.rejects(b.readShare(sender, link), notFound);
      await assert.rejects(
        b.resolveShare({ ...link, actorId: "other" }),
        notFound,
      );
      await assert.rejects(b.revokeShare(viewer, link), notFound);
      assert.deepEqual(
        await a.revokeShare(sender, link),
        await b.revokeShare(sender, link),
      );
      await assert.rejects(a.createAnswerShare(sender, input), notFound);
      await assert.rejects(b.readSharedFile(viewer, download), notFound);
      await assert.rejects(b.readShare(viewer, link), notFound);
      await assert.rejects(
        b.resolveShare({ ...link, actorId: viewer.actorId }),
        notFound,
      );
    },
  );

  test(
    db +
      " final delivery requires the exact background result, acknowledged input and a later confirmed answer",
    async (t) => {
      const { store, connect } = await database(t, db);
      const lease = await start(store, 2),
        api = store.results;
      const task = {
        taskId: "report",
        required: true,
        deadline: Date.now() + 60_000,
      };
      await api.registerTask(lease, task);
      await api.registerTask(lease, {
        ...task,
        taskId: "other",
        required: false,
      });
      const state = () => api.delivery(sender, lease);
      assert.equal((await state()).delivery, "waiting");
      await store.commit(
        lease,
        {
          ...lease,
          scope: "run",
          runtimeSequence: "1",
          type: "message.completed",
          data: {},
        },
        [answer(lease.runId, "early draft", "draft")],
      );
      await api.completeTask(lease, {
        taskId: task.taskId,
        status: "succeeded",
        result: file,
      });
      const consumed = {
        taskId: task.taskId,
        inputId: "model-2",
        result: selection,
      };
      await assert.rejects(
        api.consumeTask(lease, {
          ...consumed,
          result: { ...selection, version: "8" },
        }),
        conflict,
      );
      const actual = (
        await api.readResult(sender, { ...selection, runId: lease.runId })
      ).content;
      await api.consumeTask(lease, consumed);
      await api.consumeTask(lease, consumed);
      const final = await close(
        store,
        lease,
        "Result " + actual.split(",").at(-1),
      );
      const reopened = (await connect()).results;
      assert.equal((await state()).delivery, "partial");
      await assert.rejects(
        reopened.previewAnswerShare(sender, final),
        notFound,
      );
      const proof = { taskId: task.taskId, ...final, result: selection };
      await assert.rejects(
        reopened.confirmTaskAnswer(lease, {
          ...proof,
          version: "2",
          messageId: "draft",
        }),
        conflict,
      );
      await assert.rejects(
        reopened.confirmTaskAnswer(lease, {
          ...proof,
          result: { ...selection, version: "8" },
        }),
        conflict,
      );
      await reopened.confirmTaskAnswer(lease, proof);
      assert.equal((await state()).delivery, "complete");
      assert.equal(
        (await api.previewAnswerShare(sender, final)).text,
        "Result 17",
      );
    },
  );

  test(
    db +
      " a late result leaves the closed answer unchanged and an unknown effect prevents automatic resumption",
    async (t) => {
      const { store, connect } = await database(t, db);
      const lease = await start(store, 2);
      await store.results.registerTask(lease, {
        taskId: "late",
        required: true,
        deadline: Date.now() + 60_000,
      });
      await store.claimTool(lease, call);
      const draft = await close(store, lease, "unfinished");
      const other = await connect();
      const before = await other.history(sender);
      const report = { taskId: "late", status: "succeeded", result: file };
      await other.results.completeTask(lease, report);
      await assert.rejects(
        other.results.completeTask(lease, { taskId: "late", status: "failed" }),
        conflict,
      );
      await assert.rejects(
        other.results.consumeTask(lease, { ...report, inputId: "stale" }),
        { code: "STALE_LEASE" },
      );
      assert.equal(
        (await other.results.delivery(sender, lease)).canResume,
        false,
      );
      await other.reconcileTool(lease, call.operationId, "succeeded");
      const status = await other.results.delivery(sender, lease);
      assert.equal(status.delivery, "partial");
      assert.equal(status.canResume, true);
      assert.deepEqual(await other.history(sender), before);
      await assert.rejects(
        other.results.previewAnswerShare(sender, draft),
        notFound,
      );
    },
  );
}

test("SQLite content I/O failure preserves the confirmed effect, no replayed write", async (t) => {
  const { store, path } = await database(t, "SQLite");
  const other = new DatabaseSync(path);
  t.after(() => other.close());
  const lease = await start(store, 2);
  other.exec(`CREATE TRIGGER result_outage BEFORE INSERT ON ak_host_v1_results
    BEGIN SELECT RAISE(ABORT,'simulated I/O failure'); END`);
  let writes = 0;
  const fn = createToolHandler(store, lease, () => {
    writes++;
    return { status: "succeeded", output: "a".repeat(524288) };
  });
  const saved = await fn(call, signal);
  assert.deepEqual(saved, {
    status: "succeeded",
    output: { availability: "unavailable" },
  });
  assert.deepEqual(await fn(call, signal), saved);
  assert.equal(writes, 1);
  assert.equal(
    other.prepare("SELECT count(*) AS n FROM ak_host_v1_results").get().n,
    0,
  );
  const answer = await close(store, lease, "already exported");
  const delivery = await store.results.delivery(sender, lease);
  assert.equal(delivery.unavailableResults, true);
  assert.equal(delivery.unconfirmedTools, false);
  assert.equal(delivery.delivery, "partial");
  await assert.rejects(
    store.results.previewAnswerShare(sender, answer),
    notFound,
  );
});

test("malformed, expired, empty and incomplete shares never fall back to a larger scope", async (t) => {
  const { store, path } = await database(t, "SQLite");
  const api = store.results;
  const first = await start(store, 1);
  await api.publishResult(first, file);
  const answer = await close(store, first, "confirmed");
  const input = {
    ...answer,
    ...click,
    files: [selection],
    expiresAt: Date.now() + 60000,
  };
  for (const bad of [
    { messageId: undefined },
    { version: undefined },
    { recipientId: null },
    { expiresAt: null },
    { files: [null] },
    { files: [selection, selection] },
    { files: [{ resourceId: "sheet" }] },
  ]) {
    await assert.rejects(api.createAnswerShare(sender, { ...input, ...bad }), {
      code: "INVALID_INPUT",
    });
  }
  await assert.rejects(
    api.createAnswerShare({ ...sender, actorId: undefined }, input),
    { code: "INVALID_INPUT" },
  );
  const link = await api.createAnswerShare(sender, input);
  const control = new DatabaseSync(path);
  try {
    control
      .prepare(
        "UPDATE ak_host_v1_answer_shares SET expires_at=1 WHERE share_id=?",
      )
      .run(link.shareId);
  } finally {
    control.close();
  }
  await assert.rejects(api.readShare(viewer, link), notFound);
  await assert.rejects(
    api.readSharedFile(viewer, { ...link, ...selection }),
    notFound,
  );
  await assert.rejects(
    api.resolveShare({ ...link, actorId: viewer.actorId }),
    notFound,
  );
  const second = await start(store, 2);
  await store.finish(second, "succeeded");
  assert.equal((await api.delivery(sender, second)).delivery, "partial");
  const third = await start(store, 3);
  await store.finish(third, "interrupted", [
    {
      runId: third.runId,
      type: "message.completed",
      data: { role: "assistant", messageId: "partial", text: "only part" },
    },
  ]);
  assert.equal((await api.delivery(sender, third)).canResume, true);
  await assert.rejects(
    api.previewAnswerShare(sender, {
      runId: third.runId,
      messageId: "partial",
      version: String((await store.history(sender)).cursor),
    }),
    notFound,
  );
});

test("a process lost after tool commit cannot duplicate an effect even before acknowledgement", async (t) => {
  const { store, path, connect } = await database(t, "SQLite");
  const lease = await start(store, 2);
  const tools = new URL("../bindings/host/dist/tools.mjs", import.meta.url);
  const db = new URL("../bindings/host/dist/storage/store.mjs", import.meta.url);
  const killed = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import {openSqliteStore} from ${JSON.stringify(db.href)};
    import {createToolHandler} from ${JSON.stringify(tools.href)};
    const s=await openSqliteStore(${JSON.stringify(path)});
    const settle=s.settleLargeTool;
    s.settleLargeTool=async (...args)=>{await settle(...args);process.kill(process.pid,"SIGKILL");};
    const invoke=()=>({status:"succeeded",output:"x".repeat(1048576)});
    await createToolHandler(s,${JSON.stringify(lease)},invoke)(${JSON.stringify(call)},new AbortController().signal);
  `,
    ],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.equal(killed.signal, "SIGKILL", killed.stderr);
  const next = await connect();
  let repeated = false;
  const recovered = await createToolHandler(next, lease, () => {
    repeated = true;
  })(call, signal);
  assert.equal(repeated, false);
  assert.equal(recovered.status, "succeeded");
  const row = await next.results.readResult(
    sender,
    recovered.output.contentRef,
  );
  assert.equal(row.content.output.length, 1048576);
});

test("workspace service checks recipient, space, version permissions and revocation for every read", async (t) => {
  const { createAgentHost, createWorkspaceService } =
    await import("../bindings/host/dist/index.mjs");
  const { store } = await database(t, "SQLite");
  const lease = await start(store, 2);
  await store.results.publishResult(lease, file);
  await store.results.publishResult(lease, {
    ...file,
    resourceId: "private",
    content: "exclude",
  });
  const selected = await close(store, lease, "public");
  const host = await createAgentHost({
    store,
    configure: () => null,
    createClient: () => {
      throw Error("read-only test");
    },
  });
  let allowed = true;
  const service = createWorkspaceService({
    host,
    authorize: (scope, action, p) => {
      if (scope.actorId === viewer.actorId)
        return (
          allowed &&
          ["readShare", "readSharedFile"].includes(action) &&
          p.share?.recipientId === viewer.actorId
        );
      return (
        scope.actorId === sender.actorId &&
        (action !== "readResult" || p.resourceId === "sheet")
      );
    },
  });
  try {
    const sessionId = sender.sessionId;
    const page = await service.call(sender, "readTurnWindow", { sessionId });
    assert.equal(page.items[0].delivery, "complete");
    assert.deepEqual(
      page.items[0].files.map((f) => f.resourceId),
      ["sheet"],
    );
    const request = { sessionId, ...selected, files: [selection] };
    await assert.rejects(
      service.call(sender, "previewAnswerShare", {
        ...request,
        files: [{ resourceId: "private", version: "7" }],
      }),
      { code: "DENIED" },
    );
    const preview = await service.call(sender, "previewAnswerShare", request);
    const { shareId } = await service.call(sender, "createAnswerShare", {
      ...request,
      ...click,
      expiresAt: Date.now() + 60000,
    });
    assert.equal(
      (await service.call(viewer, "readShare", { shareId })).text,
      preview.text,
    );
    await assert.rejects(
      service.call({ ...viewer, ownerId: "other" }, "readShare", { shareId }),
      notFound,
    );
    await assert.rejects(
      service.call(viewer, "readResult", {
        sessionId,
        runId: lease.runId,
        ...selection,
      }),
      { code: "DENIED" },
    );
    assert.equal(
      (await service.call(viewer, "readSharedFile", { shareId, ...selection }))
        .content,
      file.content,
    );
    allowed = false;
    await assert.rejects(
      service.call(viewer, "readSharedFile", { shareId, ...selection }),
      { code: "DENIED" },
    );
    await assert.rejects(service.call(viewer, "readShare", { shareId }), {
      code: "DENIED",
    });
    await service.call(sender, "revokeShare", { sessionId, shareId });
    allowed = true;
    await assert.rejects(
      service.call(viewer, "readSharedFile", { shareId, ...selection }),
      notFound,
    );
  } finally {
    await service.close();
    await host.close();
  }
});
