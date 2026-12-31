// Optional interoperability harness only. The Rust Host has no Node dependency.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const sourceRoot = resolve(
  process.env.KERNEL_SOURCE_ROOT ??
    fileURLToPath(new URL("../../../../..", import.meta.url)),
);
const { openSqliteStore } = await import(
  join(sourceRoot, "bindings/host/dist/storage/store.mjs"),
);
const { createCanonicalEventLog } = await import(
  join(sourceRoot, "bindings/node/dist/driver-spi.mjs"),
);

const [, , mode, path] = process.argv;
const scope = { ownerId: "owner", sessionId: "s-1" };
const binding = { sessionId: "s-1", runId: "r-1", executionId: "exec-1", epoch: "e-1" };
const lease = { ...scope, ...binding };
const facts = readFileSync(join(sourceRoot, "docs/examples/host-trace.jsonl"), "utf8")
  .trim().split("\n").map(line => JSON.parse(line).frame)
  .filter(f => f.method === "runtime.event").map(f => f.params);
const log = createCanonicalEventLog(binding);
for (const fact of facts) {
  assert.ok(log.record(fact).accepted);
  assert.ok(log.record(fact).duplicate);
}
assert.throws(() => log.record({ ...facts[0], data: { backend: "claude" } }), /conflict/);
assert.throws(() => log.record({ ...facts[0], epoch: "other" }), /scope/);
assert.throws(() => log.record({ ...facts[0], runtimeSequence: "17" }), /after_close/);
assert.equal(log.snapshot().state, "closed");

const db = await openSqliteStore(path);
try {
  if (mode === "create") {
    const claim = await db.begin({ ...lease, clientRequestId: "first", input: "测试" });
    assert.ok(claim.created);
    assert.ok((await db.claimTool(lease, { operationId: "op", tool: "read", input: {} })).claimed);
    await db.settleTool(lease, "op", "succeeded", { ok: true });
    for (const fact of facts) {
      const closed = fact.type === "run.closed";
      await db.commit(lease, fact, closed ? [{ type: "run.status", runId: lease.runId, data: { status: "succeeded" } }] : [],
        closed ? { status: "succeeded" } : undefined);
    }
    const interrupted = { ...lease, sessionId: "legacy", clientRequestId: "unfinished", input: "private", leaseMs: 60000 };
    await db.begin(interrupted);
    await db.commit(interrupted, { ...facts[0], sessionId: "legacy" }, [{ type: "notice", data: { text: "public" } }]);
  } else {
    const history = await db.history(scope);
    assert.equal(history.active, null);
    assert.equal(history.events.at(-1).data.status, "succeeded");
    assert.equal(history.events.at(-1).sequence, history.latest);
    assert.deepEqual(await db.toolReceipt(lease, "op"), { status: "succeeded", result: { ok: true } });
    assert.equal((await db.begin({ ...lease, clientRequestId: "first", input: "测试" })).created, false);
    assert.equal(await db.commit(lease, facts.at(-1), [], { status: "succeeded" }), false);
  }
} finally {
  await db.close();
}
