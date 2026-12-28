import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgentHost, HostConfiguration } from "./index.js";
import type {
  DirectoryScope,
  WorkspaceSessionScope,
  WorkspaceStore,
  WorkspaceTurnPage,
} from "./workspace-store.js";
import type {
  ResultsStore,
  ResultVersion,
  ResultMetadata,
  DeliveryState,
} from "./results.js";
import type { SupervisorInputs, SupervisorOutputs } from "./supervisor.js";
import type { WorkspaceContext, WorkspaceMemoryChange } from "./workspace-context.js";
import type { MemorySnapshot } from "./memory-bank.js";
type Maybe<T> = T | Promise<T>;
export type WorkspacePrincipal = Pick<DirectoryScope, "ownerId" | "actorId">;
export interface WorkspaceSkill {
  skillId: string;
  version: string;
}
export interface WorkspaceRequest {
  sessionId: string;
  clientRequestId: string;
}
export type WorkspaceReference = ResultVersion & { selectionId?: string };
export interface AnswerRevision {
  kind: "branch" | "regenerate";
  sourceSessionId: string;
  questionId: string;
  runId: string;
  version: string;
}
export interface WorkspaceTurnInput extends WorkspaceRequest {
  text: string;
  useMemory?: boolean;
  revise?: AnswerRevision;
  modelId?: string;
  skills?: readonly WorkspaceSkill[];
  resumeRunId?: string;
  /** queue starts another turn later. insert adds context to the active run only. */
  mode?: "send" | "queue" | "insert";
  references?: readonly WorkspaceReference[];
  expectedConfigRevision?: string;
  required?: readonly ("versionedReferences" | "pinnedConfig")[];
}
export type WorkspaceControl = WorkspaceRequest & { runId: string } & (
    | { type: "approve"; requestId: string; optionId: string }
    | { type: "answer"; requestId: string; answers: Record<string, string | string[]> }
    | { type: "steer"; expectedTurnId: string; text: string }
    | { type: "cancel" }
  );
export interface WorkspaceReceipt extends WorkspaceRequest {
  state: "accepted" | "queued" | "submitted" | "applied" | "unconfirmed" | "rejected" | "expired" | "cancelled";
  contextRevision?: number;
  resumeRunId?: string;
  runId?: string;
  queueRevision?: number;
  questionId?: string;
  reason?: string;
  configRevision?: string;
  modelId?: string;
  skills?: readonly WorkspaceSkill[];
  references?: readonly WorkspaceReference[];
  delivery?: PromptInjectionDelivery;
}
export type PromptInjectionDelivery = "deferred" | "applied";
export interface WorkspacePromptInjection {
  clientRequestId: string;
  runId: string;
  text: string;
  createdAt: number;
  receipt: WorkspaceReceipt;
}

export interface WorkspaceDescription {
  version: 1;
  sessionId: string;
  active: { runId: string } | null;
  expectedTurnId?: string;
  capabilities: {
    versions: boolean;
    branch: boolean;
    regenerate: boolean;
    resume: boolean;
    versionedReferences: boolean;
    pinnedConfig: boolean;
    queue: boolean;
    steer: boolean;
    share: boolean;
    send: boolean;
    cancel: boolean;
    insert: boolean;
    promptInjection: boolean;
    reorderQueue: boolean;
    cancelQueued: boolean;
  };
}
export interface QueuedTurn {
  clientRequestId: string;
  text: string;
  createdAt: number;
  position: number;
  receipt: WorkspaceReceipt;
}
export type WorkspaceSessionPage = Omit<WorkspaceTurnPage, "items"> & {
  items: (WorkspaceTurnPage["items"][number] & {
    files?: ResultMetadata[];
    ownTurn?: boolean;
    delivery?: DeliveryState["delivery"];
  })[];
};
type ViewActions =
  | "listSessions"
  | "readDirectoryChanges"
  | "markRead"
  | "updateGroup"
  | "updateSessionView"
  | "pendingRequests"
  | "listQuestions"
  | "readTurnWindow"
  | "readRunDetails";
type ResultActions =
  | "readResult"
  | "delivery"
  | "readShare"
  | "readSharedFile"
  | "previewAnswerShare"
  | "createAnswerShare"
  | "revokeShare";
type Operations = Pick<WorkspaceStore, ViewActions> & Pick<ResultsStore, ResultActions>;
type Scoped<K> = K extends
  | "pendingRequests"
  | "listSessions"
  | "readDirectoryChanges"
  | "updateGroup"
  | "readShare"
  | "readSharedFile"
  ? {}
  : { sessionId: string };
