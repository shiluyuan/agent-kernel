export type EvidenceKind = "test" | "lint" | "review" | "security" | "diff" | "model" | "custom";
export type EvidenceStatus = "pending" | "passed" | "failed" | "unknown";
export interface Evidence {
  schemaVersion: 1;
  id: string;
  kind: EvidenceKind;
  status: EvidenceStatus;
  summary: string;
  source: string;
  digest?: string;
  details?: unknown;
  recordedAtMs: number;
}
export interface EvidenceGate {
  schemaVersion: 1;
  id: string;
  requiredEvidence: readonly string[];
}
export interface EvidenceGateResult {
  gateId: string;
  passed: boolean;
  missing: readonly string[];
  pending: readonly string[];
  failed: readonly string[];
}
export function normalizeEvidence(input: unknown): Readonly<Evidence>;
export function normalizeEvidenceGate(input: unknown): Readonly<EvidenceGate>;
export function evaluateEvidenceGate(
  gate: EvidenceGate,
  records: Readonly<Record<string, Evidence>> | ReadonlyMap<string, Evidence>,
): EvidenceGateResult;
export function assertEvidenceGate(
  gate: EvidenceGate,
  records: Readonly<Record<string, Evidence>> | ReadonlyMap<string, Evidence>,
): EvidenceGateResult;
export const evidenceSchemaVersion: 1;
