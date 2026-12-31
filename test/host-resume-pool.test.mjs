import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import {
  createAgentHost,
  createWorkspaceService,
  openSqliteStore,
} from "../bindings/host/dist/index.mjs";
import { createKernelClient, createRuntimePool } from "../bindings/node/dist/index.mjs";

test("workspace cancellation removes a queued pool admission without stopping another session", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "host-admission-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, "worker.json");
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { project: dir },
      policies: {
        demo: {
          workspaces: ["project"],
          capabilities: ["approval", "stream"],
          backends: ["acp-v1"],
        },
      },
      backends: {
        "acp-v1": {
          command: process.execPath,
          args: [resolve(import.meta.dirname, "fixtures/acp-peer.mjs")],
        },
      },
    }),
  );

  const store = await openSqliteStore();
  const runtimePool = createRuntimePool({ maxActive: 1, maxWorkers: 1, maxPerRuntime: 1, waitMs: 30000 });
  const errors = [];
  const host = await createAgentHost({
    store,
    createClient: createKernelClient,
    configure: () => ({
      clientOptions: {
        runtimePool,
        config,
        env: {},
        binary:
          process.env.KERNEL_BIN ??
          resolve(import.meta.dirname, "../target/debug/agent-kernel"),
      },
      execution: {
        backend: "acp-v1",
        workspaceRef: "project",
        policyRef: "demo",
        requiredCapabilities: ["approval", "stream"],
      },
    }),
    project: (e) => (e.type === "approval.requested" ? [{ type: e.type, data: e.data }] : []),
    onError: (e) => errors.push(e.message),
  });
  const service = createWorkspaceService({ host, authorize: () => true, pollMs: 25 });
  t.after(async () => {
    await service.close();
    await host.close();
    await runtimePool.close();
    await store.close();
  });
  const user = { ownerId: "team", actorId: "user" };
  const submit = (sessionId) =>
    service.call(user, "submitTurn", {
      sessionId,
      text: "permissions",
      clientRequestId: randomUUID(),
    });
  const cancel = ({ sessionId, runId }) =>
    service.call(user, "submitControl", {
      sessionId,
      runId,
      type: "cancel",
      clientRequestId: randomUUID(),
    });
  async function until(check) {
    for (let i = 0; i < 500; i++) {
      if (await check()) return;
      await wait(20);
    }
    assert.fail(JSON.stringify({ pool: runtimePool.stats(), errors }));
  }
  const terminal = (sessionId, status = "cancelled") =>
    until(async () => {
      const { events, active } = await host.history({ ...user, sessionId });
      return !active && events.at(-1)?.data.status === status;
    });

  const a = await submit("A");
  await until(async () =>
    (await host.history({ ...user, sessionId: "A" })).events.some(
      (e) => e.type === "approval.requested",
    ),
  );
  const b = await submit("B");
  await until(() => runtimePool.stats().pending === 1);
  await cancel(b);
  await terminal("B");
  // The terminal history event and the pool's release callback are delivered
  // independently. Wait for the Rust-backed pool snapshot to observe the
  // cancellation before asserting its counters.
  await until(() => {
    const stats = runtimePool.stats();
    return stats.pending === 0 && stats.active === 1 && stats.launched === 1;
  });
  assert.equal(runtimePool.stats().pending, 0);
  assert.equal(runtimePool.stats().active, 1);
  assert.equal(runtimePool.stats().launched, 1);
  assert.equal((await host.history({ ...user, sessionId: "A" })).active.runId, a.runId);

  assert.deepEqual(errors, []);
  const c = await submit("C");
  await until(() => runtimePool.stats().pending === 1);
  await cancel(a);
  await terminal("A");
  await until(async () =>
    (await host.history({ ...user, sessionId: "C" })).events.some(
      (e) => e.type === "approval.requested",
    ),
  );
  await cancel(c);
  await terminal("C", "cancelled");
  await until(() => runtimePool.stats().active === 0);
  assert.deepEqual(errors, []);
});
