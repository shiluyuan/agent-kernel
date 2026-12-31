import { createServer } from "node:http";
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createAgentHost,
  createWorkspaceService,
  createWorkspaceSupervisor,
  createToolHandler,
  openSqliteStore,
  openPostgresStore,
} from "../bindings/host/dist/index.mjs";
import { createKernelClient, createKernelTelemetry } from "../bindings/node/dist/index.mjs";
import { setup, scope as registry, tool } from "./support/extensions.mjs";
const user = { ownerId: "org", actorId: "writer", sessionId: "session" };
const reviewer = { ...user, actorId: "reviewer" };
const target = { sessionId: user.sessionId, runId: "r1" };
const signal = new AbortController().signal;
const call = {
  executionId: "exec1",
  epoch: "1",
  tool: "pay",
  input: { amount: 13 },
  operationId: "op",
  callId: "call",
};
const proposal = {
  name: "日报",
  useWhen: "每天",
  steps: ["按日期检索数据", "核对总计"],
  outputs: ["日报 CSV"],
  acceptance: ["总计与来源一致"],
};
async function connect(t, db) {
  const root = await mkdtemp(join(tmpdir(), "ak-supervision-"));
  const stores = [];
  let open, pool, admin, schema;
  if (db === "PostgreSQL") {
    const { Pool } = await import(process.env.AGENT_HOST_TEST_PG_MODULE || "pg");
    const connectionString = process.env.AGENT_HOST_TEST_PG_URL;
    schema = "supervisor_" + randomUUID().replaceAll("-", "");
    admin = new Pool({ connectionString });
    await admin.query("CREATE SCHEMA " + schema);
    pool = new Pool({ connectionString, options: "-c search_path=" + schema });
    open = () => openPostgresStore(pool);
  } else open = () => openSqliteStore(join(root, "host.sqlite"));
  t.after(async () => {
    await Promise.all(stores.map((s) => s.close()));
    await rm(root, { force: true, recursive: true });
    if (pool) {
      await pool.end();
      try {
        await admin.query("DROP SCHEMA " + schema + " CASCADE");
      } finally {
        await admin.end();
      }
    }
  });
  return async () => {
    const store = await open();
    stores.push(store);
    return store;
  };
}
async function begin(store, k = 1) {
  return (
    await store.begin({
      ...user,
      executionId: "exec" + k,
      epoch: "1",
      runId: "r" + k,
      clientRequestId: "begin" + k,
      input: "private submission",
      events: [
        {
          type: "message.completed",
          runId: "r" + k,
          data: { role: "user", messageId: "u", text: "sensitive prompt" },
        },
      ],
    })
  ).lease;
}
async function finish(store, lease) {
  await store.finish(lease, "succeeded", [
    {
      type: "message.completed",
      runId: lease.runId,
      data: {
        messageId: "assistant",
        role: "assistant",
        text: "private answer",
      },
    },
  ]);
}
async function waitFor(fn) {
  for (let i = 0; i < 200; i++) {
    const result = await fn();
    if (result) return result;
    await wait(25);
  }
  assert.fail("timed out");
}
const dbs = process.env.AGENT_HOST_TEST_PG_URL ? ["SQLite", "PostgreSQL"] : ["SQLite"];
for (const db of dbs) {
  test(db + " supervisor checks pending claims even without policy hooks", async (t) => {
    const open = await connect(t, db),
      store = await open(),
      lease = await begin(store);
    let writes = 0;
    const supervisor = createWorkspaceSupervisor({ store, authorize: () => true });
    const invoke = supervisor.protectTool(() => {
      writes++;
      return { status: "succeeded" };
    });
    await assert.rejects(invoke(call, signal, lease), { code: "CONFLICT" });
    const handler = createToolHandler(store, lease, invoke);
    assert.equal((await handler(call, signal)).status, "succeeded");
    await assert.rejects(invoke(call, signal, lease), { code: "CONFLICT" });
    assert.equal(writes, 1);
  });
  test(db + " only the current request hash and reservation may settle an unknown write", async (t) => {
    const store = await (await connect(t, db))();
    const lease = await begin(store);
    await store.claimTool(lease, call);
    await finish(store, lease);
    const audit = store.supervisor;
    const [issue] = await audit.issues(user, lease.runId);
    assert.equal(await audit.reserve({ ...issue, requestHash: "wrong" }, 5000), null);
    const ticket = await audit.reserve(issue, 5000);
    for (const invalid of [{ requestHash: "wrong" }, { token: "expired" }]) {
      const other = { ...ticket, ...invalid };
      assert.equal(await audit.current(other), false);
      assert.equal(await audit.settle(other, { status: "succeeded" }), false);
    }
    assert.equal(await audit.current(ticket), true);
    assert.equal(await audit.settle(ticket, { status: "failed", output: "x".repeat(524288) }), true);
    assert.equal(await audit.current(ticket), false);
    assert.deepEqual(await store.toolReceipt(lease, call.operationId), {
      status: "failed", result: { status: "failed", output: { availability: "unavailable" } },
    });
  });

  for (const keyed of [true, false]) {
    test(
      db +
        " recovered worker cannot write after delayed tool authorization " +
        (keyed ? "with a business key" : "without a business key"),
      { timeout: 15000 },
      async (t) => {
        const open = await connect(t, db),
          worker = await open(),
          standby = await open(),
          lease = await begin(worker);
        const checking = Promise.withResolvers(),
          resume = Promise.withResolvers();
        let checks = 0,
          writes = 0;
        const supervisor = createWorkspaceSupervisor({
          store: worker,
          authorize: () => true,
          effectKey: keyed ? () => "order-7" : undefined,
          async allowTool() {
            if (++checks === (keyed ? 2 : 1)) {
              checking.resolve();
              await resume.promise;
            }
            return true;
          },
        });
        const invoke = supervisor.protectTool(() => {
          writes++;
          return { status: "succeeded" };
        });
        const pending = createToolHandler(worker, lease, invoke)(call, signal);
        await checking.promise;
        assert.deepEqual(await standby.recover({ before: Number.MAX_SAFE_INTEGER }), [lease]);
        const replacement = await begin(standby, 2);
        resume.resolve();
        await assert.rejects(pending, { code: "STALE_LEASE" });
        assert.equal(writes, 0);
        assert.deepEqual(await standby.toolReceipt(lease, "op"), { status: "unknown" });
        assert.deepEqual((await standby.history(user)).active, replacement);
      },
    );
  }
  test(
    db +
      " settled downstream write with lost response is queried once after restart, never written twice",
    async (t) => {
      const open = await connect(t, db),
        store = await open();
      const lease = await begin(store);
      let writes = 0,
        reads = 0,
        receiptKey;
      const settings = {
        authorize: () => true,
        effectKey: () => "order-7",
        lookupReceipt: async (_s, ticket) => {
          reads++;
          assert.equal(ticket.receiptKey, receiptKey);
          assert.equal(ticket.operationId, "op");
          await wait(40);
          return { receiptKey, status: "succeeded", output: "done" };
        },
      };
      const first = createWorkspaceSupervisor({ ...settings, store });
      const invoke = async (_call, _signal, _lease, key) => {
        writes++;
        receiptKey = key;
        throw Error("lost response");
      };
      const handler = createToolHandler(store, lease, first.protectTool(invoke));
      assert.equal((await handler(call, signal)).status, "unknown");
      assert.equal((await handler(call, signal)).status, "unknown");
      assert.match(receiptKey, /^[a-f0-9]{64}$/);
      assert.equal((await handler({ ...call, operationId: "new" }, signal)).status, "denied");
      assert.equal(writes, 1);
      await finish(store, lease);
      assert.equal((await store.results.delivery(user, target)).delivery, "partial");
      await store.close();
      const b = await open(),
        c = await open();
      const readers = [b, c].map((store) =>
        createWorkspaceSupervisor({ ...settings, store }),
      );
      await assert.rejects(
        readers[0].call({ ...user, ownerId: "foreign" }, "reconcileRun", target),
        { code: "NOT_FOUND" },
      );
      await assert.rejects(
        readers[0].call(user, "reconcileRun", { ...target, status: "succeeded" }),
        { code: "UNSUPPORTED" },
      );
      const reports = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          readers[i % 2].call(user, "reconcileRun", target),
        ),
      );
      assert.equal(reads, 1);
      assert.equal(writes, 1);
      assert.equal(
        reports.reduce((n, r) => n + r.resolved, 0),
        1,
      );
      assert.equal((await b.results.delivery(user, target)).delivery, "complete");
      assert.deepEqual((await c.toolReceipt(lease, "op")).result, {
        status: "succeeded",
        output: "done",
      });
      const l2 = await begin(c, 2);
      const duplicate = createToolHandler(c, l2, readers[1].protectTool(invoke));
      assert.equal(
        (
          await duplicate(
            { ...call, executionId: l2.executionId, operationId: "across-runs" },
            signal,
          )
        ).status,
        "denied",
      );
      assert.equal(writes, 1);
    },
  );
  test(
    db +
      " reconciliation rechecks access, matches the original ticket and ignores late responses",
    async (t) => {
      const store = await (await connect(t, db))(),
        lease = await begin(store);
      await store.claimTool(lease, call);
      await store.finish(lease, "interrupted");
      let allowed = true,
        mode = "mismatch";
      const warnings = [];
      const supervisor = createWorkspaceSupervisor({
        store,
        authorize: () => allowed,
        warn: (code) => warnings.push(code),
        retry: { timeoutMs: 35, maxAttempts: 1 },
        lookupReceipt: async (_s, { receiptKey }) => {
          if (mode === "mismatch") receiptKey = "wrong";
          if (mode === "timeout") await wait(85);
          if (mode === "deny") allowed = false;
          return {
            receiptKey,
            status: "succeeded",
            output: mode === "large" ? "x".repeat(2 * 1024 * 1024) : "private",
          };
        },
      });
      const reconcile = () => supervisor.call(user, "reconcileRun", target);
      assert.equal((await reconcile()).remaining, 1);
      mode = "timeout";
      assert.equal((await reconcile()).remaining, 1);
      await wait(90);
      assert.equal((await store.toolReceipt(lease, "op")).status, "unknown");
      mode = "deny";
      await assert.rejects(reconcile(), { code: "DENIED" });
      assert.equal((await store.toolReceipt(lease, "op")).status, "unknown");
      mode = "large";
      allowed = true;
      assert.equal((await reconcile()).resolved, 1);
      const receipt = await store.toolReceipt(lease, "op");
      assert.equal(receipt.result.output.availability, "stored");
      assert.equal(receipt.result.output.contentRef.runId, "r1");
      assert.deepEqual(warnings, ["receipt_mismatch", "receipt_timeout"]);
    },
  );
  test(
    db +
      " custom delivery checks gate shares and two-person skill review without including raw answers",
    async (t) => {
      const open = await connect(t, db),
        store = await open(),
        lease = await begin(store);
      const asset = {
        resourceId: "report",
        version: "7",
        name: "report.csv",
        mediaType: "text/csv",
        content: "private file",
      };
      await store.results.publishResult(lease, asset);
      await finish(store, lease);
      let revision = "v1",
        version = "8",
        quality = "waiting";
      const supervisor = createWorkspaceSupervisor({
        store,
        authorize: (s, action) => action !== "reviewSkill" || s.actorId !== "stranger",
        requirements: () => ({
          revision,
          files: [
            {
              id: "report",
              resourceId: "report",
              version,
              mediaType: "text/csv",
              minBytes: 3,
            },
          ],
          criteria: [{ id: "totals", state: quality }],
        }),
      });
      const host = await createAgentHost({
        store,
        supervisor,
        createClient: () => assert.fail(),
        configure: () => null,
      });
      const service = createWorkspaceService({ host, authorize: () => true });
      t.after(async () => {
        await service.close();
        await host.close();
      });
      const check = () => service.call(user, "checkDelivery", target);
      const share = { ...target, messageId: "assistant", version: "2" };
      const draft = { ...target, proposal, clientRequestId: "same" };
      assert.deepEqual(
        (await check()).checks.map((x) => x.state),
        ["passed", "failed", "waiting"],
      );
      await assert.rejects(service.call(user, "previewAnswerShare", share), {
        code: "CONFLICT",
      });
      await assert.rejects(service.call(user, "draftSkill", draft), { code: "CONFLICT" });
      quality = "passed";
      version = "7";
      assert.equal((await check()).passed, true);
      assert.equal(
        (await service.call(user, "previewAnswerShare", share)).text,
        "private answer",
      );
      const initial = await service.call(user, "draftSkill", draft);
      assert.equal(initial.state, "pending");
      assert.ok(!/private|sensitive/.test(JSON.stringify(initial)));
      assert.deepEqual(await service.call(user, "draftSkill", draft), initial);
      await assert.rejects(
        service.call(user, "draftSkill", {
          ...draft,
          proposal: { ...proposal, name: "different" },
        }),
        { code: "CONFLICT" },
      );
      const request = {
        sessionId: user.sessionId,
        draftId: initial.draftId,
        revision: initial.revision,
        approve: true,
      };
      await assert.rejects(service.call(user, "reviewSkill", request), { code: "DENIED" });
      await assert.rejects(
        service.call({ ...user, actorId: "stranger" }, "reviewSkill", request),
        { code: "DENIED" },
      );
      revision = "v2";
      await assert.rejects(service.call(reviewer, "reviewSkill", request), {
        code: "CONFLICT",
      });
      revision = "v1";
      const approved = await service.call(reviewer, "reviewSkill", request);
      assert.equal(approved.state, "approved");
      assert.equal(approved.reviewerId, "reviewer");
      assert.deepEqual(await service.call(reviewer, "reviewSkill", request), approved);
      await assert.rejects(
        service.call(reviewer, "reviewSkill", { ...request, approve: false }),
        { code: "CONFLICT" },
      );
      const other = await open();
      assert.deepEqual(await other.supervisor.draft(user, initial.draftId), approved);
      await assert.rejects(
        other.supervisor.draft({ ...user, ownerId: "other" }, initial.draftId),
        { code: "NOT_FOUND" },
      );
    },
  );
}
test(
  "real Rust registry toggles, exact capability binding and persisted Host telemetry",
  { skip: !process.env.KERNEL_BIN },
  async (t) => {
    const open = await connect(t, "SQLite"),
      store = await open(),
      x = await setup(t);
    await x.add(tool);
    const skill = {
      kind: "skill",
      id: "summary",
      path: join(x.dir, "SKILL.md"),
      description: "private instructions",
      instructionsOnly: true,
      requiredTools: ["lookup"],
    };
    await writeFile(skill.path, "Summarize public output.");
    await x.add(skill, 2);
    const mcp = {
      kind: "mcp",
      id: "catalog",
      description: "private target",
      server: { type: "http", url: "http://127.0.0.1:9/mcp" },
      tools: [{ name: "find", description: "private item", inputSchema: tool.inputSchema }],
    };
    await x.add(mcp, 4);
    const settings = {
      clientOptions: { config: join(x.dir, "config.json"), binary: process.env.KERNEL_BIN },
      execution: {
        ...registry,
        backend: "codex",
        requiredCapabilities: ["stream"],
        model: "fixture",
      },
    };
    let scopeHidden = false,
      canManage = false;
    const warnings = [],
      errors = [];
    const supervisor = createWorkspaceSupervisor({
      store,
      createKernelTelemetry,
      warn: (code) => warnings.push(code),
      extensions: () => ({
        client: x.client,
        query: { ...registry, backend: "codex" },
        botId: "writer",
        policyVersion: "1",
      }),
      authorize: (_s, action, p) => {
        if (action === "inspectCapability" && p.id === "lookup") return !scopeHidden;
        if (action === "setCapability") return canManage;
        return action !== "stopActive";
      },
      telemetryOptions: () => ({
        sessionBaseline: { input: "0", output: "0" },
        price: {
          model: "fixture",
          version: "v1",
          currency: "USD",
          perMillion: { input: "1.5", output: "5" },
        },
      }),
    });
    const opts = () => ({ sessionId: user.sessionId });
    const list = () => supervisor.call(user, "listCapabilities", opts());
    const first = await list();
    assert.equal(first.items.length, 3);
    assert.ok(!/private|127\.0\.0\.1|SKILL.md/.test(JSON.stringify(first)));
    const lookup = { kind: "tool", id: "lookup" },
      summary = { kind: "skill", id: "summary" };
    const toggle = (entry, enabled, revision, extra = {}) =>
      supervisor.call(user, "setCapability", {
        ...opts(),
        ...entry,
        enabled,
        revision,
        ...extra,
      });
    await assert.rejects(toggle(lookup, false, first.revision), { code: "DENIED" });
    canManage = true;
    await assert.rejects(toggle(lookup, false, first.revision, { stopActive: true }), {
      code: "DENIED",
    });
    scopeHidden = true;
    const hidden = await list();
    assert.ok(!hidden.items.some((i) => i.id === "lookup"));
    assert.equal(hidden.items.find((i) => i.id === "summary").state, "blocked");
    scopeHidden = false;
    for (const ref of [summary, { kind: "mcp", id: "catalog" }, lookup]) {
      const before = await list();
      assert.equal((await toggle(ref, false, before.revision)).enabled, false);
      await assert.rejects(toggle(ref, true, before.revision), { code: "CONFLICT" });
      const disabled = await list();
      assert.equal(disabled.items.find((i) => i.id === ref.id).state, "disabled");
      assert.equal((await toggle(ref, true, disabled.revision)).enabled, true);
    }
    const current = await list();
    await assert.rejects(
      supervisor.bindCapabilities(user, { revision: current.revision, selected: [summary] }),
    );
    const patch = await supervisor.bindCapabilities(user, {
      revision: current.revision,
      selected: [lookup],
    });
    const host = await createAgentHost({
      store,
      supervisor,
      configure: () => ({ ...settings, execution: { ...settings.execution, ...patch } }),
      createClient: createKernelClient,
      invokeTool: () => ({ status: "succeeded", output: "private tool result" }),
      onError: (e) => errors.push(e.message),
    });
    const service = createWorkspaceService({ host, authorize: () => true });
    t.after(async () => {
      await service.close();
      await host.close();
    });
    const started = await service.call(user, "submitTurn", {
      ...opts(),
      clientRequestId: "once",
      text: "callback",
    });
    const read = () =>
      service.call(user, "readRunMetrics", { ...opts(), runId: started.runId });
    const report = await waitFor(async () => {
      const out = await read();
      return out.final && out;
    });
    assert.equal(report.status, "succeeded");
    assert.equal(report.snapshot.callbacks.succeeded, 1);
    assert.equal(report.snapshot.usage.counts.input, "40");
    assert.equal(report.snapshot.cost, "0.000085");
    assert.ok(report.snapshot.timings.firstTextMs >= 0);
    assert.ok(!JSON.stringify(report).includes("private"));
    assert.deepEqual(warnings, []);
    assert.deepEqual(errors, []);
    assert.deepEqual(await (await open()).supervisor.metrics(user, started.runId), report);
  },
);

