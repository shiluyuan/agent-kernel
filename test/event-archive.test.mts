import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createEventArchive } from "../bindings/host/dist/event-archive.mjs";

function event(seq: number, overrides: Record<string, unknown> = {}) {
  return {
    eventId: `evt-${seq}`,
    schemaVersion: 1,
    tenantId: "tenant/a",
    conversationId: "conversation_%2F",
    seq,
    type: "message.completed",
    producer: "test",
    occurredAt: "2027-01-01T00:00:00.000Z",
    payload: { role: "assistant", text: `response-${seq}` },
    ...overrides,
  };
}

async function files(root: string): Promise<string[]> {
  const result: string[] = [];
  async function walk(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else result.push(path);
    }
  }
  await walk(root);
  return result.sort();
}

test("event archive is durable, ordered and idempotent", async t => {
  const root = await mkdtemp(join(tmpdir(), "agent-kernel-events-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archive = createEventArchive({ root, maxSegmentBytes: 1024, compression: "gzip" });
  const first = event(0, { idempotencyKey: "send-0" });
  assert.equal((await archive.append(first)).created, true);
  assert.equal((await archive.append(first)).created, false);
  await assert.rejects(
    archive.append({ ...first, payload: { changed: true } }),
    { code: "ARCHIVE_CONFLICT" },
  );
  await assert.rejects(
    archive.append({ ...event(1), idempotencyKey: "send-0" }),
    { code: "ARCHIVE_IDEMPOTENCY_CONFLICT" },
  );
  for (let seq = 1; seq < 32; seq++) {
    // A late event can cross the calendar partition. Replay must still follow
    // the authoritative sequence, rather than directory month order.
    await archive.append(event(seq, seq === 1 ? { occurredAt: "2026-12-31T23:59:59.000Z" } : {}));
  }
  const watermark = await archive.watermark({ tenantId: "tenant/a", conversationId: "conversation_%2F" });
  assert.equal(watermark?.seq, 31);
  await archive.close();

  const archived = await files(root);
  assert.ok(archived.some(path => path.endsWith(".jsonl.gz")));
  assert.ok(archived.some(path => path.endsWith(".jsonl.gz.meta.json")));
  assert.ok(archived.some(path => path.endsWith("watermark.json")));

  const reopened = createEventArchive({ root, compression: "gzip" });
  assert.equal((await reopened.append(first)).created, false);
  const replayed = [];
  for await (const item of reopened.replay({ tenantId: "tenant/a", conversationId: "conversation_%2F" })) {
    replayed.push(item);
  }
  assert.equal(replayed.length, 32);
  assert.deepEqual(replayed.map(item => item.seq), Array.from({ length: 32 }, (_, i) => i));
  assert.equal((await reopened.watermark({ tenantId: "tenant/a", conversationId: "conversation_%2F" }))?.seq, 31);
  await reopened.close();

  const importedRoot = await mkdtemp(join(tmpdir(), "agent-kernel-events-import-"));
  t.after(() => rm(importedRoot, { recursive: true, force: true }));
  const imported = createEventArchive({ root: importedRoot, compression: "none" });
  assert.deepEqual(await imported.importEvents(replayed), { created: 32 });
  assert.deepEqual(await imported.importEvents(replayed), { created: 0 });
  const importedRows = [];
  for await (const item of imported.replay({ tenantId: "tenant/a", conversationId: "conversation_%2F" })) importedRows.push(item);
  assert.equal(importedRows.length, 32);
  await imported.close();
});

test("event archive rejects gaps and malformed replay ranges", async t => {
  const root = await mkdtemp(join(tmpdir(), "agent-kernel-events-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archive = createEventArchive({ root });
  await archive.append(event(0));
  await assert.rejects(archive.append(event(2)), { code: "ARCHIVE_GAP" });
  await assert.rejects(
    (async () => {
      for await (const _item of archive.replay({ tenantId: "tenant/a", conversationId: "conversation_%2F" }, { after: 2, until: 1 })) {
        void _item;
      }
    })(),
    { code: "INVALID_REPLAY_RANGE" },
  );
  await archive.close();
});

test("event archive supports zstd segments", async t => {
  const root = await mkdtemp(join(tmpdir(), "agent-kernel-events-zstd-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archive = createEventArchive({ root, maxSegmentBytes: 1024, compression: "zstd" });
  for (let seq = 0; seq < 16; seq++) await archive.append(event(seq));
  await archive.close();
  assert.ok((await files(root)).some(path => path.endsWith(".jsonl.zst")));
  const reopened = createEventArchive({ root });
  const replayed = [];
  for await (const item of reopened.replay({ tenantId: "tenant/a", conversationId: "conversation_%2F" })) replayed.push(item);
  assert.equal(replayed.length, 16);
  await reopened.close();
});

test("event archive validates finalized metadata and can truncate an interrupted tail", async t => {
  const root = await mkdtemp(join(tmpdir(), "agent-kernel-events-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archive = createEventArchive({ root, compression: "gzip" });
  await archive.append(event(0));
  await archive.close();
  const metadataPath = (await files(root)).find(path => path.endsWith(".jsonl.gz.meta.json"));
  assert.ok(metadataPath);
  await writeFile(metadataPath.replace(".gz.meta.json", ".jsonl"), "stale incomplete segment");
  const duplicateRecovery = createEventArchive({ root });
  const duplicateRows = [];
  for await (const item of duplicateRecovery.replay({ tenantId: "tenant/a", conversationId: "conversation_%2F" })) duplicateRows.push(item);
  assert.deepEqual(duplicateRows.map(item => item.seq), [0]);
  await duplicateRecovery.close();
  const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
  await writeFile(metadataPath, JSON.stringify({ ...metadata, sha256: "0".repeat(64) }));
  const corrupted = createEventArchive({ root });
  await assert.rejects(
    (async () => { for await (const _item of corrupted.replay({ tenantId: "tenant/a", conversationId: "conversation_%2F" })) void _item; })(),
    { code: "SEGMENT_CHECKSUM_MISMATCH" },
  );

  const partialRoot = await mkdtemp(join(tmpdir(), "agent-kernel-events-partial-"));
  t.after(() => rm(partialRoot, { recursive: true, force: true }));
  const first = createEventArchive({ root: partialRoot, compression: "none" });
  await first.append(event(0));
  await first.close();
  const continued = createEventArchive({ root: partialRoot, compression: "none" });
  await continued.append(event(1));
  await continued.close();
  const activePath = (await files(partialRoot)).find(path => path.endsWith(".jsonl"));
  assert.ok(activePath);
  await appendFile(activePath, "{\"eventId\":\"incomplete");
  const strict = createEventArchive({ root: partialRoot });
  await assert.rejects(
    (async () => { for await (const _item of strict.replay({ tenantId: "tenant/a", conversationId: "conversation_%2F" })) void _item; })(),
    { code: "SEGMENT_CHECKSUM_MISMATCH" },
  );
  const recovered = createEventArchive({ root: partialRoot, partialRecovery: "truncate" });
  const rows = [];
  for await (const item of recovered.replay({ tenantId: "tenant/a", conversationId: "conversation_%2F" })) rows.push(item);
  assert.deepEqual(rows.map(item => item.seq), [0, 1]);
  await recovered.close();
});

test("event archive never replays data from a different scope", async t => {
  const root = await mkdtemp(join(tmpdir(), "agent-kernel-events-scope-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archive = createEventArchive({ root, compression: "none" });
  await archive.append(event(0));
  await archive.close();
  const segment = (await files(root)).find(path => path.endsWith(".jsonl"));
  assert.ok(segment);
  const tampered = JSON.parse(await readFile(segment, "utf8")) as Record<string, unknown>;
  tampered.tenantId = "other-tenant";
  await writeFile(segment, JSON.stringify(tampered) + "\n");
  await rm(segment + ".meta.json", { force: true });
  const reopened = createEventArchive({ root });
  await assert.rejects(
    (async () => {
      for await (const _item of reopened.replay({ tenantId: "tenant/a", conversationId: "conversation_%2F" })) void _item;
    })(),
    { code: "ARCHIVE_SCOPE_MISMATCH" },
  );
  await reopened.close();
});

test("separate archive instances fence concurrent writers and preserve idempotency", async t => {
  const root = await mkdtemp(join(tmpdir(), "agent-kernel-events-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = createEventArchive({ root, lockTimeoutMs: 1000, lockStaleMs: 2000 });
  const second = createEventArchive({ root, lockTimeoutMs: 1000, lockStaleMs: 2000 });
  const results = await Promise.all([first.append(event(0)), second.append(event(0))]);
  assert.deepEqual(results.map(item => item.created).sort(), [false, true]);
  const next = await Promise.all([first.append(event(1)), second.append(event(1))]);
  assert.deepEqual(next.map(item => item.created).sort(), [false, true]);
  const rows = [];
  for await (const item of first.replay({ tenantId: "tenant/a", conversationId: "conversation_%2F" })) rows.push(item);
  assert.deepEqual(rows.map(item => item.seq), [0, 1]);
  await first.close();
  await second.close();
});

test("a stale archive writer lease is fenced and recovered", async t => {
  const root = await mkdtemp(join(tmpdir(), "agent-kernel-events-stale-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tenant = Buffer.from("tenant/a", "utf8").toString("base64url");
  const conversation = Buffer.from("conversation_%2F", "utf8").toString("base64url");
  const directory = join(root, tenant, conversation);
  const lock = join(directory, ".writer.lock");
  await mkdir(directory, { recursive: true });
  await writeFile(lock, JSON.stringify({ token: "crashed-process", pid: 999999, createdAt: "2020-01-01T00:00:00.000Z" }));
  const old = new Date(Date.now() - 10_000);
  await utimes(lock, old, old);
  const archive = createEventArchive({ root, lockTimeoutMs: 500, lockStaleMs: 500, lockRetryMs: 1 });
  assert.equal((await archive.append(event(0))).created, true);
  await archive.close();
});

test("an incomplete compressed replacement does not hide its plain segment", async t => {
  const root = await mkdtemp(join(tmpdir(), "agent-kernel-events-compress-crash-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archive = createEventArchive({ root, compression: "none" });
  await archive.append(event(0));
  await archive.close();
  const plain = (await files(root)).find(path => path.endsWith(".jsonl"));
  assert.ok(plain);
  await writeFile(plain + ".gz", "incomplete compressed replacement");
  const reopened = createEventArchive({ root, compression: "none" });
  const rows = [];
  for await (const item of reopened.replay({ tenantId: "tenant/a", conversationId: "conversation_%2F" })) rows.push(item);
  assert.deepEqual(rows.map(item => item.seq), [0]);
  await reopened.close();
});

test("event archive fences concurrent writers from separate instances", async t => {
  const root = await mkdtemp(join(tmpdir(), "agent-kernel-events-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = createEventArchive({ root, compression: "none", lockTimeoutMs: 2_000 });
  const second = createEventArchive({ root, compression: "none", lockTimeoutMs: 2_000 });
  await first.append(event(0));
  const results = await Promise.all([second.append(event(1)), first.append(event(1))]);
  assert.equal(results.filter(item => item.created).length, 1);
  assert.equal(results.filter(item => !item.created).length, 1);
  const replayed = [];
  for await (const item of second.replay({ tenantId: "tenant/a", conversationId: "conversation_%2F" })) replayed.push(item);
  assert.deepEqual(replayed.map(item => item.seq), [0, 1]);
  await first.close();
  await second.close();
});
