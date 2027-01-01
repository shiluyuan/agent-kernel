import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMarkdownMemoryProvider,
  createMcpMemoryProvider,
  createMemoryProvider,
  recallWithFallback,
  MemoryProviderError,
} from "../bindings/host/dist/memory-provider.mjs";

const scope = { tenantId: "tenant-a", ownerType: "user", ownerId: "user-a", namespace: "default" };
const record = {
  memoryId: "m1", tenantId: "tenant-a", ownerType: "user", ownerId: "user-a", scope: "default",
  kind: "preference", content: "用中文回复", state: "confirmed", authority: "user",
  sourceEvents: ["evt-1"], sourceProvider: "test", revision: 1, checksum: "",
};

test("Markdown provider retains, recalls, revisions and tombstones memory atomically", async () => {
  const root = await mkdtemp(join(tmpdir(), "ak-memory-"));
  const provider = createMarkdownMemoryProvider(root);
  const saved = await provider.retain({ scope, record });
  assert.equal(saved.revision, 1);
  assert.equal((await provider.recall({ scope, query: "中文" })).records[0].memoryId, "m1");
  const updated = await provider.update({ scope, memoryId: "m1", expectedRevision: 1, patch: { content: "始终用中文回复" } });
  assert.equal(updated.revision, 2);
  await assert.rejects(provider.update({ scope, memoryId: "m1", expectedRevision: 1, patch: { content: "旧版本" } }), (error: unknown) => error instanceof MemoryProviderError && error.code === "CONFLICT");
  const removed = await provider.forget({ scope, memoryId: "m1", expectedRevision: 2 });
  assert.equal(removed.record.state, "deleted");
  assert.equal((await provider.recall({ scope, query: "中文" })).records.length, 0);
  const files = await readdir(root);
  assert.equal(files.length, 1);
  assert.match(await readFile(join(root, files[0]), "utf8"), /Agent Kernel Memory/);
});

test("Markdown provider serializes concurrent read-modify-write operations", async () => {
  const root = await mkdtemp(join(tmpdir(), "ak-memory-concurrent-"));
  const provider = createMarkdownMemoryProvider(root);
  const makeRecord = (memoryId: string) => ({ ...record, memoryId, content: `内容-${memoryId}` });
  await Promise.all([
    provider.retain({ scope, record: makeRecord("m-concurrent-1") }),
    provider.retain({ scope, record: makeRecord("m-concurrent-2") }),
  ]);
  const snapshot = await provider.snapshot({ scope });
  assert.deepEqual(snapshot.records.map(item => item.memoryId).sort(), ["m-concurrent-1", "m-concurrent-2"]);
});

test("provider wrapper retries transient failures and enforces scope", async () => {
  let attempts = 0;
  const provider = createMemoryProvider({
    capabilities: () => ({ semanticSearch: false, keywordSearch: true, temporalSearch: false, versioning: true, deletion: true, conflictResolution: true, tenantIsolation: true, externalReferences: false, synchronousWrite: true, asyncWrite: false }),
    recall: async ({ scope: current }) => {
      assert.equal(current.tenantId, "tenant-a");
      attempts++;
      if (attempts === 1) throw new Error("temporary");
      return { provider: "test", records: [] };
    },
    retain: async () => ({ provider: "test", record, revision: 1 }),
    update: async () => ({ provider: "test", record, revision: 1 }),
    forget: async () => ({ provider: "test", record, revision: 1 }),
    snapshot: async ({ scope: current }) => ({ provider: "test", scope: current, revision: 1, records: [], checksum: "x" }),
    health: async () => ({ provider: "test", status: "ok", checkedAt: new Date().toISOString() }),
  }, { maxAttempts: 2 });
  assert.deepEqual((await provider.recall({ scope, query: "x" })).records, []);
  assert.equal(attempts, 2);
  await assert.rejects(provider.recall({ scope: { ...scope, tenantId: "" }, query: "x" }), (error: unknown) => error instanceof MemoryProviderError && error.code === "INVALID_SCOPE");
});

test("MCP provider maps typed tools and structured/text responses", async () => {
  const calls: string[] = [];
  const provider = createMcpMemoryProvider({
    client: {
      async callTool(name, input) {
        calls.push(name);
        if (name === "memory_capabilities") return { structuredContent: { semanticSearch: true, keywordSearch: true, temporalSearch: true, versioning: true, deletion: true, conflictResolution: true, tenantIsolation: true, externalReferences: true, synchronousWrite: true, asyncWrite: false } };
        if (name === "memory_recall") return { content: [{ type: "text", text: JSON.stringify({ provider: "mcp", records: [], input }) }] };
        if (name === "memory_health") return { structuredContent: { provider: "mcp", status: "ok", checkedAt: new Date().toISOString() } };
        throw new Error("unexpected tool");
      },
    },
    provider: "mcp",
    timeoutMs: 100,
  });
  assert.equal((await provider.capabilities()).semanticSearch, true);
  assert.deepEqual((await provider.recall({ scope, query: "x" })).records, []);
  assert.equal((await provider.health()).status, "ok");
  assert.deepEqual(calls, ["memory_capabilities", "memory_recall", "memory_health"]);
});

