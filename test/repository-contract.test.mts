import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openSqliteStore } from "../bindings/host/dist/storage/store.mjs";

const source = {
  ownerId: "repository-owner",
  sessionId: "repository-session",
  runId: "repository-run",
  executionId: "repository-execution",
  epoch: "1",
};

async function open(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "agent-kernel-repository-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = await openSqliteStore(join(root, "store.sqlite"));
  t.after(() => store.close());
  const started = await store.begin({ ...source, clientRequestId: "start", input: "repository contract" });
  return { store, lease: started.lease };
}

function fact(lease: typeof source, sequence: string) {
  return {
    ...lease,
    eventVersion: 1,
    scope: "run",
    type: "message.completed",
    runtimeSequence: sequence,
    data: { outcome: "succeeded", cleanup: "confirmed" },
  };
}

test("SQLite repository contract atomically journals and enqueues events", async t => {
  const { store, lease } = await open(t);
  const events = Array.from({ length: 251 }, (_, index) => ({
    type: "message.delta",
    data: { text: `event-${index}` },
  }));
  assert.equal(await store.commit(lease, fact(lease, "1"), events), true);
  assert.equal(await store.commit(lease, fact(lease, "1"), events), false);
  const pending = await store.outbox.pending(1000);
  assert.equal(pending.length, events.length);
  assert.ok(pending.every(row => row.topic === "kernel.event"));
  assert.deepEqual(pending.map(row => Number(row.seq)), events.map((_, index) => index + 1));
  const payloads = pending.map(row => JSON.parse(row.payload).data.text).sort();
  assert.deepEqual(payloads, events.map(event => event.data.text).sort());
  assert.equal((await store.outbox.read(pending[0].outbox_id)).status, "pending");
});

test("outbox claims are fenced, retryable and idempotently acknowledged", async t => {
  const { store, lease } = await open(t);
  await store.commit(lease, fact(lease, "1"), [{ type: "message.delta", data: { text: "claim" } }]);
  const [row] = await store.outbox.pending();
  assert.equal((await store.outbox.claim("worker-a"))[0].outbox_id, row.outbox_id);
  assert.deepEqual(await store.outbox.claim("worker-b"), []);
  assert.equal(await store.outbox.acknowledge("worker-b", row.outbox_id), false);
  assert.equal(await store.outbox.fail("worker-a", row.outbox_id, 50), true);
  const retried = await store.outbox.read(row.outbox_id);
  assert.equal(retried.status, "pending");
  assert.equal(Number(retried.attempts), 1);
  // The same event cannot be claimed until its retry delay expires.
  assert.deepEqual(await store.outbox.claim("worker-b"), []);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await store.outbox.claim("worker-b"))[0].outbox_id, row.outbox_id);
  assert.equal(await store.outbox.acknowledge("worker-b", row.outbox_id), true);
  assert.equal((await store.outbox.read(row.outbox_id)).status, "delivered");
  assert.equal(await store.outbox.acknowledge("worker-b", row.outbox_id), false);
});
