import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export type MemoryOwnerType = "user" | "bot" | "project" | "task" | "fleet";
export interface MemoryScope {
  tenantId: string;
  ownerType: MemoryOwnerType;
  ownerId: string;
  namespace: string;
}
export interface MemoryRecord {
  memoryId: string;
  tenantId: string;
  ownerType: MemoryOwnerType;
  ownerId: string;
  scope: string;
  kind: string;
  content: string;
  state: "candidate" | "confirmed" | "active" | "superseded" | "retired" | "conflicted" | "deleted";
  authority: string;
  sourceEvents: string[];
  sourceProvider: string;
  confidence?: number;
  revision: number;
  validFrom?: string;
  validUntil?: string;
  externalRef?: string;
  checksum: string;
}
export interface MemoryCapabilities {
  semanticSearch: boolean;
  keywordSearch: boolean;
  temporalSearch: boolean;
  versioning: boolean;
  deletion: boolean;
  conflictResolution: boolean;
  tenantIsolation: boolean;
  externalReferences: boolean;
  synchronousWrite: boolean;
  asyncWrite: boolean;
}
export interface MemoryRecallInput { scope: MemoryScope; query: string; limit?: number; signal?: AbortSignal }
export interface MemoryRecallResult { records: MemoryRecord[]; provider: string; degraded?: boolean }
export interface MemoryRetainInput { scope: MemoryScope; record: MemoryRecord; signal?: AbortSignal }
export interface MemoryUpdateInput { scope: MemoryScope; memoryId: string; expectedRevision: number; patch: Partial<Pick<MemoryRecord, "content" | "kind" | "state" | "confidence" | "validUntil" | "externalRef">>; signal?: AbortSignal }
export interface MemoryForgetInput { scope: MemoryScope; memoryId: string; expectedRevision?: number; signal?: AbortSignal }
export interface MemorySnapshotInput { scope: MemoryScope; signal?: AbortSignal }
export interface MemoryProviderSnapshot { provider: string; scope: MemoryScope; revision: number; records: MemoryRecord[]; checksum: string }
export interface MemoryWriteResult { provider: string; record: MemoryRecord; revision: number }
export interface ProviderHealth { provider: string; status: "ok" | "degraded" | "unavailable"; checkedAt: string; detail?: string }

export interface MemoryProvider {
  capabilities(): Promise<MemoryCapabilities>;
  recall(input: MemoryRecallInput): Promise<MemoryRecallResult>;
  retain(input: MemoryRetainInput): Promise<MemoryWriteResult>;
  update(input: MemoryUpdateInput): Promise<MemoryWriteResult>;
  forget(input: MemoryForgetInput): Promise<MemoryWriteResult>;
  snapshot(input: MemorySnapshotInput): Promise<MemoryProviderSnapshot>;
  health(): Promise<ProviderHealth>;
}

/** A memory outage must not block an otherwise valid conversation turn. */
export async function recallWithFallback(provider: MemoryProvider, input: MemoryRecallInput): Promise<MemoryRecallResult> {
  try {
    return await provider.recall(input);
  } catch (error) {
    if (error instanceof MemoryProviderError && (error.code === "TIMEOUT" || error.code === "UNAVAILABLE"))
      return { provider: "unavailable", records: [], degraded: true };
    throw error;
  }
}

export class MemoryProviderError extends Error {
  constructor(readonly code: "INVALID_SCOPE" | "INVALID_INPUT" | "TIMEOUT" | "UNAVAILABLE" | "CONFLICT" | "DENIED", message?: string, options?: ErrorOptions) {
    super(message ?? code, options);
    this.name = "MemoryProviderError";
  }
}

interface MemoryAdapter {
  capabilities(): Promise<MemoryCapabilities> | MemoryCapabilities;
  recall(input: MemoryRecallInput): Promise<MemoryRecallResult>;
  retain(input: MemoryRetainInput): Promise<MemoryWriteResult>;
  update(input: MemoryUpdateInput): Promise<MemoryWriteResult>;
  forget(input: MemoryForgetInput): Promise<MemoryWriteResult>;
  snapshot(input: MemorySnapshotInput): Promise<MemoryProviderSnapshot>;
  health(): Promise<ProviderHealth>;
}

