import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import {
  createToolHandler,
  createWorkspaceSupervisor,
  openPostgresStore,
  openSqliteStore,
} from "../bindings/host/dist/index.mjs";

const target = { ownerId: "team", sessionId: "shared", actorId: "operator" };
function start(n) {
  const runId = "run" + n;
  return {
    ...target,
    executionId: "reused-execution",
    epoch: String(n),
    runId,
    input: "request " + n,
    clientRequestId: "submit" + n,
    questionId: "q" + n,
    events: [
      {
        runId,
        type: "message.completed",
        data: { role: "user", messageId: "u" + n, text: "question " + n },
      },
    ],
  };
}
const recovery = {
  leaseMs: 40,
  event: { type: "run.status", data: { status: "interrupted" } },
};

async function database(t, kind) {
  const dir = await mkdtemp(join(tmpdir(), "workspace-process-"));
  const db = { path: join(dir, "state.sqlite"), marker: join(dir, "effect.log") };
  const peers = [];
  let pool, admin, store;
  t.after(async () => {
    await Promise.all(peers.map((p) => p.kill()));
    await store?.close();
    await pool?.end();
    try {
      if (admin) await admin.query("DROP SCHEMA IF EXISTS " + db.schema + " CASCADE");
    } finally {
      await admin?.end();
      await rm(dir, { recursive: true, force: true });
    }
  });
  if (kind === "PostgreSQL") {
    const { Pool } = await import(process.env.AGENT_HOST_TEST_PG_MODULE || "pg");
    const connectionString = process.env.AGENT_HOST_TEST_PG_URL;
    db.schema = "process_" + randomUUID().replaceAll("-", "");
    admin = new Pool({ connectionString });
    await admin.query("CREATE SCHEMA " + db.schema);
    pool = new Pool({ connectionString, options: "-c search_path=" + db.schema });
  }
  store = pool ? await openPostgresStore(pool) : await openSqliteStore(db.path);

  function peer() {
    const proc = fork(
      new URL("./fixtures/workspace-peer.mjs", import.meta.url),
      [JSON.stringify(db)],
      {
        execArgv: [],
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      },
    );
    const exit = once(proc, "exit");
    const child = {
      proc,
      kill() {
        if (proc.exitCode === null && !proc.signalCode) proc.kill("SIGKILL");
        return exit;
      },
      async call(method, input) {
        const reply = once(proc, "message", { signal: AbortSignal.timeout(15000) });
        proc.send({ method, input });
        const [value] = await Promise.race([
          reply,
          exit.then(([code, signal]) => {
            throw Error("peer exited early: " + (signal ?? code));
          }),
        ]);
        return value;
      },
    };
    peers.push(child);
    return child;
  }
  return { store, peer, marker: db.marker };
}

