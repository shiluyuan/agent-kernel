import type {
  createSessionContext,
  ContextOptions,
  ContextStats,
} from "@shiluyuan/agent-kernel-client";
import type { HostConfiguration } from "./index.js";
import type { MemorySnapshot, MemoryUpdate } from "./memory-bank.js";
import type { DirectoryScope, WorkspaceSessionScope } from "./workspace-store.js";
import type { WorkspaceTurnInput } from "./workspace-service.js";

export interface WorkspaceMemoryChange {
  revision: number;
  update: MemoryUpdate;
}
export interface WorkspaceContextTurn {
  runId: string;
  question: string;
  answer: string;
}
/** Server-only. Captured during preparation and checked again at admission. */
export interface WorkspaceContextFence {
  ownerId: string;
  actorId: string;
  sessionId: string;
  revision: number;
  usesMemory: boolean;
  expiresAt: number | null;
  through: number;
}
/** Internal operations for trusted services. Do not expose this store over HTTP. */
export interface WorkspaceMemoryStore {
  list(scope: DirectoryScope): Promise<MemorySnapshot>;
  change(scope: DirectoryScope, input: WorkspaceMemoryChange): Promise<MemorySnapshot>;
  check(scope: WorkspaceSessionScope, fence: WorkspaceContextFence): Promise<void>;
  branchHistory(
    scope: WorkspaceSessionScope,
    input: { before: number; limit?: number },
  ): Promise<WorkspaceContextTurn[]>;
  contextRows(
    scope: WorkspaceSessionScope,
    options: { memory: boolean; history: boolean },
  ): Promise<
    MemorySnapshot & {
      rows: WorkspaceContextTurn[];
      skipped: number;
      inherited: boolean;
      expiry: number[];
      now: number;
      through: number;
    }
  >;
}
export interface WorkspaceContextOptions extends Pick<
  ContextOptions,
  "maxBytes" | "maxMessages" | "summaryBytes" | "summarize"
> {
  store: { memories: WorkspaceMemoryStore };
  createSessionContext: typeof createSessionContext;
  authorize(
    scope: DirectoryScope & { sessionId?: string },
    action: "readTurnWindow" | "listMemories" | "changeMemory" | "recallMemories",
    input: Readonly<Record<string, unknown>>,
  ): boolean | Promise<boolean>;
  memoryLimit?: number;
  tokenBudget?: {
    limit: number;
    reserve?: number;
    count(
      execution: HostConfiguration["execution"] & { input: string; sessionId: string },
    ): number;
  };
}
export interface WorkspaceContext {
  readonly usesStore: (candidate: unknown) => boolean;
  listMemories(scope: DirectoryScope): Promise<MemorySnapshot>;
  changeMemory(
    scope: DirectoryScope,
    request: WorkspaceMemoryChange,
  ): Promise<MemorySnapshot>;
  assertFresh(
    scope: WorkspaceSessionScope,
    contextFence: WorkspaceContextFence,
  ): Promise<void>;
  prepare(
    scope: WorkspaceSessionScope,
    request: WorkspaceTurnInput & { useMemory?: boolean },
    settings: HostConfiguration,
    historyOverride?: readonly WorkspaceContextTurn[],
    resolvedInput?: string,
  ): Promise<{
    settings: HostConfiguration;
    input: string;
    contextRevision: number;
    /** Private queue comparison. Never send this digest to clients. */
    memoryBinding: string | null;
    contextFence: WorkspaceContextFence;
    stats: ContextStats & { inputTokens?: number; reservedTokens?: number };
  }>;
}
export function createWorkspaceContext(options: WorkspaceContextOptions): WorkspaceContext;