const ids = (value: unknown, name: string, max = 512): string => {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || !value.isWellFormed() || value.length > max)
    throw new MemoryProviderError("INVALID_SCOPE", `${name} is invalid`);
  return value;
};
function scope(value: MemoryScope): MemoryScope {
  if (!value || typeof value !== "object") throw new MemoryProviderError("INVALID_SCOPE");
  if (!["user", "bot", "project", "task", "fleet"].includes(value.ownerType))
    throw new MemoryProviderError("INVALID_SCOPE", "ownerType is invalid");
  return { tenantId: ids(value.tenantId, "tenantId"), ownerType: value.ownerType, ownerId: ids(value.ownerId, "ownerId"), namespace: ids(value.namespace, "namespace") };
}
function checkInput(input: { scope: MemoryScope; signal?: AbortSignal }) {
  const result = { ...input, scope: scope(input.scope) };
  result.signal?.throwIfAborted();
  return result;
}
function timeoutSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timer = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timer]) : timer;
}
function classify(error: unknown): MemoryProviderError {
  if (error instanceof MemoryProviderError) return error;
  // AbortSignal.timeout() uses TimeoutError in current Node releases while
  // caller cancellation commonly uses AbortError. Both represent a bounded
  // operation from the provider contract's perspective.
  if (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError"))
    return new MemoryProviderError("TIMEOUT", "memory provider timed out", { cause: error });
  return new MemoryProviderError("UNAVAILABLE", error instanceof Error ? error.message : "memory provider unavailable", { cause: error instanceof Error ? error : undefined });
}

/** Wrap a provider with scope validation, deadlines and bounded transient retries. */
export function createMemoryProvider(adapter: MemoryAdapter, options: { timeoutMs?: number; maxAttempts?: number } = {}): MemoryProvider {
  const timeoutMs = options.timeoutMs ?? 5000;
  const maxAttempts = options.maxAttempts ?? 2;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || !Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 5)
    throw new RangeError("Invalid memory provider options");
  async function run<T extends { scope: MemoryScope; signal?: AbortSignal }, R>(input: T, operation: (value: T & { signal: AbortSignal }) => Promise<R>, retry = true): Promise<R> {
    const checked = checkInput(input) as T;
    let last: unknown;
    const attempts = retry ? maxAttempts : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const signal = timeoutSignal(checked.signal, timeoutMs);
      try {
        // Not every third-party adapter is implemented with fetch or another
        // abort-aware primitive. Race the adapter against the deadline so the
        // SPI still has a hard timeout even when an adapter ignores `signal`.
        let removeAbortListener: (() => void) | undefined;
        const aborted = new Promise<never>((_, reject) => {
          const rejectAborted = () => reject(signal.reason ?? new DOMException("The operation timed out", "TimeoutError"));
          if (signal.aborted) {
            rejectAborted();
            return;
          }
          signal.addEventListener("abort", rejectAborted, { once: true });
          removeAbortListener = () => signal.removeEventListener("abort", rejectAborted);
        });
        try {
          return await Promise.race([operation({ ...checked, signal }), aborted]);
        } finally {
          removeAbortListener?.();
        }
      } catch (error) {
        last = error;
        const classified = classify(error);
        if (!["TIMEOUT", "UNAVAILABLE"].includes(classified.code) || attempt + 1 === attempts) throw classified;
      }
    }
    throw classify(last);
  }
  async function control<R>(operation: () => Promise<R>): Promise<R> {
    const signal = timeoutSignal(undefined, timeoutMs);
    let removeAbortListener: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      const rejectAborted = () => reject(signal.reason ?? new DOMException("The operation timed out", "TimeoutError"));
      if (signal.aborted) {
        rejectAborted();
        return;
      }
      signal.addEventListener("abort", rejectAborted, { once: true });
      removeAbortListener = () => signal.removeEventListener("abort", rejectAborted);
    });
    try {
      return await Promise.race([operation(), aborted]);
    } catch (error) {
      throw classify(error);
    } finally {
      removeAbortListener?.();
    }
  }
  return Object.freeze({
    capabilities: () => control(async () => adapter.capabilities()),
    recall: (input: MemoryRecallInput) => run(input, (value) => adapter.recall(value)),
    // Writes are deliberately single-attempt. A provider may have committed a
    // write before the transport failed, so retrying without an idempotency key
    // could duplicate durable memory. Callers can retry with the same memoryId
    // and revision fence after reconciling the provider.
    retain: (input: MemoryRetainInput) => run(input, (value) => adapter.retain(value), false),
    update: (input: MemoryUpdateInput) => run(input, (value) => adapter.update(value), false),
    forget: (input: MemoryForgetInput) => run(input, (value) => adapter.forget(value), false),
    snapshot: (input: MemorySnapshotInput) => run(input, (value) => adapter.snapshot(value)),
    health: () => control(async () => adapter.health()),
  });
}