type WorkspaceInputs = SupervisorInputs & {
  listMemories: Record<string, never>;
  changeMemory: WorkspaceMemoryChange;
} & {
  [K in keyof Operations]: K extends "pendingRequests"
    ? Record<string, never>
    : NonNullable<Parameters<Operations[K]>[1]> & Scoped<K>;
} & {
  listAnswerVersions: {
    sessionId: string;
    questionId: string;
    before?: number;
    limit?: number;
  };
  submitTurn: WorkspaceTurnInput;
  submitControl: WorkspaceControl;
  injectPrompt: { sessionId: string; runId: string; clientRequestId: string; text: string };
  readPromptInjections: { sessionId: string; runId: string; limit?: number };
  applyPromptInjection: { sessionId: string; runId: string; clientRequestId: string };
  reorderQueuedTurn: {
    sessionId: string;
    queueRequestId: string;
    beforeRequestId?: string;
    afterRequestId?: string;
    /** Pass readTurnWindow.queuedRevision to reject stale drag operations. */
    expectedQueueRevision?: number;
  };
  cancelQueuedTurn: { sessionId: string; queueRequestId: string };
  getReceipt: WorkspaceRequest;
  describeSession: { sessionId: string };
};
type WorkspaceOutputs = SupervisorOutputs & {
  listMemories: MemorySnapshot;
  changeMemory: MemorySnapshot;
} & {
  [K in keyof Operations]: K extends "readTurnWindow"
    ? WorkspaceSessionPage & { queued: QueuedTurn[]; queuedRevision: number; promptInjections?: WorkspacePromptInjection[] }
    : Awaited<ReturnType<Operations[K]>>;
} & {
  listAnswerVersions: { items: WorkspaceTurnPage["items"]; before: number | null };
  submitTurn: WorkspaceReceipt;
  submitControl: WorkspaceReceipt;
  injectPrompt: WorkspaceReceipt;
  readPromptInjections: WorkspacePromptInjection[];
  applyPromptInjection: WorkspaceReceipt;
  reorderQueuedTurn: { state: "accepted"; revision: number; items: QueuedTurn[] };
  cancelQueuedTurn: WorkspaceReceipt;
  getReceipt: WorkspaceReceipt | null;
  describeSession: WorkspaceDescription;
};
export interface WorkspaceService {
  call<K extends keyof WorkspaceInputs>(
    principal: WorkspacePrincipal,
    method: K,
    input: WorkspaceInputs[K],
  ): Promise<WorkspaceOutputs[K]>;
  flush(): Promise<void>;
  close(): Promise<void>;
}
export interface WorkspaceOptions {
  host: AgentHost;
  context?: WorkspaceContext;
  authorize(
    scope: DirectoryScope & { sessionId?: string },
    action:
      keyof WorkspaceInputs | WorkspaceControl["type"] | "resume" | "branch" | "regenerate",
    input: Readonly<Record<string, unknown>>,
  ): Maybe<boolean>;
  /** Optional trusted ACL filter applied before SQL pagination. */
  visibleSessionIds?(scope: DirectoryScope): Maybe<readonly string[]>;
  prepareTurn?(
    scope: WorkspaceSessionScope,
    input: Readonly<WorkspaceTurnInput>,
    settings: HostConfiguration,
  ): Maybe<{
    settings: HostConfiguration;
    input: string;
    skills?: readonly WorkspaceSkill[];
    references?: readonly WorkspaceReference[];
    configRevision?: string;
  }>;
  /** Return a verified, budgeted continuation only. Never reissue an unknown write. */
  prepareResume?(
    scope: WorkspaceSessionScope,
    previous: { turn: WorkspaceTurnPage["items"][number]; delivery: DeliveryState },
    settings: HostConfiguration,
  ): Maybe<{
    settings: HostConfiguration;
    input: string;
    checkpointId: string;
  } | null>;
  pollMs?: number;
  queueMs?: number;
  onError?(error: unknown): void;
}
export function createWorkspaceService(opts: WorkspaceOptions): WorkspaceService;
export function createWorkspaceApi(opts: {
  service: WorkspaceService;
  authenticate(req: IncomingMessage): Maybe<WorkspacePrincipal | null>;
}): (req: IncomingMessage, res: ServerResponse) => Promise<void>;
