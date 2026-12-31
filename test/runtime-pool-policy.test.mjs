import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { createKernelClient, createRuntimePool } from "../bindings/node/dist/index.mjs";

async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "kernel-rust-policy-"));
  const config = join(root, "config.json");
  const peer = resolve(import.meta.dirname, "fixtures/pool-peer.mjs");
  await writeFile(config, JSON.stringify({
    workspaces: { w: root },
    backends: { dsh: { command: process.execPath, args: [peer] } },
    policies: { p: { workspaces: ["w"], backends: ["dsh"], capabilities: ["stream"] } },
    timeoutSeconds: 15,
  }));
  const pool = createRuntimePool(options);
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map(client => client.close()));
    await pool.close();
    await rm(root, { recursive: true, force: true });
  });
  async function open(sessionId, owner, extra = {}) {
    const spec = { backend: "dsh", sessionId, policyRef: "p", workspaceRef: "w", requiredCapabilities: ["stream"] };
    const events = [];
    const client = await createKernelClient({
      binary: process.env.KERNEL_BIN ?? resolve(import.meta.dirname, "../target/release/agent-kernel"),
      config,
      runtimePool: pool,
      runtimeSpec: spec,
      runtimeOwnerId: owner,
      commitEvent: event => events.push(event),
      ...extra,
    });
    clients.push(client);
    await client.start({ ...spec, epoch: "1", runId: randomUUID(), executionId: randomUUID(), input: sessionId });
    return { client, events };
  }
  return { pool, open };
}

test("different owners receive independent Rust leases", async t => {
  const { pool, open } = await setup(t, { maxActive: 2, maxPerOwner: 1 });
  const [a, b] = await Promise.all([open("same", "owner-a"), open("same", "owner-b")]);
  assert.equal((await a.client.completion).data.outcome, "succeeded");
  assert.equal((await b.client.completion).data.outcome, "succeeded");
  assert.equal(pool.stats().backend, "rust-supervisor");
  assert.ok(pool.stats().workers >= 1);
});

test("session mode keeps a DSH route isolated while remaining Rust-owned", async t => {
  const { open, pool } = await setup(t, { modes: { dsh: "session" }, maxWorkers: 2 });
  const [a, b] = await Promise.all([open("a", "owner"), open("b", "owner")]);
  assert.equal((await a.client.completion).data.outcome, "succeeded");
  assert.equal((await b.client.completion).data.outcome, "succeeded");
  assert.ok(pool.stats().workers >= 1);
  assert.equal(pool.stats().backend, "rust-supervisor");
});

test("mode overrides cannot widen a driver catalog strategy", () => {
  assert.throws(() => createRuntimePool({ modes: { claude: "shared" } }));
  assert.throws(() => createRuntimePool({ modes: { unknown: "ephemeral" } }));
});
