import { createHash, randomUUID } from "node:crypto";
import { gzip, gunzip, zstdCompress, zstdDecompress } from "node:zlib";
import { promisify } from "node:util";
import {
  access,
  appendFile,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const compressZstd = promisify(zstdCompress);
const decompressZstd = promisify(zstdDecompress);
const MAX_EVENT_BYTES = 8 * 1024 * 1024;
const DEFAULT_SEGMENT_BYTES = 8 * 1024 * 1024;
const EVENT_FILE = /^events-(\d{6})\.jsonl(?:\.(?:gz|zst))?$/;

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface ArchiveEventEnvelope {
  eventId: string;
  schemaVersion: number;
  tenantId: string;
  principalId?: string;
  botId?: string;
  projectId?: string;
  workspaceId?: string;
  conversationId: string;
  sessionId?: string;
  turnId?: string;
  runId?: string;
  executionId?: string;
  taskId?: string;
  seq: number;
  type: string;
  producer: string;
  occurredAt: string;
  causationId?: string;
  correlationId?: string;
  idempotencyKey?: string;
  payload: JsonValue;
}

export interface EventArchiveOptions {
  /** Root directory for the archive tree. */
  root: string;
  /** Maximum uncompressed JSONL segment size. Defaults to 8 MiB. */
  maxSegmentBytes?: number;
  /** Compress completed segments. Active segments remain plain JSONL. */
  compression?: "none" | "gzip" | "zstd";
  /** Recover a final unterminated JSONL record after an interrupted write. */
  partialRecovery?: "strict" | "truncate";
  /** Maximum time to wait for another process' writer lock. */
  lockTimeoutMs?: number;
  /** Lock age after which a crashed writer may be fenced and recovered. */
  lockStaleMs?: number;
  /** Poll interval while waiting for a writer lock. */
  lockRetryMs?: number;
}

export interface ArchiveScope {
  tenantId: string;
  conversationId: string;
}

export interface ArchiveWatermark extends ArchiveScope {
  seq: number;
  segment: string;
  checksum: string;
  bytes: number;
  updatedAt: string;
}

export interface ArchiveAppendResult {
  created: boolean;
  watermark: ArchiveWatermark;
}

export interface ArchiveReplayOptions {
  after?: number;
  until?: number;
}

export interface EventArchive {
  append(event: ArchiveEventEnvelope): Promise<ArchiveAppendResult>;
  /** Validate and append an exported stream into this archive. */
  importEvents(
    events: Iterable<ArchiveEventEnvelope> | AsyncIterable<ArchiveEventEnvelope>,
  ): Promise<{ created: number }>;
  replay(
    scope: ArchiveScope,
    options?: ArchiveReplayOptions,
  ): AsyncGenerator<ArchiveEventEnvelope, void, unknown>;
  watermark(scope: ArchiveScope): Promise<ArchiveWatermark | null>;
  close(): Promise<void>;
}

interface SegmentInfo {
  path: string;
  name: string;
  index: number;
  month: string;
  compressed: boolean;
}

interface StreamState {
  scope: ArchiveScope;
  loaded: boolean;
  lastSeq: number;
  events: Map<string, string>;
  idempotency: Map<string, string>;
  current?: SegmentInfo;
  bytes: number;
  checksum: string;
}

interface WriterLock {
  assertOwned(): Promise<void>;
  release(): Promise<void>;
}

function fail(code: string): never {
  throw Object.assign(Error("Event archive: " + code), { code });
}

function validText(value: unknown, field: string, max = 512): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.includes("\0") ||
    !value.isWellFormed() ||
    Buffer.byteLength(value) > max
  )
    fail("INVALID_" + field.toUpperCase());
  return value;
}

function validScope(scope: ArchiveScope): ArchiveScope {
  return {
    tenantId: validText(scope?.tenantId, "tenant_id"),
    conversationId: validText(scope?.conversationId, "conversation_id"),
  };
}

function encodePath(value: string): string {
  // A reversible, collision-free path component. Replacing percent escapes
  // with an underscore would make values such as `a/b` and `a_2Fb` collide.
  return Buffer.from(value, "utf8").toString("base64url");
}

function month(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) fail("INVALID_OCCURRED_AT");
  return date.toISOString().slice(0, 7);
}

