export type LocalMcpFields = Record<
  string,
  "string" | "boolean" | "number" | "integer"
>;

export interface LocalMcpTool {
  /** Exact executable and arguments from a trusted host policy. */
  command: string;
  args?: readonly string[];
  tool: string;
  readOnly: true;
  fields: LocalMcpFields;
}

export function localMcpInputSchema(
  fields: LocalMcpFields,
): Record<string, unknown>;

/** One isolated stdio connection. Omit input to verify the tool without calling it. */
export function runReadOnlyMcp(
  tool: LocalMcpTool,
  options: {
    /** Trusted directory containing the installed Kernel bridge SDK. */
    sdkDirectory: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    input?: Record<string, unknown>;
    /** Recheck the host grant immediately before dispatch. */
    authorize?: () => Promise<boolean>;
  },
): Promise<{ status: "ready" } | { status: "succeeded"; output: unknown }>;

export interface LocalMcpSession {
  readonly connected: boolean;
  /** List and verify only the approved export, never untrusted metadata. */
  listTools(options?: { signal?: AbortSignal }): Promise<string[]>;
  /** Revalidate schema, arguments and authorization on every invocation. */
  call(
    input: Record<string, unknown>,
    options?: { signal?: AbortSignal; authorize?: () => Promise<boolean> },
  ): Promise<{ status: "succeeded"; output: unknown }>;
  close(): Promise<void>;
}

/** Open an isolated stdio process. The signal bounds startup only. Always close the session. */
export function openReadOnlyMcp(
  tool: LocalMcpTool,
  options: { sdkDirectory: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<LocalMcpSession>;
