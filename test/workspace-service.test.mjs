import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import {
  createWorkspaceService,
  createWorkspaceApi,
  createAgentHost,
  openPostgresStore,
  openSqliteStore,
} from "../bindings/host/dist/index.mjs";
import { createKernelClient } from "../bindings/node/dist/index.mjs";
const alice = { ownerId: "stable", actorId: "alice" },
  bob = { ...alice, actorId: "bob" };
async function eventually(pred) {
  for (let i = 0; i < 400; i++) {
    const val = await pred();
    if (val) return val;
    await wait(20);
  }
  assert.fail("workspace condition timed out");
}
async function cluster(t, postgres = false) {
  const dir = await mkdtemp(join(tmpdir(), "workspace-api-"));
  const config = join(dir, "k.json");
  const peer = (file) => ({
    command: process.execPath,
    args: [resolve(import.meta.dirname, "fixtures", file)],
  });
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { w: dir },
      policies: {
        p: {
          backends: ["acp-v1", "codex"],
          workspaces: ["w"],
          capabilities: ["approval", "stream", "steer"],
        },
      },
      backends: { "acp-v1": peer("acp-peer.mjs"), codex: peer("codex-peer.mjs") },
      timeoutSeconds: 35,
    }),
  );
  const errors = [],
    instances = [];
  const state = { revoked: new Set(), launches: 0, revision: "cfg1" };
  const ownerId = randomUUID();
  let admin, schema;
  if (postgres) {
    const { Pool } = await import(process.env.AGENT_HOST_TEST_PG_MODULE || "pg");
    admin = new Pool({ connectionString: process.env.AGENT_HOST_TEST_PG_URL });
    schema = "controls_" + ownerId.replaceAll("-", "");
    await admin.query("CREATE SCHEMA " + schema);
  }
  const mk = async () => {
    let pool;
    if (postgres) {
      const { Pool } = await import(process.env.AGENT_HOST_TEST_PG_MODULE || "pg");
      pool = new Pool({
        connectionString: process.env.AGENT_HOST_TEST_PG_URL,
        options: "-c search_path=" + schema,
      });
    }
    const store = pool
      ? await openPostgresStore(pool)
      : await openSqliteStore(join(dir, "state.sqlite"));
    const host = await createAgentHost({
      store,
      createClient: (o) => {
        state.launches++;
        return createKernelClient(o);
      },
      configure: (scope) => ({
        clientOptions: {
          binary:
            process.env.KERNEL_BIN ||
            resolve(import.meta.dirname, "../target/debug/agent-kernel"),
          config,
        },
        execution: {
          workspaceRef: "w",
          policyRef: "p",
          backend: scope.sessionId === "steer" ? "codex" : "acp-v1",
          requiredCapabilities: ["stream"],
        },
      }),
      project: (f) =>
        [
          "message.completed",
          "approval.requested",
          "approval.resolved",
          "input.receipt",
        ].includes(f.type)
          ? [f]
          : [],
      onError: (e) => errors.push(e.message),
    });
    const service = createWorkspaceService({
      host,
      pollMs: 60000,
      authorize: (s, action) =>
        !state.revoked.has(s.actorId) && !state.revoked.has(action + ":" + s.actorId),
      prepareTurn: (_scope, p, settings) => ({
        settings,
        configRevision: state.revision,
        input: p.text,
        references: p.references,
      }),
      onError: (e) => errors.push(e.message),
    });
    instances.push({ host, store, service, pool });
    return {
      host,
      store,
      service,
      call: (method, p = {}, who = alice) => service.call({ ...who, ownerId }, method, p),
    };
  };
  t.after(async () => {
    for (const inst of instances) {
      await inst.service.close();
      await inst.host.close();
      await inst.store.close();
      await inst.pool?.end();
    }
    if (admin) {
      try {
        await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
      } finally {
        await admin.end();
      }
    }
    await rm(dir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  const a = await mk(),
    b = await mk(),
    c = await mk();
  return { a, b, c, state, ownerId };
}
const turn = (sessionId, text, clientRequestId = randomUUID()) => ({
  sessionId,
  text,
  clientRequestId,
});
const check = (server, input, state, actor = alice) =>
  eventually(async () => {
    const r = await server.call(
      "getReceipt",
      { sessionId: input.sessionId, clientRequestId: input.clientRequestId },
      actor,
    );
    return r?.state === state && r;
  });
const dbs = process.env.AGENT_HOST_TEST_PG_URL ? ["SQLite", "PostgreSQL"] : ["SQLite"];
for (const db of dbs) {
  test(
    db +
      " three instances share one admission, recheck approval grants, settle decisions and cancel remotely",
    async (t) => {
      const { a, b, c, state } = await cluster(t, db === "PostgreSQL");
      const input = turn("shared", "permissions", "one");
      const [left, right] = await Promise.all([
        a.call("submitTurn", input),
        a.call("submitTurn", input),
      ]);
      assert.deepEqual(left, right);
      assert.equal(state.launches, 1);
      assert.deepEqual(left, await b.call("submitTurn", input));
      await assert.rejects(c.call("submitTurn", { ...input, text: "changed" }), {
        code: "CONFLICT",
      });
      await assert.rejects(c.call("submitTurn", input, bob), { code: "BUSY" });
      assert.equal(await c.call("getReceipt", input, bob), null);
      const pending = await eventually(async () => {
        const p = await b.call("pendingRequests");
        return p.length === 2 && p;
      });
      const decide = {
        sessionId: "shared",
        runId: left.runId,
        requestId: pending[0].data.requestId,
        type: "approve",
        optionId: "yes",
        clientRequestId: "decision",
      };
      await assert.rejects(b.call("submitControl", { ...decide, optionId: "always" }), {
        code: "DENIED",
      });
      await b.call("submitControl", decide, bob);
      await assert.rejects(
        c.call("submitControl", {
          ...decide,
          optionId: "no",
          clientRequestId: "contradiction",
        }),
        { code: "CONFLICT" },
      );
      state.revoked.add("approve:bob");
      await a.service.flush();
      await check(b, decide, "rejected", bob);
      assert.equal((await b.call("pendingRequests", {}, bob)).length, 0);
      assert.equal((await c.call("pendingRequests")).length, 2);
      await b.call("submitControl", decide);
      await a.service.flush();
      await check(c, decide, "accepted");
      assert.equal((await b.call("pendingRequests")).length, 1);
      const stop = {
        sessionId: "shared",
        type: "cancel",
        runId: left.runId,
        clientRequestId: "stop",
      };
      await c.call("submitControl", stop);
      await a.service.flush();
      await check(b, stop, "accepted");
      assert.equal(
        (await b.call("readTurnWindow", { sessionId: "shared" })).items[0].status,
        "cancelled",
      );
      assert.equal((await c.call("pendingRequests")).length, 0);
      assert.equal(state.launches, 1);
    },
  );
  test(
    db + " frozen versions, cross-instance FIFO admission and delayed retries",
    async (t) => {
      const { a, b, c, state } = await cluster(t, db === "PostgreSQL");
      const req = {
        ...turn("queued", "wait"),
        expectedConfigRevision: "cfg1",
        references: [{ resourceId: "file", version: "7" }],
      };
      const first = await a.call("submitTurn", req);
      const second = { ...turn("queued", "next"), mode: "queue" };
      assert.equal((await b.call("submitTurn", second)).state, "queued");
      await c.service.flush();
      assert.equal(state.launches, 1);
      await assert.rejects(
        b.call("submitTurn", { ...req, references: [{ resourceId: "file", version: "8" }] }),
        { code: "CONFLICT" },
      );
      const cancel = {
        sessionId: req.sessionId,
        runId: first.runId,
        type: "cancel",
        clientRequestId: "stop",
      };
      await b.call("submitControl", cancel);
      await eventually(async () => {
        await a.service.flush();
        return (await b.call("getReceipt", cancel)).state === "accepted";
      });
      await Promise.all([b.service.flush(), c.service.flush()]);
      const saved = await check(a, second, "accepted");
      assert.equal((await c.call("submitTurn", second)).runId, saved.runId);
      assert.equal(state.launches, 2);
      await eventually(async () => !(await c.call("listSessions")).items[0].active);
      const third = { ...turn("queued", "new default"), mode: "queue" };
      await b.call("submitTurn", third);
      state.revision = "cfg2";
      await a.service.flush();
      await check(b, third, "rejected");
      assert.deepEqual(await c.call("submitTurn", req), first);
      await assert.rejects(b.call("submitTurn", { ...req, clientRequestId: "another" }), {
        code: "CONFLICT",
      });
      assert.equal(state.launches, 2);
    },
  );
}
test("Codex turn receipt stays on the original running turn and an unknown is not a retry", async (t) => {
  const { a, b } = await cluster(t);
  const { runId } = await a.call("submitTurn", turn("steer", "hold"));
  const info = await eventually(async () => {
    const x = await a.call("describeSession", { sessionId: "steer" });
    return x.expectedTurnId && x;
  });
  const steer = {
    ...turn("steer", "add instructions"),
    type: "steer",
    runId,
    expectedTurnId: info.expectedTurnId,
  };
  for (const [p, state] of [
    [{ ...steer, expectedTurnId: "other", clientRequestId: "wrong" }, "expired"],
    [steer, "accepted"],
    [{ ...steer, text: "wrong reply", clientRequestId: "ambiguous" }, "unconfirmed"],
    [{ ...steer, text: "reject", clientRequestId: "rejected" }, "rejected"],
  ]) {
    await b.call("submitControl", p);
    await a.service.flush();
    await check(b, p, state);
    assert.equal((await b.call("submitControl", p)).state, state);
  }
});
test("HTTP accepts no browser identity, unknown fields or unsupported file snapshots", async (t) => {
  const { a, state } = await cluster(t);
  const svc = createWorkspaceService({ host: a.host, authorize: () => !state.revoked.size });
  const server = createServer(
    createWorkspaceApi({ service: svc, authenticate: () => alice }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await svc.close();
  });
  const send = (body) =>
    fetch("http://127.0.0.1:" + server.address().port + "/workspace/submitTurn", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  const req = turn("api", "demo");
  assert.equal((await send({ ...req, ownerId: "other" })).status, 403);
  assert.equal((await send({ ...req, invalid: true })).status, 422);
  assert.equal(
    (await send({ ...req, references: [{ resourceId: "x", version: "1" }] })).status,
    422,
  );
  assert.equal(state.launches, 0);
  const r = await send(req);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).state, "accepted");
  state.revoked.add("alice");
  assert.equal((await send(req)).status, 403);
});

test("Authorization is rechecked before publishing SSE data and when a session grant is lost", async (t) => {
  const { createHostApi } = await import("../bindings/host/dist/index.mjs");
  let valid = true;
  const fake = {
    sessions: async () => [{ sessionId: "allowed" }, { sessionId: "denied" }],
    history: async () => ({ events: [] }),
    async *pages() {
      yield { events: [{ sequence: 1, text: "visible" }] };
      valid = false;
      yield { events: [{ sequence: 2, text: "not-public" }] };
    },
  };
  const server = createServer(
    createHostApi({
      host: fake,
      authenticate: () => (valid ? "alice" : "bob"),
      authorize: (s) => s.sessionId === "allowed",
    }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = "http://127.0.0.1:" + server.address().port;
  assert.deepEqual((await (await fetch(url + "/sessions")).json()).sessions, [
    { sessionId: "allowed" },
  ]);
  assert.equal((await fetch(url + "/history?sessionId=denied")).status, 403);
  const stream = await (await fetch(url + "/events?sessionId=allowed")).text();
  assert.match(stream, /visible/);
  assert.doesNotMatch(stream, /not-public/);
});
for (const db of dbs) {
  test(
    db +
      " continuation uses the latest verified checkpoint exactly once and retains the original question",
    async (t) => {
      const { a, b, c, state, ownerId } = await cluster(t, db === "PostgreSQL");
      const who = { ownerId, actorId: "alice" },
        sessionId = "recover";
      const lease = {
        ownerId,
        sessionId,
        runId: "truncated",
        executionId: "exec",
        epoch: "1",
      };
      await a.store.begin({
        ...lease,
        clientRequestId: "initial",
        input: "question",
        questionId: "q1",
        actorId: "alice",
        events: [
          {
            type: "message.completed",
            data: { role: "user", text: "original question", messageId: "u" },
          },
          {
            type: "message.completed",
            data: { role: "assistant", text: "partial", messageId: "a" },
          },
        ],
      });
      await a.store.finish(lease, "interrupted", [
        {
          type: "run.status",
          data: { status: "interrupted", code: "answer.incomplete.length" },
        },
      ]);
      const request = { ...turn(sessionId, "continue"), resumeRunId: lease.runId };
      await assert.rejects(a.call("submitTurn", request), { code: "UNSUPPORTED" });
      let allowed = false;
      const service = createWorkspaceService({
        host: b.host,
        authorize: (_, action) => action !== "resume" || allowed,
        prepareResume: (_, prior, settings) => {
          assert.equal(prior.turn.question, "original question");
          assert.equal(prior.turn.answer, "partial");
          return { input: "continued", settings, checkpointId: "checkpoint-1" };
        },
      });
      t.after(() => service.close());
      const submit = (p) => service.call(who, "submitTurn", p);
      await assert.rejects(submit(request), { code: "DENIED" });
      allowed = true;
      await assert.rejects(submit({ ...request, mode: "queue" }), { code: "UNSUPPORTED" });
      const [x, y] = await Promise.all([submit(request), submit(request)]);
      assert.deepEqual(x, y);
      assert.equal(x.questionId, "q1");
      assert.equal(state.launches, 1);
      await eventually(async () => !(await c.call("listSessions")).items[0].active);
      await assert.rejects(submit({ ...request, clientRequestId: "attempt-2" }), {
        code: "CONFLICT",
      });
      const page = await a.call("readTurnWindow", { sessionId });
      assert.equal(page.items.length, 1);
      assert.equal(page.items[0].question, "original question");
      assert.equal(page.items[0].runId, x.runId);
      assert.equal(page.items[0].status, "succeeded");
      assert.equal(
        (await a.store.history({ ownerId, sessionId })).events.filter(
          (e) => e.data?.text === "partial",
        ).length,
        1,
      );
    },
  );
  test(
    db +
      " queued prompts reject changed resources and revoked access, even when the policy revision is unchanged",
    async (t) => {
      const { a, state, ownerId } = await cluster(t, db === "PostgreSQL");
      let visible = true,
        body = "immutable";
      const service = createWorkspaceService({
        host: a.host,
        pollMs: 60000,
        authorize: () => true,
        visibleSessionIds: () => (visible ? ["allowed"] : []),
        prepareTurn: (_, p, settings) => ({
          settings,
          input: p.text + body,
          references: p.references,
          configRevision: "cfg",
        }),
      });
      t.after(() => service.close());
      const who = { ownerId, actorId: "alice" };
      const request = {
        ...turn("allowed", "read"),
        mode: "queue",
        references: [{ resourceId: "f", version: "7" }],
      };
      const submit = (p) => service.call(who, "submitTurn", p);
      await submit(request);
      body = "changed";
      await service.flush();
      assert.equal((await a.call("getReceipt", request)).state, "rejected");
      const revoke = { ...request, clientRequestId: "new" };
      await submit(revoke);
      visible = false;
      await assert.rejects(service.call(who, "getReceipt", revoke), { code: "DENIED" });
      await service.flush();
      assert.equal((await a.call("getReceipt", revoke)).state, "rejected");
      assert.equal(state.launches, 0);
    },
  );
}
test("chosen model and skill versions are resolved on the server and cannot silently change", async (t) => {
  const { a, state, ownerId } = await cluster(t);
  const who = { ownerId, actorId: "alice" },
    p = {
      ...turn("pinned", "extract"),
      modelId: "m1",
      skills: [{ skillId: "table", version: "7" }],
    };
  const service = createWorkspaceService({
    host: a.host,
    authorize: () => true,
    prepareTurn: (_, req, settings) => ({
      input: req.text,
      settings: { ...settings, execution: { ...settings.execution, model: "m1" } },
      skills: [{ skillId: "table", version: "7" }],
    }),
  });
  t.after(() => service.close());
  const submit = (request) => service.call(who, "submitTurn", request);
  await assert.rejects(submit({ ...p, modelId: "m2" }), { code: "CONFLICT" });
  await assert.rejects(submit({ ...p, skills: [{ skillId: "table", version: "8" }] }), {
    code: "CONFLICT",
  });
  assert.equal(state.launches, 0);
  const receipt = await submit(p);
  assert.deepEqual(receipt.skills, p.skills);
  assert.equal(receipt.modelId, "m1");
  assert.deepEqual(await submit(p), receipt);
  assert.equal(state.launches, 1);
  await eventually(async () => !(await a.call("listSessions")).items[0].active);
});