function safeJson(value: unknown): string {
  let result: string | undefined;
  try {
    result = JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "number" && !Number.isFinite(item)) fail("INVALID_JSON");
      if (typeof item === "undefined" || typeof item === "function" || typeof item === "symbol")
        fail("INVALID_JSON");
      return item;
    });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) throw error;
    fail("INVALID_JSON");
  }
  if (!result || Buffer.byteLength(result) > MAX_EVENT_BYTES) fail("EVENT_TOO_LARGE");
  return result;
}

function validateEvent(input: ArchiveEventEnvelope): ArchiveEventEnvelope {
  const event = structuredClone(input);
  validText(event.eventId, "event_id");
  validText(event.tenantId, "tenant_id");
  validText(event.conversationId, "conversation_id");
  validText(event.type, "type");
  validText(event.producer, "producer");
  if (!Number.isSafeInteger(event.schemaVersion) || event.schemaVersion < 1)
    fail("INVALID_SCHEMA_VERSION");
  if (!Number.isSafeInteger(event.seq) || event.seq < 0) fail("INVALID_SEQUENCE");
  month(event.occurredAt);
  safeJson(event.payload);
  for (const key of [
    "principalId", "botId", "projectId", "workspaceId", "sessionId", "turnId",
    "runId", "executionId", "taskId", "causationId", "correlationId", "idempotencyKey",
  ] as const) {
    if (event[key] !== undefined) validText(event[key], key);
  }
  return event;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonical(event: ArchiveEventEnvelope): string {
  return safeJson(event);
}

function streamKey(scope: ArchiveScope): string {
  return scope.tenantId + "\0" + scope.conversationId;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Acquire a per-conversation filesystem lease. The in-process queue keeps one
 * archive instance ordered, while this lease fences writers in separate Host
 * processes. A stale lease is atomically renamed away before a new token is
 * created. Every writer checks its token again before mutating the archive, so
 * a process resumed after a crash window cannot append with an old lease.
 */
async function acquireWriterLock(
  root: string,
  scope: ArchiveScope,
  timeoutMs: number,
  staleMs: number,
  retryMs: number,
): Promise<WriterLock> {
  const directory = join(root, encodePath(scope.tenantId), encodePath(scope.conversationId));
  const path = join(directory, ".writer.lock");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const token = randomUUID();
    try {
      const handle = await open(path, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify({ token, pid: process.pid, createdAt: new Date().toISOString() }) + "\n", "utf8");
        await handle.sync();
      } catch (error) {
        await handle.close().catch(() => undefined);
        await rm(path, { force: true }).catch(() => undefined);
        throw error;
      }
      let released = false;
      const heartbeat = setInterval(() => {
        void utimes(path, new Date(), new Date()).catch(() => undefined);
      }, Math.max(10, Math.floor(staleMs / 3)));
      heartbeat.unref?.();
      const assertOwned = async () => {
        if (released) fail("ARCHIVE_LOCK_LOST");
        let current: { token?: unknown };
        try {
          current = JSON.parse(await readFile(path, "utf8")) as { token?: unknown };
        } catch {
          fail("ARCHIVE_LOCK_LOST");
        }
        if (current.token !== token) fail("ARCHIVE_LOCK_LOST");
      };
      const release = async () => {
        if (released) return;
        released = true;
        clearInterval(heartbeat);
        try {
          const current = JSON.parse(await readFile(path, "utf8")) as { token?: unknown };
          if (current.token === token) await rm(path, { force: true });
        } catch {
          // A different writer may already have fenced this token. Never
          // remove its lock during cleanup.
        } finally {
          await handle.close().catch(() => undefined);
        }
      };
      return { assertOwned, release };
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "EEXIST")) throw error;
      try {
        const info = await stat(path);
        if (Date.now() - info.mtimeMs > staleMs) {
          // Age alone is not sufficient. A compression or metadata write may
          // legitimately run longer than the stale threshold. Reclaim only
          // when the recorded owner process is no longer alive. This keeps a
          // healthy long-running writer from being fenced by a second host.
          let ownerAlive = true;
          try {
            const owner = JSON.parse(await readFile(path, "utf8")) as { pid?: unknown };
            const pid = owner.pid;
            if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) ownerAlive = false;
            else {
              try { process.kill(pid, 0); }
              catch (probe) {
                ownerAlive = Boolean(probe && typeof probe === "object" && "code" in probe && probe.code === "EPERM");
              }
            }
          } catch {
            ownerAlive = false;
          }
          if (!ownerAlive) {
            const quarantine = `${path}.stale-${randomUUID()}`;
            try {
              await rename(path, quarantine);
              await rm(quarantine, { force: true });
            } catch (race) {
              if (!(race && typeof race === "object" && "code" in race && race.code === "ENOENT")) throw race;
            }
            continue;
          }
        }
      } catch (race) {
        if (!(race && typeof race === "object" && "code" in race && race.code === "ENOENT")) throw race;
      }
      if (Date.now() >= deadline) fail("ARCHIVE_LOCK_TIMEOUT");
      await wait(retryMs);
    }
  }
}

