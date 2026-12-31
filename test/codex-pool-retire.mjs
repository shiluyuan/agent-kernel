import {
  createRuntimePool,
  createKernelClient,
} from "../bindings/node/dist/index.mjs";
import { tmpdir } from "node:os";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
async function until(f) {
  for (let count = 0; count < 700; count++) {
    if (f()) return;
    await delay(10);
  }
  throw Error("not ready");
}
// In separate runs, reject an unsubscribe, leave one unanswered, then fill the outstanding eviction window.
for (const mode of ["error", "timeout", "full"]) {
  const root = await mkdtemp(join(tmpdir(), "codex-run-")),
    config = join(root, "config.json");
  const program = {
    command: process.execPath,
    args: [
      join(import.meta.dirname, "fixtures", "codex-eviction-peer.mjs"),
      mode,
    ],
  };
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { w: root },
      backends: { codex: program },
      policies: {
        p: {
          workspaces: ["w"],
          backends: ["codex"],
          capabilities: ["stream"],
          codexSandbox: "read-only",
        },
      },
      timeoutSeconds: 20,
    }),
  );
  const pool = createRuntimePool({ maxWorkers: 2, maxPerRuntime: 2, maxUses: mode === "full" ? 65 : 34 });
  const running = new Set();
  async function run(sessionId, input) {
    const spec = {
      sessionId,
      backend: "codex",
      policyRef: "p",
      workspaceRef: "w",
      requiredCapabilities: ["stream"],
    };
    const events = [];
    const c = await createKernelClient({
      binary:
        process.env.KERNEL_BIN ??
        resolve(import.meta.dirname, "../target/release/agent-kernel"),
      config,
      runtimeOwnerId: "owner",
      runtimeSpec: spec,
      runtimePool: pool,
      env: {},
      commitEvent: (e) => events.push(e),
    });
    c.completion.catch(() => {});
    running.add(c);
    await c.start({
      ...spec,
      epoch: "1",
      executionId: randomUUID(),
      runId: randomUUID(),
      input,
    });
    await until(() => events.some((e) => e.type === "runtime.process_bound"));
    const workerPid = events.find((e) => e.type === "runtime.process_bound").data.pid;
    return Object.assign(c, { events, workerPid });
  }
  async function finish(c) {
    const { data } = await c.completion;
    assert.equal(data.outcome, "succeeded", JSON.stringify(data));
    assert.equal(data.cleanup, "confirmed");
    await c.close();
    running.delete(c);
  }
  try {
    const a = await run("active", "hold");
    await until(() => a.events.some((e) => e.type === "run.input_accepted"));
    const count = mode === "full" ? 64 : 33;
    for (let i = 0; i < count; i++) {
      const short = await run("s" + i, "short");
      assert.equal(short.workerPid, a.workerPid);
      await finish(short);
    }
    await until(() => pool.stats().retiring > 0);
    assert.equal(pool.stats().active, 1);
    const other = await run("other", "short");
    assert.notEqual(other.workerPid, a.workerPid);
    await finish(other);
    await writeFile(join(root, "finish"), "ok");
    await finish(a);
    assert.equal(
      a.events.filter((e) => e.type === "message.completed").at(-1).data.text,
      "thread-0",
    );
    assert.equal(a.events.filter((e) => e.type === "run.closed").length, 1);
    await until(() => pool.stats().workers === 1);
    console.log(
      "PASS",
      mode,
      "after",
      count,
      "short sessions, new work on different PID, original active stream completed, old worker retired",
    );
  } finally {
    await Promise.allSettled([...running].map((c) => c.close()));
    await pool.close();
    await rm(root, { recursive: true, force: true });
  }
}
