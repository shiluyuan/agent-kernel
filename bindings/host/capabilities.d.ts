import type { KernelClient } from "@shiluyuan/agent-kernel-client";

export type CapabilityKind = "runtime" | "model" | "skill" | "tool" | "mcp";
export interface CapabilityScope {
  botId: string;
  conversationId: string;
  mode: "chat" | "task";
}
export interface CapabilityRef {
  kind: CapabilityKind;
  id: string;
}
export interface CapabilityIssue {
  state: "blocked" | "disabled" | "unavailable";
  code: string;
  /** Safe, user-facing explanation. Never include provider diagnostics. */
  message: string;
}
/** A single public capability. active is a selection hint, not permission. */
export interface CapabilityInput extends CapabilityRef {
  label: string;
  description?: string;
  active?: boolean;
  issues?: CapabilityIssue[];
  requires?: CapabilityRef[];
}
export interface CapabilityItem extends CapabilityInput {
  state: "ready" | CapabilityIssue["state"];
  issues: CapabilityIssue[];
  requires: CapabilityRef[];
}
export interface CapabilityReport {
  scope: CapabilityScope;
  revision: string;
  items: CapabilityItem[];
}
export function resolveCapabilities(input: {
  scope: CapabilityScope;
  /** Server-side version of the effective catalog and policy. */
  version: string;
  items: readonly CapabilityInput[];
}): CapabilityReport;
/** Resolve the trusted report again on the server before every admission. */
export function requireCapabilities(
  report: CapabilityReport,
  request: {
    scope: CapabilityScope;
    revision: string;
    selected: readonly CapabilityRef[];
  },
): void;
/** Ignore prompts and project the remaining Kernel summaries into public inputs. */
export function extensionCapabilities(
  catalog: Awaited<ReturnType<KernelClient["listExtensions"]>>,
): CapabilityInput[];