const markdownCapabilities: MemoryCapabilities = Object.freeze({
  semanticSearch: false, keywordSearch: true, temporalSearch: true, versioning: true,
  deletion: true, conflictResolution: true, tenantIsolation: true, externalReferences: true,
  synchronousWrite: true, asyncWrite: false,
});
const checksum = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const scopeKey = (s: MemoryScope) => checksum([s.tenantId, s.ownerType, s.ownerId, s.namespace]).slice(0, 32);
const markdown = (records: MemoryRecord[]) => `# Agent Kernel Memory\n\n<!-- agent-kernel-memory:v1 -->\n\n\`\`\`json\n${JSON.stringify(records)}\n\`\`\`\n`;
async function readMarkdown(file: string): Promise<MemoryRecord[]> {
  try {
    const source = await readFile(file, "utf8");
    const match = source.match(/```json\n([\s\S]*?)\n```/);
    if (!match) throw new MemoryProviderError("INVALID_INPUT", "invalid Markdown memory document");
    const rows = JSON.parse(match[1]) as unknown;
    if (!Array.isArray(rows)) throw new MemoryProviderError("INVALID_INPUT", "invalid Markdown memory records");
    return rows as MemoryRecord[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
function sameScope(record: MemoryRecord, s: MemoryScope) {
  return record.tenantId === s.tenantId && record.ownerType === s.ownerType && record.ownerId === s.ownerId && record.scope === s.namespace;
}

/** Markdown-backed provider for local, inspectable memory with atomic writes. */
export function createMarkdownMemoryProvider(rootDir: string, provider = "kernel-markdown"): MemoryProvider {
  ids(rootDir, "rootDir", 4096);
  const file = (s: MemoryScope) => join(rootDir, `${scopeKey(s)}.md`);
  async function load(s: MemoryScope) { return (await readMarkdown(file(s))).filter((row) => sameScope(row, s)); }
  async function save(s: MemoryScope, rows: MemoryRecord[]) {
    const target = file(s), temp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await mkdir(dirname(target), { recursive: true });
    await writeFile(temp, markdown(rows), { mode: 0o600 });
    await rename(temp, target);
  }
  // Markdown is a useful local provider, but each scope still needs the same
  // read-modify-write fence as a database-backed provider. Without a process
  // local queue, two concurrent retains can both read the old file and the
  // later atomic rename silently discard the first memory.
  let tail = Promise.resolve();
  const enqueue = <T,>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work);
    tail = next.then(() => undefined, () => undefined);
    return next;
  };
  const adapter: MemoryAdapter = {
    capabilities: () => markdownCapabilities,
    async recall(input) {
      return enqueue(async () => {
        const limit = input.limit ?? 8;
        if (typeof input.query !== "string" || !input.query.trim() || !Number.isSafeInteger(limit) || limit < 0 || limit > 100)
          throw new MemoryProviderError("INVALID_INPUT");
        const query = input.query.trim().toLocaleLowerCase();
        const rows = (await load(input.scope)).filter((row) => row.state !== "deleted" && row.state !== "retired" && row.content.toLocaleLowerCase().includes(query));
        return { provider, records: rows.slice(0, limit) };
      });
    },
    async retain(input) {
      return enqueue(async () => {
        const rows = await load(input.scope), record = structuredClone(input.record);
        if (!sameScope(record, input.scope) || !record.memoryId || record.revision !== 1) throw new MemoryProviderError("INVALID_INPUT");
        if (rows.some((row) => row.memoryId === record.memoryId)) throw new MemoryProviderError("CONFLICT", "memory already exists");
        record.sourceProvider = provider; record.checksum = checksum(record.content);
        await save(input.scope, [...rows, record]);
        return { provider, record, revision: record.revision };
      });
    },
    async update(input) {
      return enqueue(async () => {
        const rows = await load(input.scope), index = rows.findIndex((row) => row.memoryId === input.memoryId);
        if (index < 0) throw new MemoryProviderError("CONFLICT", "memory not found");
        const current = rows[index];
        if (current.revision !== input.expectedRevision) throw new MemoryProviderError("CONFLICT", "memory revision changed");
        const record = { ...current, ...structuredClone(input.patch), revision: current.revision + 1, checksum: "" };
        record.checksum = checksum(record.content); rows[index] = record; await save(input.scope, rows);
        return { provider, record, revision: record.revision };
      });
    },
    async forget(input) {
      return enqueue(async () => {
        const rows = await load(input.scope), index = rows.findIndex((row) => row.memoryId === input.memoryId);
        if (index < 0) throw new MemoryProviderError("CONFLICT", "memory not found");
        if (input.expectedRevision !== undefined && rows[index].revision !== input.expectedRevision) throw new MemoryProviderError("CONFLICT", "memory revision changed");
        const record = { ...rows[index], state: "deleted" as const, revision: rows[index].revision + 1, checksum: "" };
        record.checksum = checksum(record.content); rows[index] = record; await save(input.scope, rows);
        return { provider, record, revision: record.revision };
      });
    },
    async snapshot(input) {
      return enqueue(async () => {
        const records = await load(input.scope), revision = records.reduce((n, row) => Math.max(n, row.revision), 0);
        return { provider, scope: input.scope, revision, records, checksum: checksum(records) };
      });
    },
    async health() { return { provider, status: "ok", checkedAt: new Date().toISOString() }; },
  };
  return createMemoryProvider(adapter);
}

/** Generic HTTP provider. Endpoints receive and return the typed JSON contracts. */
export function createHttpMemoryProvider(options: { baseUrl: string; provider?: string; headers?: Record<string, string>; fetchImpl?: typeof fetch; timeoutMs?: number }): MemoryProvider {
  const baseUrl = options.baseUrl.replace(/\/$/, ""), provider = options.provider ?? "http-memory", fetchImpl = options.fetchImpl ?? fetch;
  ids(baseUrl, "baseUrl", 4096);
  const call = async (path: string, body?: unknown, signal?: AbortSignal) => {
    const response = await fetchImpl(`${baseUrl}/${path}`, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", ...options.headers }, body: body === undefined ? undefined : JSON.stringify(body), signal });
    const text = await response.text();
    let value: unknown; try { value = text ? JSON.parse(text) : {}; } catch { throw new MemoryProviderError("UNAVAILABLE", "invalid memory provider response"); }
    if (!response.ok) throw new MemoryProviderError(response.status === 409 ? "CONFLICT" : response.status === 403 ? "DENIED" : "UNAVAILABLE", `memory provider HTTP ${response.status}`);
    return value;
  };
  const adapter: MemoryAdapter = {
    capabilities: async () => await call("capabilities") as MemoryCapabilities,
    recall: async ({ signal, ...input }) => await call("recall", input, signal) as MemoryRecallResult,
    retain: async ({ signal, ...input }) => await call("retain", input, signal) as MemoryWriteResult,
    update: async ({ signal, ...input }) => await call("update", input, signal) as MemoryWriteResult,
    forget: async ({ signal, ...input }) => await call("forget", input, signal) as MemoryWriteResult,
    snapshot: async ({ signal, ...input }) => await call("snapshot", input, signal) as MemoryProviderSnapshot,
    health: async () => await call("health") as ProviderHealth,
  };
  return createMemoryProvider(adapter, options);
}

/** Minimal MCP bridge for memory servers. The supplied client owns MCP
 * initialize/session transport and must return the result of tools/call. */
export interface MemoryMcpClient {
  callTool(name: string, arguments_: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

export interface MemoryMcpProviderOptions {
  client: MemoryMcpClient;
  provider?: string;
  tools?: Partial<Record<"capabilities" | "recall" | "retain" | "update" | "forget" | "snapshot" | "health", string>>;
  capabilities?: MemoryCapabilities;
  timeoutMs?: number;
  maxAttempts?: number;
}

function mcpPayload(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  const row = value as Record<string, unknown>;
  if (row.isError === true) throw new MemoryProviderError("UNAVAILABLE", "MCP memory tool failed");
  if (row.structuredContent !== undefined) return row.structuredContent;
  if (Array.isArray(row.content)) {
    const textItem = row.content.find((item) => item && typeof item === "object" && (item as Record<string, unknown>).type === "text") as Record<string, unknown> | undefined;
    if (typeof textItem?.text === "string") {
      try { return JSON.parse(textItem.text) as unknown; } catch { return textItem.text; }
    }
  }
  return value;
}

function objectPayload<T extends object>(value: unknown, name: string): T {
  const payload = mcpPayload(value);
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    throw new MemoryProviderError("UNAVAILABLE", `MCP ${name} returned an invalid payload`);
  return payload as T;
}

/** Generic MCP Provider. Tool names are configurable so a server can expose
 * its own naming without leaking MCP-specific details into Kernel callers. */
export function createMcpMemoryProvider(options: MemoryMcpProviderOptions): MemoryProvider {
  if (!options?.client || typeof options.client.callTool !== "function") throw new TypeError("MCP memory client is required");
  const provider = options.provider ?? "mcp-memory";
  const names = {
    capabilities: "memory_capabilities", recall: "memory_recall", retain: "memory_retain",
    update: "memory_update", forget: "memory_forget", snapshot: "memory_snapshot", health: "memory_health",
    ...options.tools,
  };
  const fallback = options.capabilities ?? markdownCapabilities;
  const invoke = (name: keyof typeof names, input: Record<string, unknown>, signal?: AbortSignal) =>
    options.client.callTool(names[name], input, signal);
  const adapter: MemoryAdapter = {
    capabilities: async () => {
      try { return objectPayload<MemoryCapabilities>(await invoke("capabilities", {}), "capabilities") as MemoryCapabilities; }
      catch (error) { if (error instanceof MemoryProviderError) throw error; return fallback; }
    },
    recall: async ({ signal, ...input }) => objectPayload<MemoryRecallResult>(await invoke("recall", input, signal), "recall"),
    retain: async ({ signal, ...input }) => objectPayload<MemoryWriteResult>(await invoke("retain", input, signal), "retain"),
    update: async ({ signal, ...input }) => objectPayload<MemoryWriteResult>(await invoke("update", input, signal), "update"),
    forget: async ({ signal, ...input }) => objectPayload<MemoryWriteResult>(await invoke("forget", input, signal), "forget"),
    snapshot: async ({ signal, ...input }) => objectPayload<MemoryProviderSnapshot>(await invoke("snapshot", input, signal), "snapshot"),
    health: async () => objectPayload<ProviderHealth>(await invoke("health", {}), "health"),
  };
  return createMemoryProvider(adapter, options);
}