for (const kind of process.env.AGENT_HOST_TEST_PG_URL
  ? ["SQLite", "PostgreSQL"]
  : ["SQLite"]) {
  test(
    kind +
      " SIGKILL between business commit and Host receipt never repeats a protected export",
    async (t) => {
      const { store, peer, marker } = await database(t, kind);
      const owner = peer();
      const { lease } = await owner.call("exportAndWait", start(1));
      const { runId, sessionId } = lease;
      await owner.kill();
      const log = await readFile(marker, "utf8");
      assert.match(log, /^[a-f0-9]{64}\n$/);
      assert.deepEqual(await store.toolReceipt(lease, "write"), { status: "pending" });
      assert.deepEqual(await store.recover({ before: Number.MAX_SAFE_INTEGER }), [lease]);
      assert.deepEqual(await store.toolReceipt(lease, "write"), { status: "unknown" });
      assert.equal((await store.results.delivery(target, { runId })).canResume, false);
      await assert.rejects(store.operations.previous(target, runId), { code: "CONFLICT" });
      const replay = await store.begin(start(1));
      assert.equal(replay.created, false);
      assert.deepEqual(replay.lease, lease);

      let reads = 0;
      const supervisor = createWorkspaceSupervisor({
        store,
        authorize: () => true,
        effectKey: () => "export-v7",
        async lookupReceipt() {
          reads++;
          const receiptKey = (await readFile(marker, "utf8")).trim();
          return { receiptKey, status: "succeeded", output: "exported-v7" };
        },
      });
      const invoke = supervisor.protectTool(async (_call, _signal, _lease, key) => {
        await appendFile(marker, key + "\n");
        return { status: "succeeded" };
      });
      const { lease: fresh } = await store.begin(start(2));
      const handler = createToolHandler(store, fresh, invoke);
      const retry = (operationId) =>
        handler(
          { ...fresh, operationId, tool: "export", input: { version: 7 } },
          new AbortController().signal,
        );
      assert.equal((await retry("before")).status, "denied");
      const reconcile = () => supervisor.call(target, "reconcileRun", { sessionId, runId });
      assert.deepEqual(await reconcile(), { runId, resolved: 1, remaining: 0 });
      assert.deepEqual(await reconcile(), { runId, resolved: 0, remaining: 0 });
      assert.equal((await retry("after")).status, "denied");
      assert.equal(reads, 1);
      assert.equal((await store.toolReceipt(lease, "write")).result.output, "exported-v7");
      assert.equal((await store.results.delivery(target, { runId })).status, "interrupted");
      assert.equal(await readFile(marker, "utf8"), log);
    },
  );

  test(
    kind +
      " SIGKILL after an external write leaves one interruption, no repeated effect and no live approval",
    async (t) => {
      const { store, peer, marker } = await database(t, kind);
      const owner = peer(),
        other = peer();
      const [{ lease, pid }, standby] = await Promise.all([
        owner.call("acquire", start(1)),
        other.call("ready"),
      ]);
      assert.notEqual(pid, standby.pid);
      assert.notEqual(pid, process.pid);
      assert.equal((await store.workspace.pendingRequests(target)).length, 2);
      const [code, signal] = await owner.kill();
      if (process.platform !== "win32") assert.deepEqual([code, signal], [null, "SIGKILL"]);
      await wait(recovery.leaseMs + 20);
      const claims = await Promise.all([
        store.recover(recovery),
        other.call("recover", recovery),
      ]);
      assert.deepEqual(claims.flat(), [lease]);
      assert.deepEqual(await store.recover(recovery), []);

      const replay = await store.begin(start(1));
      assert.equal(replay.created, false);
      assert.equal(replay.status, "interrupted");
      assert.deepEqual(replay.lease, lease);
      const history = await store.history(target);
      assert.equal(history.active, null);
      assert.equal(history.events.filter((e) => e.type === "run.status").length, 1);
      assert.deepEqual(await store.workspace.pendingRequests(target), []);
      const [answer] = (await store.workspace.readTurnWindow(target)).items;
      assert.equal(answer.status, "interrupted");
      assert.equal(answer.answer, "部分结果");
      for (const [clientRequestId, expected] of [
        ["dispatched", "unconfirmed"],
        ["unclaimed", "expired"],
      ]) {
        const receipt = await store.operations.receipt(target, { clientRequestId });
        assert.equal(receipt.state, expected);
      }
      assert.deepEqual(await store.toolReceipt(lease, "write"), { status: "unknown" });
      assert.equal(await readFile(marker, "utf8"), "exported-v7\n");
      assert.equal(
        await store.reconcileTool(lease, "write", "succeeded", { receipt: "v7" }),
        true,
      );
      assert.equal(
        await store.reconcileTool(lease, "write", "succeeded", { receipt: "v7" }),
        false,
      );
      assert.equal(await readFile(marker, "utf8"), "exported-v7\n");
    },
  );

  test(
    kind +
      " a paused owner cannot publish stale output or receipts after a new epoch takes over",
    async (t) => {
      const { store, peer } = await database(t, kind);
      const owner = peer();
      const { lease } = await owner.call("acquire", start(1));
      if (process.platform !== "win32") assert.ok(owner.proc.kill("SIGSTOP"));
      await wait(recovery.leaseMs + 20);
      assert.deepEqual(await store.recover(recovery), [lease]);
      const { lease: fresh } = await store.begin(start(2));
      assert.equal(fresh.executionId, lease.executionId);
      assert.notEqual(fresh.epoch, lease.epoch);
      const before = await store.history(target);
      if (process.platform !== "win32") assert.ok(owner.proc.kill("SIGCONT"));
      const { receipt, ...writes } = await owner.call("lateWrites");
      assert.deepEqual(writes, {
        heartbeat: "STALE_LEASE",
        commit: "STALE_LEASE",
        terminal: "STALE_LEASE",
        finish: "STALE_LEASE",
        claim: "STALE_LEASE",
        settle: "STALE_LEASE",
        decision: "STALE_LEASE",
      });
      assert.deepEqual(await store.history(target), before);
      assert.deepEqual((await store.history(target)).active, fresh);
      assert.deepEqual(await store.toolReceipt(lease, "write"), { status: "unknown" });
      assert.equal(
        (await store.operations.receipt(target, { clientRequestId: "dispatched" })).state,
        "unconfirmed",
      );
      assert.ok(receipt === false || receipt === "STALE_LEASE");
      await store.finish(
        fresh,
        "succeeded",
        [{ runId: fresh.runId, type: "run.status", data: { status: "succeeded" } }],
        "new-binding",
      );
      const next = await store.begin(start(3));
      assert.equal(next.nativeSessionId, "new-binding");
    },
  );
}