for (const db of dbs) {
  test(db + " unresolved or throttled receipts do not starve later operations", async (t) => {
    const store = await (await connect(t, db))(),
      lease = await begin(store);
    for (let i = 0; i < 11; i++) {
      await store.claimTool(lease, { ...call, operationId: String(i).padStart(2, "0") });
    }
    await store.finish(lease, "interrupted");
    let reads = 0,
      throttled = 0;
    const supervisor = createWorkspaceSupervisor({
      store,
      authorize: () => true,
      retry: { maxAttempts: 1, timeoutMs: 1000 },
      lookupReceipt: async (_s, { operationId, receiptKey }) => {
        reads++;
        if (operationId === "00") {
          throttled++;
          throw Object.assign(Error("cooldown"), { status: 429, retryAfter: 60 });
        }
        return Number(operationId) < 8 ? null : { receiptKey, status: "succeeded" };
      },
    });
    const retry = () => supervisor.call(user, "reconcileRun", target);
    assert.equal((await retry()).remaining, 11);
    assert.equal(reads, 8);
    const second = await retry();
    assert.equal(second.resolved, 3);
    assert.equal(second.remaining, 8);
    assert.equal(throttled, 1);
  });
  test(
    db + " interruption stops callbacks and telemetry is independent of the commit",
    async (t) => {
      const open = await connect(t, db),
        store = await open(),
        lease = await begin(store);
      const controller = new AbortController();
      const warnings = [];
      const opts = {
        store,
        authorize: () => true,
        warn: (code) => warnings.push(code),
        createKernelTelemetry,
        allowTool: async () => {
          controller.abort();
          return true;
        },
      };
      const supervisor = createWorkspaceSupervisor(opts);
      assert.equal(supervisor.usesStore(store), true);
      assert.equal(supervisor.usesStore(await open()), false);
      let writes = 0;
      const wrapped = supervisor.protectTool(() => {
        writes++;
        return { status: "succeeded" };
      });
      assert.equal((await wrapped(call, controller.signal, lease)).status, "denied");
      assert.equal(writes, 0);

      const settings = { execution: { model: "fixture" } };
      const client = {
        commitEvent: (event) =>
          store.commit(
            lease,
            event,
            [],
            event.type === "run.closed" ? { status: "interrupted" } : undefined,
          ),
      };
      const broken = createWorkspaceSupervisor({
        ...opts,
        telemetryOptions: () => {
          throw Error("secret price data");
        },
      });
      assert.equal(broken.clientOptions(lease, settings, client), client);
      assert.deepEqual(warnings, ["metrics_unavailable"]);
      const hooks = supervisor.clientOptions(lease, settings, client);
      const commit = (n, type, data) =>
        hooks.commitEvent({
          ...lease,
          eventVersion: 1,
          scope: "run",
          runtimeSequence: String(n),
          type,
          data,
        });
      await commit(1, "execution.prepared", { backend: "codex" });
      await commit(2, "diagnostic", {
        severity: "warning",
        code: "answer.incomplete.budget",
        message: "private",
      });
      await commit(3, "run.closed", { outcome: "succeeded", cleanup: "confirmed" });
      const report = await supervisor.call(user, "readRunMetrics", target);
      assert.equal(report.final, true);
      assert.equal(report.status, "interrupted");
      assert.equal(report.snapshot.outcome, "succeeded");
      assert.equal(report.snapshot.failureCode, "answer.incomplete.budget");
      assert.equal(JSON.stringify(report).includes("private"), false);
    },
  );
}