test("provider wrapper never retries an uncertain write", async () => {
  let attempts = 0;
  const provider = createMemoryProvider({
    capabilities: () => ({ semanticSearch: false, keywordSearch: true, temporalSearch: false, versioning: true, deletion: true, conflictResolution: true, tenantIsolation: true, externalReferences: false, synchronousWrite: true, asyncWrite: false }),
    recall: async () => ({ provider: "test", records: [] }),
    retain: async () => { attempts++; throw new Error("connection lost after commit"); },
    update: async () => ({ provider: "test", record, revision: 1 }),
    forget: async () => ({ provider: "test", record, revision: 1 }),
    snapshot: async () => ({ provider: "test", scope, revision: 1, records: [], checksum: "x" }),
    health: async () => ({ provider: "test", status: "ok", checkedAt: new Date().toISOString() }),
  }, { maxAttempts: 3 });
  await assert.rejects(provider.retain({ scope, record }), (error: unknown) => error instanceof MemoryProviderError && error.code === "UNAVAILABLE");
  assert.equal(attempts, 1);
});

test("memory recall can degrade without blocking a conversation", async () => {
  const provider = createMemoryProvider({
    capabilities: () => ({ semanticSearch: false, keywordSearch: true, temporalSearch: false, versioning: true, deletion: true, conflictResolution: true, tenantIsolation: true, externalReferences: false, synchronousWrite: true, asyncWrite: false }),
    recall: async () => { throw new Error("provider unavailable"); },
    retain: async () => ({ provider: "test", record, revision: 1 }),
    update: async () => ({ provider: "test", record, revision: 1 }),
    forget: async () => ({ provider: "test", record, revision: 1 }),
    snapshot: async () => ({ provider: "test", scope, revision: 1, records: [], checksum: "x" }),
    health: async () => ({ provider: "test", status: "unavailable", checkedAt: new Date().toISOString() }),
  }, { maxAttempts: 1 });
  const result = await recallWithFallback(provider, { scope, query: "x" });
  assert.deepEqual(result.records, []);
  assert.equal(result.degraded, true);
});

test("provider timeout is enforced when an adapter ignores AbortSignal", async () => {
  const capabilities = { semanticSearch: false, keywordSearch: true, temporalSearch: false, versioning: true, deletion: true, conflictResolution: true, tenantIsolation: true, externalReferences: false, synchronousWrite: true, asyncWrite: false };
  const slow = () => new Promise(resolve => setTimeout(resolve, 100));
  const provider = createMemoryProvider({
    capabilities,
    recall: async () => { await slow(); return { provider: "slow", records: [] }; },
    retain: async () => ({ provider: "slow", record, revision: 1 }),
    update: async () => ({ provider: "slow", record, revision: 1 }),
    forget: async () => ({ provider: "slow", record, revision: 1 }),
    snapshot: async () => ({ provider: "slow", scope, revision: 1, records: [], checksum: "x" }),
    health: async () => { await slow(); return { provider: "slow", status: "ok", checkedAt: new Date().toISOString() }; },
  }, { timeoutMs: 10, maxAttempts: 1 });
  await assert.rejects(provider.recall({ scope, query: "x" }), (error: unknown) => error instanceof MemoryProviderError && error.code === "TIMEOUT");
  await assert.rejects(provider.health(), (error: unknown) => error instanceof MemoryProviderError && error.code === "TIMEOUT");
});

test("capability discovery also has a hard provider deadline", async () => {
  const slow = () => new Promise(resolve => setTimeout(resolve, 100));
  const provider = createMemoryProvider({
    capabilities: async () => { await slow(); return { semanticSearch: false, keywordSearch: true, temporalSearch: false, versioning: true, deletion: true, conflictResolution: true, tenantIsolation: true, externalReferences: false, synchronousWrite: true, asyncWrite: false }; },
    recall: async () => ({ provider: "slow", records: [] }),
    retain: async () => ({ provider: "slow", record, revision: 1 }),
    update: async () => ({ provider: "slow", record, revision: 1 }),
    forget: async () => ({ provider: "slow", record, revision: 1 }),
    snapshot: async () => ({ provider: "slow", scope, revision: 1, records: [], checksum: "x" }),
    health: async () => ({ provider: "slow", status: "ok", checkedAt: new Date().toISOString() }),
  }, { timeoutMs: 10, maxAttempts: 1 });
  await assert.rejects(provider.capabilities(), (error: unknown) => error instanceof MemoryProviderError && error.code === "TIMEOUT");
});
