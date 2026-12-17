import type {
  ProviderFailure,
  ProviderCircuit,
  classifyProviderFailure,
} from "@shiluyuan/agent-kernel-client";
export function isOpenCodeGo(endpoint: URL): boolean;
export function sessionHeaders(
  endpoint: string,
  credential: string,
  conversationId?: string,
): Record<string, string>;
export function openGoChat(options: {
  baseUrl: string;
  credential: string;
  model: string;
  sessionId: string;
  signal: AbortSignal;
  circuit: ProviderCircuit;
  deferUntil?: (deadline: number) => void;
  classify: typeof classifyProviderFailure;
}): Promise<{
  env: {
    DSH_OPENAI_BASE_URL: string;
    DSH_OPENAI_API_KEY: string;
    NO_PROXY: string;
  };
  failure: () => ProviderFailure | undefined;
  close(): Promise<void>;
}>;
