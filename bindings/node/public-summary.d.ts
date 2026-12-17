import type { Execution, RuntimeEvent } from "./index.js";

export interface PublicSummary {
  /** Position within the current execution, starting at one. */
  index: number;
  /** Cumulative text. An empty completion retracts an earlier preview. */
  text: string;
  complete: boolean;
}

/** Feed all committed events, starting from runtimeSequence "1", once per lease. */
export function createPublicSummaryReader(
  source: Pick<Execution, "executionId" | "epoch" | "sessionId" | "runId">,
): (event: RuntimeEvent) => PublicSummary | undefined;
