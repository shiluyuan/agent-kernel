import type { HostEvent, RunStatus, SessionInfo, SessionScope } from "./index.js";

/** Both identifiers must be resolved by the trusted service. */
export type DirectoryScope = {
  ownerId: string;
  actorId: string;
  visibleSessionIds?: readonly string[];
};
export type WorkspaceSessionScope = DirectoryScope & SessionScope;
export type SessionGroup = {
  groupId: string;
  name: string;
  position: number;
  revision: number;
};
export interface SessionView extends SessionInfo {
  groupId: string | null;
  starred: boolean;
  archived: boolean;
  unread: boolean;
  pending: boolean;
  lastActivityAt: number;
  readThrough: number;
  /** Personal edit revision, independent of read progress and directory revision. */
  revision: number;
}
export type WorkspaceFilters = {
  query?: string;
  groupId?: string | null;
  starred?: boolean;
  archived?: boolean;
  unread?: boolean;
  running?: boolean;
  pending?: boolean;
};
export type WorkspacePage = {
  items: SessionView[];
  groups: SessionGroup[];
  revision: number;
  nextCursor: string | null;
};
export type WorkspaceChanges = Omit<WorkspacePage, "nextCursor"> & { removed: string[] };
export type WorkspaceViewEdit = Partial<
  Pick<SessionView, "groupId" | "starred" | "archived">
> & {
  revision: number;
  title?: string | null;
};
export type WorkspaceGroupEdit = {
  groupId: string;
  revision: number;
  name?: string;
  position?: number;
  remove?: boolean;
};
export type WorkspaceQuestion = {
  questionId: string;
  runId: string;
  authorId: string | null;
  question: string;
  createdAt: number;
  status: RunStatus;
  messageId: string | null;
  /** Sequence of a final message.completed in this session. */
  version: string | null;
  toolCount: number;
  firstSequence: number;
  lastSequence: number;
};
export type WorkspaceTurn = WorkspaceQuestion & { answer: string };
export type WorkspaceTurnQuery = {
  before?: string;
  after?: string;
  questionId?: string;
  query?: string;
  limit?: number;
};
export type WorkspaceQuestionPage<T = WorkspaceQuestion> = {
  items: T[];
  through: number;
  before: string | null;
  after: string | null;
};
export type WorkspaceOffer = HostEvent & {
  type: "approval.requested" | "interaction.requested";
  data: Record<string, unknown> & { requestId: string };
};
export type WorkspaceTurnPage = WorkspaceQuestionPage<WorkspaceTurn> & {
  pendingRequests: WorkspaceOffer[];
};
export type WorkspaceRunPage = {
  events: HostEvent[];
  nextCursor: number | null;
  through: number;
};
export interface WorkspaceStore {
  listSessions(
    scope: DirectoryScope,
    options?: WorkspaceFilters & { cursor?: string; limit?: number },
  ): Promise<WorkspacePage>;
  readDirectoryChanges(
    scope: DirectoryScope,
    options: WorkspaceFilters & { after: number },
  ): Promise<WorkspaceChanges>;
  updateGroup(
    scope: DirectoryScope,
    options: WorkspaceGroupEdit,
  ): Promise<Omit<SessionGroup, "name"> & { name: string | null }>;
  updateSessionView(
    scope: WorkspaceSessionScope,
    options: WorkspaceViewEdit,
  ): Promise<SessionView>;
  markRead(
    scope: WorkspaceSessionScope,
    options: { through: number },
  ): Promise<SessionView>;
  pendingRequests(
    scope: DirectoryScope & { sessionId?: string },
  ): Promise<WorkspaceOffer[]>;
  listQuestions(
    scope: WorkspaceSessionScope,
    options?: WorkspaceTurnQuery,
  ): Promise<WorkspaceQuestionPage>;
  readTurnWindow(
    scope: WorkspaceSessionScope,
    options?: WorkspaceTurnQuery,
  ): Promise<WorkspaceTurnPage>;
  readRunDetails(
    scope: WorkspaceSessionScope,
    options: { runId: string; after?: number; limit?: number },
  ): Promise<WorkspaceRunPage>;
  /** Trusted administrative use. Rebuilds derived rows for one session. */
  rebuild(scope: SessionScope): Promise<{ through: number }>;
}
