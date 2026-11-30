export type Backend = "codex" | "claude" | "dsh" | "acp-v1" | "acp-v2";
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
export interface KernelClient {
  readonly pid: number;
  readonly completion: Promise<RuntimeEvent>;
  start(spec: Execution): Promise<unknown>;
  replay(after?: string): Promise<unknown>;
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
  commitEvent: (event: RuntimeEvent) => unknown;
  invokeTool?: (req: ToolRequest) => unknown;
  env?: Record<string, string | undefined>;
  requestTimeoutMs?: number;
}): Promise<KernelClient>;
