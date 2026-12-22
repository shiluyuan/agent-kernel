import type { RunLease, RunStatus, SessionScope } from "./index.js";

export interface ResultScope extends SessionScope {
  /** Trusted authenticated principal, not the stable owner of a shared session. */
  actorId: string;
}
export interface ResultVersion {
  resourceId: string;
  version: string;
}
export interface PublishedResult extends ResultVersion {
  name: string;
  mediaType: string;
  /** UTF-8 text or JSON. No ambient filesystem or URL resolution. */
  content: unknown;
}
export type ResultMetadata = Omit<PublishedResult, "content"> & {
  bytes: number;
};
export type StoredResult = PublishedResult & { bytes: number; runId: string };
export interface AnswerSelection {
  runId: string;
  messageId: string;
  /** Public sequence of the completed assistant message as a decimal string. */
  version: string;
  files?: readonly ResultVersion[];
}
export interface ShareInput extends AnswerSelection {
  recipientId: string;
  /** Exclusive Unix timestamp in milliseconds. */
  expiresAt: number;
  clientRequestId: string;
}
export interface AnswerPreview extends AnswerSelection {
  text: string;
  files: ResultMetadata[];
}
export interface SharedAnswer extends AnswerPreview {
  shareId: string;
  expiresAt: number;
}
export interface TaskRegistration {
  taskId: string;
  required: boolean;
  /** Exclusive deadline in Unix milliseconds. */
  deadline: number;
}
export interface ResultTask extends TaskRegistration {
  status: "pending" | "failed" | "cancelled" | "succeeded" | "timed_out";
  result?: ResultVersion;
  consumed: boolean;
  answer?: { messageId: string; version: string };
}
export interface DeliveryState {
  runId: string;
  status: RunStatus;
  delivery: "waiting" | "partial" | "ready" | "complete";
  tasks: ResultTask[];
  unconfirmedTools: boolean;
  unavailableResults: boolean;
  /** A follow-up can be considered. Always recheck engine, permissions and budget. */
  canResume: boolean;
}
/** Trusted store layer. Applications check policy on every call. */
export interface ResultsStore {
  summaries(
    target: SessionScope,
    runIds: readonly string[],
  ): Promise<
    (Pick<
      DeliveryState,
      "runId" | "delivery" | "unconfirmedTools" | "unavailableResults"
    > & { files: ResultMetadata[] })[]
  >;
  listVersions(
    target: SessionScope,
    request: { runId: string },
  ): Promise<ResultMetadata[]>;
  publishResult(
    lease: RunLease,
    file: PublishedResult,
  ): Promise<ResultMetadata & { runId: string }>;
  readResult(
    target: SessionScope,
    ref: ResultVersion & { runId: string },
  ): Promise<StoredResult>;
  previewAnswerShare(
    target: ResultScope,
    selection: AnswerSelection,
  ): Promise<AnswerPreview>;
  createAnswerShare(
    target: ResultScope,
    input: ShareInput,
  ): Promise<SharedAnswer>;
  resolveShare(input: { shareId: string; actorId: string }): Promise<
    SessionScope & {
      runId: string;
      creatorId: string;
      recipientId: string;
      files: ResultVersion[];
      expiresAt: number;
    }
  >;
  readShare(
    target: ResultScope,
    request: { shareId: string },
  ): Promise<SharedAnswer>;
  readSharedFile(
    target: ResultScope,
    input: ResultVersion & { shareId: string },
  ): Promise<StoredResult>;
  revokeShare(
    target: ResultScope,
    request: { shareId: string },
  ): Promise<{ shareId: string; revoked: true; revokedAt: number }>;
  registerTask(lease: RunLease, input: TaskRegistration): Promise<ResultTask>;
  completeTask(
    lease: RunLease,
    input: { taskId: string } & (
      | { status: "failed" | "cancelled"; result?: never }
      | { status: "succeeded"; result: ResultVersion | PublishedResult }
    ),
  ): Promise<ResultTask>;
  consumeTask(
    lease: RunLease,
    input: { taskId: string; inputId: string; result: ResultVersion },
  ): Promise<ResultTask>;
  confirmTaskAnswer(
    lease: RunLease,
    input: {
      taskId: string;
      messageId: string;
      version: string;
      result: ResultVersion;
    },
  ): Promise<ResultTask>;
  delivery(
    target: SessionScope,
    request: { runId: string },
  ): Promise<DeliveryState>;
}
