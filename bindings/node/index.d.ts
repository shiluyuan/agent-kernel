export type Backend =
  | "codex"
  | "claude"
  | "dsh"
  | "acp-v1"
  | "acp-v2"
  | "bridge-v1";
export interface Execution {
  executionId: string;
  epoch: string;
  sessionId: string;
  runId: string;
  backend: Backend;
  agentRef?: string;
  workspaceRef: string;
  policyRef: string;
  input: string;
  requiredCapabilities: string[];
  credentialRef?: string;
  systemPrompt?: string;
  model?: string;
  modeId?: string;
  skills?: string[];
  attachments?: (
    | { kind: "text"; label: string; text: string }
    | {
        kind: "image";
        mediaType: "image/png" | "image/jpeg" | "image/webp";
        data: string;
      }
  )[];
  history?: { role: "user" | "assistant"; content: string; agentId?: string }[];
  nativeSessionId?: string;
  tools?: { name: string; transport: "mcp" | "callback" }[];
}
export interface RuntimeEvent {
  eventVersion: 1;
  executionId: string;
  epoch: string;
  sessionId: string;
  runId: string | null;
  scope: "run" | "session";
  runtimeSequence: string;
  type: string;
  data: Record<string, unknown>;
}
export interface ToolRequest {
  executionId: string;
  epoch: string;
  operationId: string;
  callId: string;
  tool: string;
  input: unknown;
}
export class KernelCloseTimeoutError extends Error {
  readonly executionId?: string;
  readonly epoch?: string;
  readonly committedThrough: string;
  readonly acknowledgedThrough: string;
}
export interface KernelClient {
  readonly pid: number;
  readonly completion: Promise<RuntimeEvent>;
  catalog(
    policyRef: string,
    workspaceRef: string,
  ): Promise<{
    backends: {
      backend: Backend;
      agentRef?: string;
      available: boolean;
      capabilities: string[];
      negotiatedAtStart: boolean;
    }[];
  }>;
  start(spec: Execution): Promise<unknown>;
  replay(after?: string): Promise<unknown>;
  steerAndWait(
    expectedTurnId: string,
    input: string,
    clientRequestId: string,
  ): Promise<{ state: "accepted" | "rejected" | "unconfirmed" }>;
  steer(
    expectedTurnId: string,
    input: string,
    clientRequestId: string,
  ): Promise<{
    state: "submitted" | "accepted" | "rejected" | "unconfirmed";
  }>;
  cancel(
    scope?: "turn" | "session",
    clientRequestId?: string,
  ): Promise<unknown>;
  answer(
    requestId: string,
    answers: Record<string, string | string[]>,
    clientRequestId?: string,
  ): Promise<unknown>;
  resolveApproval(
    requestId: string,
    optionId: string,
    clientRequestId?: string,
  ): Promise<unknown>;
  close(): Promise<void>;
}
export function createKernelClient(options: {
  binary: string;
  config: string;
  commitEvent: (event: RuntimeEvent, signal: AbortSignal) => unknown;
  invokeTool?: (req: ToolRequest) => unknown;
  env?: Record<string, string | undefined>;
  requestTimeoutMs?: number;
  closeTimeoutMs?: number;
}): Promise<KernelClient>;