async function atomicJson(path: string, value: unknown): Promise<void> {
  const temp = path + ".tmp-" + process.pid + "-" + Math.random().toString(16).slice(2);
  await writeFile(temp, safeJson(value) + "\n", { mode: 0o600 });
  await rename(temp, path);
}

async function readSegment(path: string, compressed: boolean): Promise<string> {
  const bytes = await readFile(path);
  if (!compressed) return bytes.toString("utf8");
  if (path.endsWith(".zst")) return (await decompressZstd(bytes)).toString("utf8");
  return (await decompress(bytes)).toString("utf8");
}

async function segmentFiles(root: string, scope: ArchiveScope): Promise<SegmentInfo[]> {
  const base = join(root, encodePath(scope.tenantId), encodePath(scope.conversationId));
  if (!(await exists(base))) return [];
  const months = (await readdir(base, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  const segments: SegmentInfo[] = [];
  for (const currentMonth of months) {
    const directory = join(base, currentMonth);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const match = EVENT_FILE.exec(entry.name);
      if (!match) continue;
      segments.push({
        path: join(directory, entry.name),
        name: entry.name,
        index: Number(match[1]),
        month: currentMonth,
        compressed: entry.name.endsWith(".gz") || entry.name.endsWith(".zst"),
      });
    }
  }
  // Segment indexes are allocated per conversation and preserve append order.
  // Calendar directories are only a retention/layout hint. Sorting by month
  // first would reorder a late event whose occurredAt crosses a month.
  segments.sort((a, b) => a.index - b.index || a.month.localeCompare(b.month));
  const unique: SegmentInfo[] = [];
  for (const segment of segments) {
    const prior = unique.at(-1);
    if (!prior || prior.index !== segment.index) {
      unique.push(segment);
      continue;
    }
    // Compression finalization writes the compressed replacement before
    // unlinking the plain file. If a process dies before metadata is durable,
    // keep the plain segment as the authoritative copy and retry compression
    // on the next append or close. A compressed segment is preferred only
    // after its completion metadata exists.
    if (!prior.compressed && segment.compressed) {
      if (await exists(segment.path + ".meta.json")) unique[unique.length - 1] = segment;
      continue;
    }
    if (prior.compressed && !segment.compressed) {
      if (!(await exists(prior.path + ".meta.json"))) unique[unique.length - 1] = segment;
      continue;
    }
    fail("ARCHIVE_SEGMENT_CONFLICT");
  }
  return unique;
}

function parseLines(text: string, allowTrailingPartial = false): ArchiveEventEnvelope[] {
  const lines = text.split("\n");
  const terminated = lines.at(-1) === "";
  if (terminated) lines.pop();
  const parsed: ArchiveEventEnvelope[] = [];
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) fail("INVALID_ARCHIVE_LINE");
    try {
      parsed.push(validateEvent(JSON.parse(line) as ArchiveEventEnvelope));
    } catch (error) {
      if (allowTrailingPartial && !terminated && index === lines.length - 1) break;
      if (error && typeof error === "object" && "code" in error) throw error;
      fail("INVALID_ARCHIVE_JSON");
    }
  }
  return parsed;
}

interface SegmentMetadata {
  firstSeq: number;
  lastSeq: number;
  bytes: number;
  sha256: string;
  compression: "gzip" | "zstd" | "none";
  complete: boolean;
}

async function readSegmentMetadata(segment: SegmentInfo, text: string): Promise<void> {
  const path = segment.path + ".meta.json";
  if (!(await exists(path))) {
    if (segment.compressed) fail("MISSING_SEGMENT_META");
    return;
  }
  let metadata: SegmentMetadata;
  try {
    metadata = JSON.parse(await readFile(path, "utf8")) as SegmentMetadata;
  } catch {
    fail("INVALID_SEGMENT_META");
  }
  if (!metadata || metadata.complete !== true ||
      metadata.sha256 !== digest(text) || metadata.bytes !== Buffer.byteLength(text) ||
      metadata.compression !== (segment.compressed ? (segment.path.endsWith(".zst") ? "zstd" : "gzip") : "none") ||
      !Number.isSafeInteger(metadata.firstSeq) || !Number.isSafeInteger(metadata.lastSeq))
    fail("SEGMENT_CHECKSUM_MISMATCH");
}