test("HTTP write commits but socket closes before reply, recovery only performs GET", async (t) => {
  const remote = new Map(),
    requests = [];
  const server = createServer((req, res) => {
    requests.push(req.method);
    const receiptKey = req.url.slice(1);
    if (req.method === "POST") {
      remote.set(receiptKey, { receiptKey, status: "succeeded", output: { order: "7" } });
      return req.socket.destroy();
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(remote.get(receiptKey) ?? null));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port + "/";
  const open = await connect(t, "SQLite"),
    store = await open(),
    lease = await begin(store);
  const opts = {
    authorize: () => true,
    effectKey: () => "order-7",
    lookupReceipt: async (_s, { receiptKey }, signal) =>
      (await fetch(base + receiptKey, { signal })).json(),
  };
  const first = createWorkspaceSupervisor({ ...opts, store });
  const handler = createToolHandler(
    store,
    lease,
    first.protectTool(async (c, signal, _l, key) =>
      (
        await fetch(base + key, { method: "POST", body: JSON.stringify(c.input), signal })
      ).json(),
    ),
  );
  assert.equal((await handler(call, signal)).status, "unknown");
  assert.equal((await handler(call, signal)).status, "unknown");
  await finish(store, lease);
  await store.close();
  const restarted = await open();
  const supervisor = createWorkspaceSupervisor({ ...opts, store: restarted });
  assert.equal((await supervisor.call(user, "reconcileRun", target)).resolved, 1);
  assert.equal((await supervisor.call(user, "reconcileRun", target)).resolved, 0);
  assert.deepEqual((await restarted.toolReceipt(lease, "op")).result.output, { order: "7" });
  assert.deepEqual(requests, ["POST", "GET"]);
});

test("session-wide messages and diagnostics cannot consume the run's first body milestone", async () => {
  const writes = [];
  const supervisor = createWorkspaceSupervisor({
    store: { supervisor: { recordMetrics: (_, record) => writes.push(record) } },
    authorize: () => true, createKernelTelemetry,
  });
  const lease = { ...target, executionId: "exec1", epoch: "1" };
  const hooks = supervisor.clientOptions(lease, { execution: { model: "fixture" } }, {
    commitEvent() { return "committed"; },
  });
  const commit = (n, type, data, scope = "run") => hooks.commitEvent({
    ...lease, eventVersion: 1, scope, runId: scope === "session" ? null : lease.runId,
    runtimeSequence: String(n), type, data,
  });
  const message = { role: "assistant", text: "reply", messageId: "m" };
  assert.equal(await commit(1, "message.completed", message, "session"), "committed");
  await commit(2, "diagnostic", { severity: "warning", code: "answer.incomplete.length" }, "session");
  await commit(3, "message.delta", { ...message, phase: "commentary" });
  assert.deepEqual(writes, []);
  await commit(4, "message.completed", { ...message, phase: "final_answer" });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].through, "4");
  assert.ok(Number.isFinite(writes[0].timings.firstTextMs));
  assert.equal(writes[0].failureCode, null);
});
