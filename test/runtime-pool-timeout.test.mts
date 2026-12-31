import assert from "node:assert/strict";
import test from "node:test";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { createKernelClient, createRuntimePool } from "../bindings/node/dist/index.mjs";

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "kernel-rust-timeout-"));
  const config = join(root, "config.json");
  const pool = createRuntimePool(options);
  const peer = resolve(import.meta.dirname, "fixtures/pool-peer.mjs");
  await writeFile(config, JSON.stringify({
    workspaces: { w: root },
    backends: { dsh: { command: process.execPath, args: [peer] } },
    policies: { p: { workspaces: ["w"], backends: ["dsh"], capabilities: ["stream"] } },
    timeoutSeconds: 2,
  }));
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map(client => client.close()));
    await pool.close();
    await rm(root, { recursive: true, force: true });
  });
  async function open(sessionId, overrides = {}) {
    const spec = { backend: "dsh", sessionId, policyRef: "p", workspaceRef: "w", requiredCapabilities: ["stream"] };
    const events = [];
    const client = await createKernelClient({
      binary: process.env.KERNEL_BIN ?? resolve(import.meta.dirname, "../target/release/agent-kernel"),
      config,
      runtimePool: pool,
      runtimeSpec: spec,
      runtimeOwnerId: "owner",
      env: {},
      commitEvent: event => events.push(event),
      ...overrides,
    });
    clients.push(client);
    return { client, events, spec };
  }
  return { pool, open, config };
}

test("cancelled Rust admission releases its owner and global waiters", async t => {
  const { pool, open } = await fixture(t, { maxActive: 1, maxPerOwner: 1 });
  const first = await open("first");
  const controller = new AbortController();
  const waiting = open("second", { runtimeSignal: controller.signal });
  for (let i = 0; i < 100 && pool.stats().pending < 1; i++) await wait(10);
  controller.abort();
  await assert.rejects(waiting, { code: "RUNTIME_CANCELLED" });
  await first.client.close();
  assert.equal(pool.stats().pending, 0);
});

test("Rust Host closes a completed lane without an unconfirmed exit", async t => {
  const { pool, open } = await fixture(t);
  const { client, events, spec } = await open("done");
  await client.start({ ...spec, epoch: "1", runId: randomUUID(), executionId: randomUUID(), input: "done" });
  assert.equal((await client.completion).data.cleanup, "confirmed");
  assert.equal(events.at(-1).type, "run.closed");
  await client.close();
  await pool.close();
  assert.equal(pool.stats().workers, 0);
});

test("missing Rust routes fail before a client can reserve a lane", async t => {
  const { pool } = await fixture(t);
  await assert.rejects(createKernelClient({
    binary: resolve(import.meta.dirname, "../target/release/agent-kernel"),
    config: "/tmp/agent-kernel-config-does-not-exist.json",
    runtimePool: pool,
    runtimeSpec: { backend: "dsh", sessionId: "missing" },
    runtimeOwnerId: "owner",
    commitEvent() {},
  }), { code: "RUNTIME_CONFIG_UNAVAILABLE" });
});

test("Rust supervisor fences a changed config before opening a new lane", async t => {
  const { open, config } = await fixture(t);
  const first = await open("first");
  await appendFile(config, "\n");
  await assert.rejects(open("second"), { code: "RUNTIME_CONFIG_CHANGED" });
  await first.client.close();
});