async function readArchiveSegment(
  segment: SegmentInfo,
  partialRecovery: "strict" | "truncate",
): Promise<ArchiveEventEnvelope[]> {
  let text = await readSegment(segment.path, segment.compressed);
  if (!segment.compressed && partialRecovery === "truncate" && !text.endsWith("\n")) {
    const finalLine = text.slice(text.lastIndexOf("\n") + 1);
    try {
      JSON.parse(finalLine);
    } catch {
      const validBytes = text.lastIndexOf("\n") + 1;
      await truncate(segment.path, validBytes);
      // Completion metadata describes the pre-crash bytes. It must be
      // regenerated on the next close after the tail is repaired.
      await rm(segment.path + ".meta.json", { force: true });
      text = text.slice(0, validBytes);
    }
  }
  await readSegmentMetadata(segment, text);
  return parseLines(text, partialRecovery === "truncate" && !segment.compressed);
}

export function createEventArchive(options: EventArchiveOptions): EventArchive {
  const root = validText(options?.root, "root", 4096);
  const maxSegmentBytes = options.maxSegmentBytes ?? DEFAULT_SEGMENT_BYTES;
  if (!Number.isSafeInteger(maxSegmentBytes) || maxSegmentBytes < 1024) fail("INVALID_SEGMENT_SIZE");
  const compression = options.compression ?? "none";
  if (compression !== "none" && compression !== "gzip" && compression !== "zstd") fail("INVALID_COMPRESSION");
  const partialRecovery = options.partialRecovery ?? "strict";
  if (partialRecovery !== "strict" && partialRecovery !== "truncate") fail("INVALID_PARTIAL_RECOVERY");
  const lockTimeoutMs = options.lockTimeoutMs ?? 30000;
  const lockStaleMs = options.lockStaleMs ?? 60000;
  const lockRetryMs = options.lockRetryMs ?? 25;
  if (!Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs < 1 ||
      !Number.isSafeInteger(lockStaleMs) || lockStaleMs < 1 ||
      !Number.isSafeInteger(lockRetryMs) || lockRetryMs < 1)
    fail("INVALID_LOCK_OPTIONS");
  const states = new Map<string, StreamState>();
  let closed = false;
  let tail = Promise.resolve();

  const enqueue = <T,>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work);
    tail = next.then(() => undefined, () => undefined);
    return next;
  };

  async function load(scope: ArchiveScope): Promise<StreamState> {
    const normalized = validScope(scope);
    const key = streamKey(normalized);
    const old = states.get(key);
    if (old?.loaded) return old;
    const state: StreamState = {
      scope: normalized,
      loaded: true,
      lastSeq: -1,
      events: new Map(),
      idempotency: new Map(),
      bytes: 0,
      checksum: "",
    };
    const segments = await segmentFiles(root, normalized);
    for (const segment of segments) {
      const parsed = await readArchiveSegment(segment, partialRecovery);
      const text = await readSegment(segment.path, segment.compressed);
      for (const event of parsed) {
        if (event.tenantId !== normalized.tenantId || event.conversationId !== normalized.conversationId)
          fail("ARCHIVE_SCOPE_MISMATCH");
        const encoded = canonical(event);
        const prior = state.events.get(event.eventId);
        if (prior && prior !== digest(encoded)) fail("ARCHIVE_CONFLICT");
        if (prior) continue;
        if (event.seq <= state.lastSeq) fail("ARCHIVE_SEQUENCE");
        if (state.lastSeq >= 0 && event.seq !== state.lastSeq + 1) fail("ARCHIVE_GAP");
        if (event.idempotencyKey) {
          const oldEvent = state.idempotency.get(event.idempotencyKey);
          if (oldEvent && oldEvent !== event.eventId) fail("ARCHIVE_IDEMPOTENCY_CONFLICT");
          state.idempotency.set(event.idempotencyKey, event.eventId);
        }
        state.events.set(event.eventId, digest(encoded));
        state.lastSeq = event.seq;
      }
      if (segment === segments.at(-1)) {
        state.checksum = digest(text);
        state.bytes = Buffer.byteLength(text);
        if (!segment.compressed) state.current = segment;
      }
    }
    states.set(key, state);
    return state;
  }

  async function writeWatermark(state: StreamState): Promise<ArchiveWatermark> {
    // A reopened archive may have only finalized (compressed) segments. A
    // duplicate idempotent append still needs to return the durable cursor.
    // Reuse its persisted watermark instead of pretending an active segment
    // exists.
    if (!state.current) {
      const value = await watermark(state.scope);
      if (!value) fail("ARCHIVE_NO_WATERMARK");
      return value;
    }
    const segmentPath = state.current.path;
    const info: ArchiveWatermark = {
      ...state.scope,
      seq: state.lastSeq,
      segment: state.current.name,
      checksum: state.checksum,
      bytes: state.bytes,
      updatedAt: new Date().toISOString(),
    };
    await atomicJson(join(dirname(segmentPath), "watermark.json"), info);
    return info;
  }

  async function finalize(state: StreamState, fence?: WriterLock): Promise<void> {
    const current = state.current;
    if (!current || !(await exists(current.path))) return;
    await fence?.assertOwned();
    const raw = await readFile(current.path);
    const checksum = digest(raw.toString("utf8"));
    let finalizedPath = current.path;
    let metadataPath = current.path;
    if (compression !== "none") {
      const suffix = compression === "gzip" ? ".gz" : ".zst";
      const target = current.path + suffix;
      const bytes = compression === "gzip" ? await compress(raw) : await compressZstd(raw);
      await fence?.assertOwned();
      await writeFile(target, bytes, { mode: 0o600 });
      finalizedPath = target;
      metadataPath = target;
    }
    state.checksum = checksum;
    state.bytes = raw.byteLength;
    const metadata = {
      firstSeq: state.lastSeq - countLines(raw.toString("utf8")) + 1,
      lastSeq: state.lastSeq,
      bytes: raw.byteLength,
      sha256: checksum,
      compression,
      complete: true,
    };
    // Write the integrity record before removing the plain segment. If the
    // process stops between these operations, segment discovery can safely
    // select the compressed copy and still verify it. Removing first would
    // leave an unreadable compressed segment without metadata.
    await fence?.assertOwned();
    await atomicJson(metadataPath + ".meta.json", metadata);
    if (compression !== "none") {
      await fence?.assertOwned();
      await rm(current.path);
      state.current = { ...current, path: finalizedPath, name: current.name + (compression === "gzip" ? ".gz" : ".zst"), compressed: true };
    }
  }

  function countLines(text: string): number {
    return text ? text.split("\n").filter(Boolean).length : 0;
  }

  async function append(eventInput: ArchiveEventEnvelope): Promise<ArchiveAppendResult> {
    return enqueue(async () => {
      if (closed) fail("CLOSED");
      const event = validateEvent(eventInput);
      const scope = validScope(event);
      const fence = await acquireWriterLock(root, scope, lockTimeoutMs, lockStaleMs, lockRetryMs);
      try {
        // Another process may have appended since this instance loaded its
        // in-memory state. Rebuild under the filesystem lease before deciding
        // sequence, idempotency and duplicate outcomes.
        states.delete(streamKey(scope));
        const state = await load(scope);
        await fence.assertOwned();
        const encoded = canonical(event);
        const checksum = digest(encoded);
        const existing = state.events.get(event.eventId);
        if (existing) {
          if (existing !== checksum) fail("ARCHIVE_CONFLICT");
          return { created: false, watermark: await writeWatermark(state) };
        }
        if (event.idempotencyKey) {
          const old = state.idempotency.get(event.idempotencyKey);
          if (old && old !== event.eventId) fail("ARCHIVE_IDEMPOTENCY_CONFLICT");
        }
        if (state.lastSeq >= 0 && event.seq !== state.lastSeq + 1) fail("ARCHIVE_GAP");
        const currentMonth = month(event.occurredAt);
        if (state.current && (state.current.month !== currentMonth || state.bytes + Buffer.byteLength(encoded) + 1 > maxSegmentBytes)) {
          await finalize(state, fence);
          state.current = undefined;
          state.bytes = 0;
        }
        if (!state.current) {
          const segments = await segmentFiles(root, scope);
          const index = Math.max(0, ...segments.map((item) => item.index)) + 1;
          const directory = join(root, encodePath(scope.tenantId), encodePath(scope.conversationId), currentMonth);
          await fence.assertOwned();
          await mkdir(directory, { recursive: true, mode: 0o700 });
          const name = `events-${String(index).padStart(6, "0")}.jsonl`;
          state.current = { path: join(directory, name), name, index, month: currentMonth, compressed: false };
          state.bytes = 0;
        }
        // A plain segment can be reopened for appending after a clean close.
        // Its previous completion metadata is no longer valid once new bytes
        // are added, so remove it before writing the next line.
        await fence.assertOwned();
        await rm(state.current.path + ".meta.json", { force: true });
        const line = encoded + "\n";
        await fence.assertOwned();
        await appendFile(state.current.path, line, { mode: 0o600 });
        state.bytes += Buffer.byteLength(line);
        state.checksum = digest((await readFile(state.current.path)).toString("utf8"));
        state.events.set(event.eventId, checksum);
        if (event.idempotencyKey) state.idempotency.set(event.idempotencyKey, event.eventId);
        state.lastSeq = event.seq;
        await fence.assertOwned();
        return { created: true, watermark: await writeWatermark(state) };
      } finally {
        await fence.release();
      }
    });
  }

  async function* replay(scopeInput: ArchiveScope, options: ArchiveReplayOptions = {}) {
    const scope = validScope(scopeInput);
    const after = options.after ?? -1;
    const until = options.until ?? Number.MAX_SAFE_INTEGER;
    if (!Number.isSafeInteger(after) || after < -1 || !Number.isSafeInteger(until) || until < after)
      fail("INVALID_REPLAY_RANGE");
    const segments = await segmentFiles(root, scope);
    let expected = after + 1;
    for (const segment of segments) {
      for (const event of await readArchiveSegment(segment, partialRecovery)) {
        if (event.tenantId !== scope.tenantId || event.conversationId !== scope.conversationId)
          fail("ARCHIVE_SCOPE_MISMATCH");
        if (event.seq < expected) continue;
        if (event.seq !== expected) fail("ARCHIVE_GAP");
        if (event.seq > until) return;
        yield event;
        expected++;
      }
    }
  }

  async function importEvents(
    events: Iterable<ArchiveEventEnvelope> | AsyncIterable<ArchiveEventEnvelope>,
  ): Promise<{ created: number }> {
    let created = 0;
    // Appending through the same fenced path as live events gives imports the
    // same ordering, idempotency and checksum checks. A later bad event does
    // not make earlier durable events disappear, so callers can resume from
    // the returned archive watermark.
    for await (const event of events) {
      if ((await append(event)).created) created++;
    }
    return { created };
  }

  async function watermark(scopeInput: ArchiveScope): Promise<ArchiveWatermark | null> {
    const scope = validScope(scopeInput);
    const segments = await segmentFiles(root, scope);
    const last = segments.at(-1);
    const path = last && join(dirname(last.path), "watermark.json");
    if (!path || !(await exists(path))) return null;
    try {
      const value = JSON.parse(await readFile(path, "utf8")) as ArchiveWatermark;
      if (value.tenantId !== scope.tenantId || value.conversationId !== scope.conversationId) fail("ARCHIVE_SCOPE_MISMATCH");
      const events = await readArchiveSegment(last, partialRecovery);
      const text = await readSegment(last.path, last.compressed);
      if (events.some((event) => event.tenantId !== scope.tenantId || event.conversationId !== scope.conversationId))
        fail("ARCHIVE_SCOPE_MISMATCH");
      if (value.segment !== last.name || value.seq !== events.at(-1)?.seq ||
          value.checksum !== digest(text) || value.bytes !== Buffer.byteLength(text))
        fail("WATERMARK_MISMATCH");
      return value;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error) throw error;
      fail("INVALID_WATERMARK");
    }
  }

  async function close(): Promise<void> {
    await enqueue(async () => {
      if (closed) return;
      for (const previous of [...states.values()]) {
        const fence = await acquireWriterLock(root, previous.scope, lockTimeoutMs, lockStaleMs, lockRetryMs);
        try {
          states.delete(streamKey(previous.scope));
          const state = await load(previous.scope);
          await finalize(state, fence);
          await fence.assertOwned();
          if (state.current) await writeWatermark(state);
        } finally {
          await fence.release();
        }
      }
      closed = true;
    });
  }

  return Object.freeze({ append, importEvents, replay, watermark, close });
}
