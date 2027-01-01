import { hashCanonical } from "./canonical-json.mjs";
import {
  createContextManifest,
  validateContextManifest,
  type ContextManifest,
  type ContextManifestInput,
} from "./context-manifest.mjs";

export type ContextMode = "native" | "hybrid" | "portable";

/** Capabilities reported by a Harness before context operations are selected. */
export interface ContextCapabilities {
  nativeSession: boolean;
  nativeCompaction: boolean;
  asyncCompaction: boolean;
  contextUsage: boolean;
  checkpointExport: boolean;
  checkpointImport: boolean;
  nativeMemory?: boolean;
  transcriptReadable?: boolean;
  queueSteering?: boolean;
}

export interface NativeCheckpoint {
  ref: string;
  provider?: string;
  model?: string;
  createdAt?: string;
  metadata?: Record<string, unknown>;
}

export interface ContextControllerAdapter {
  capabilities: ContextCapabilities | (() => ContextCapabilities | Promise<ContextCapabilities>);
  exportCheckpoint?: (input: {
    conversationId: string;
    sessionId: string;
    signal?: AbortSignal;
  }) => NativeCheckpoint | Promise<NativeCheckpoint>;
  importCheckpoint?: (input: {
    conversationId: string;
    targetSessionId?: string;
    checkpoint: NativeCheckpoint;
    signal?: AbortSignal;
  }) => unknown | Promise<unknown>;
  compact?: (input: {
    conversationId: string;
    sessionId: string;
    signal?: AbortSignal;
  }) => unknown | Promise<unknown>;
  buildManifest?: (input: ContextManifestInput & { mode: "portable" | "hybrid" }) =>
    ContextManifest | Promise<ContextManifest>;
}

export interface BackgroundCompactionPolicy {
  /** Begin compaction when used/limit reaches this ratio. */
  threshold?: number;
  /** Do not compact a context smaller than this many units. */
  minUsed?: number;
  /** Queue, active workers, approvals, and user input must be idle by default. */
  allowQueued?: boolean;
  allowActiveWorkers?: boolean;
  allowPendingInput?: boolean;
  allowPendingApproval?: boolean;
}

export interface ContextUsage {
  used: number;
  limit: number;
  /** Optional provider-reported unit, such as tokens or bytes. */
  unit?: string;
}

export interface ContextSafetyState {
  turnActive?: boolean;
  queueDepth?: number;
  activeWorkers?: number;
  waitingForInput?: boolean;
  approvalPending?: boolean;
}

export interface ContextCompactionDecision {
  eligible: boolean;
  ratio: number;
  threshold: number;
  reasons: string[];
}

export interface KernelContextSnapshot {
  snapshotVersion: 1;
  mode: ContextMode;
  /** Compatibility label for consumers that only need the selected source. */
  source: "native" | "portable";
  conversationId: string;
  sourceSessionId: string;
  createdAt: string;
  nativeCheckpoint?: NativeCheckpoint;
  manifest?: ContextManifest;
  checksum: string;
}

export interface ContextSnapshotInput {
  conversationId: string;
  sourceSessionId: string;
  /** A prebuilt manifest, or its validated input fields. */
  manifest?: ContextManifest | ContextManifestInput;
  /** Legacy callers supplied sessionId instead of sourceSessionId. */
  sessionId?: string;
  signal?: AbortSignal;
}

export interface ContextRestoreResult {
  mode: ContextMode;
  restored: boolean;
  nativeResult?: unknown;
  manifest?: ContextManifest;
  usedPortableFallback: boolean;
}

export interface ContextCompactionInput {
  conversationId: string;
  sessionId: string;
  usage?: ContextUsage;
  safety?: ContextSafetyState;
  manifest?: ContextManifest | ContextManifestInput;
  force?: boolean;
  signal?: AbortSignal;
}

export class ContextControllerError extends Error {
  constructor(
    readonly code:
      | "INVALID_CAPABILITIES"
      | "INVALID_USAGE"
      | "UNSUPPORTED_MODE"
      | "CHECKPOINT_UNAVAILABLE"
      | "MANIFEST_REQUIRED"
      | "COMPACTION_UNAVAILABLE"
      | "INVALID_SNAPSHOT",
    message?: string,
    options?: ErrorOptions,
  ) {
    super(message ?? code, options);
    this.name = "ContextControllerError";
  }
}

const modes: readonly ContextMode[] = ["native", "hybrid", "portable"];
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const id = (value: unknown, name: string): string => {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || !value.isWellFormed() || value.length > 512)
    throw new ContextControllerError("INVALID_SNAPSHOT", `${name} is invalid`);
  return value;
};
const copyCapabilities = (value: ContextCapabilities): ContextCapabilities => {
  if (!value || typeof value !== "object") throw new ContextControllerError("INVALID_CAPABILITIES");
  const result = { ...value };
  for (const key of ["nativeSession", "nativeCompaction", "asyncCompaction", "contextUsage", "checkpointExport", "checkpointImport"])
    if (typeof result[key as keyof ContextCapabilities] !== "boolean")
      throw new ContextControllerError("INVALID_CAPABILITIES", `${key} must be boolean`);
  return Object.freeze(result);
};
const abort = (signal?: AbortSignal) => signal?.throwIfAborted();
const manifestInput = (
  value: ContextManifest | ContextManifestInput,
  mode: "portable" | "hybrid",
): ContextManifest => {
  if (value && typeof value === "object" && "checksum" in value)
    return validateContextManifest(value);
  return createContextManifest({ ...(value as ContextManifestInput), mode } as ContextManifestInput);
};

function snapshotBody(snapshot: Omit<KernelContextSnapshot, "checksum">) {
  return {
    snapshotVersion: snapshot.snapshotVersion,
    mode: snapshot.mode,
    source: snapshot.source,
    conversationId: snapshot.conversationId,
    sourceSessionId: snapshot.sourceSessionId,
    createdAt: snapshot.createdAt,
    ...(snapshot.nativeCheckpoint === undefined ? {} : { nativeCheckpoint: snapshot.nativeCheckpoint }),
    ...(snapshot.manifest === undefined ? {} : { manifest: snapshot.manifest }),
  };
}

function normalizeCheckpoint(value: NativeCheckpoint): NativeCheckpoint {
  if (!value || typeof value !== "object") throw new ContextControllerError("CHECKPOINT_UNAVAILABLE", "invalid native checkpoint");
  const ref = id(value.ref, "checkpoint.ref");
  return Object.freeze({
    ref,
    ...(value.provider === undefined ? {} : { provider: id(value.provider, "checkpoint.provider") }),
    ...(value.model === undefined ? {} : { model: id(value.model, "checkpoint.model") }),
    ...(value.createdAt === undefined ? {} : { createdAt: id(value.createdAt, "checkpoint.createdAt") }),
    ...(value.metadata === undefined ? {} : { metadata: structuredClone(value.metadata) }),
  });
}

function normalizeUsage(value: ContextUsage): ContextUsage {
  if (!value || !finite(value.used) || !finite(value.limit) || value.used < 0 || value.limit <= 0 || value.used > value.limit)
    throw new ContextControllerError("INVALID_USAGE", "usage must satisfy 0 <= used <= limit");
  return { used: value.used, limit: value.limit, ...(value.unit === undefined ? {} : { unit: id(value.unit, "usage.unit") }) };
}

/**
 * Context policy boundary for Harness-native, hybrid and portable sessions.
 * It never mutates a Harness session and never treats a manifest as the source
 * of truth for native history. Native checkpoint references and manifests are
 * always returned together with the selected mode.
 */
export function createContextController(options: {
  mode?: ContextMode;
  adapter: ContextControllerAdapter;
  policy?: BackgroundCompactionPolicy;
  fallbackMode?: ContextMode;
} | ContextControllerAdapter, legacyOptions: { mode?: ContextMode; fallbackMode?: ContextMode; policy?: BackgroundCompactionPolicy } = {}): ContextController {
  const config = options && typeof options === "object" && "adapter" in options
    ? options as { mode?: ContextMode; adapter: ContextControllerAdapter; policy?: BackgroundCompactionPolicy; fallbackMode?: ContextMode }
    : { adapter: options as ContextControllerAdapter, ...legacyOptions };
  if (!config || !config.adapter) throw new TypeError("Context Controller adapter is required");
  const requested = config.mode ?? "native";
  if (!modes.includes(requested)) throw new ContextControllerError("UNSUPPORTED_MODE", "unknown context mode");
  const fallbackMode = config.fallbackMode ?? "portable";
  const policy = Object.freeze({
    threshold: config.policy?.threshold ?? 0.8,
    minUsed: config.policy?.minUsed ?? 0,
    allowQueued: config.policy?.allowQueued ?? false,
    allowActiveWorkers: config.policy?.allowActiveWorkers ?? false,
    allowPendingInput: config.policy?.allowPendingInput ?? false,
    allowPendingApproval: config.policy?.allowPendingApproval ?? false,
  });
  if (!finite(policy.threshold) || policy.threshold <= 0 || policy.threshold > 1 ||
      !finite(policy.minUsed) || policy.minUsed < 0)
    throw new RangeError("Invalid context compaction policy");

  async function capabilities(): Promise<ContextCapabilities> {
    const value = typeof config.adapter.capabilities === "function"
      ? await config.adapter.capabilities()
      : config.adapter.capabilities;
    return copyCapabilities(value);
  }

  async function negotiate(): Promise<{ requested: ContextMode; selected: ContextMode; capabilities: ContextCapabilities; fallback: boolean; reason?: string }> {
    const current = await capabilities();
    if (requested === "portable") return { requested, selected: requested, capabilities: current, fallback: false };
    if (current.nativeSession) return { requested, selected: requested, capabilities: current, fallback: false };
    const reason = "Harness does not expose a native session";
    if (fallbackMode === "native") return { requested, selected: "native", capabilities: current, fallback: true, reason };
    return { requested, selected: fallbackMode === "hybrid" ? "hybrid" : "portable", capabilities: current, fallback: true, reason };
  }

  function buildManifest(value: ContextManifest | ContextManifestInput | undefined, mode: "portable" | "hybrid", signal?: AbortSignal) {
    abort(signal);
    if (value !== undefined) return manifestInput(value, mode);
    return undefined;
  }

  async function snapshot(input: ContextSnapshotInput): Promise<KernelContextSnapshot> {
    id(input?.conversationId, "conversationId");
    const sourceSessionId = input?.sourceSessionId ?? input?.sessionId;
    id(sourceSessionId, "sourceSessionId");
    abort(input.signal);
    const plan = await negotiate();
    let checkpoint: NativeCheckpoint | undefined;
    if (plan.selected !== "portable" && plan.capabilities.checkpointExport && config.adapter.exportCheckpoint) {
      checkpoint = normalizeCheckpoint(await config.adapter.exportCheckpoint({
        conversationId: input.conversationId, sessionId: sourceSessionId, signal: input.signal,
      }));
    }
    let manifest: ContextManifest | undefined;
    if (plan.selected === "portable" || plan.selected === "hybrid") {
      manifest = buildManifest(input.manifest, plan.selected, input.signal);
      if (!manifest && config.adapter.buildManifest) {
        // The adapter owns transcript extraction. It must return a validated manifest.
        manifest = validateContextManifest(await config.adapter.buildManifest({
          conversationId: input.conversationId,
          sourceSessionId,
          summary: "Context snapshot generated by Harness adapter",
          eventWatermark: 0,
          mode: plan.selected,
        }));
      }
      if (!manifest) throw new ContextControllerError("MANIFEST_REQUIRED", "portable context requires a manifest");
    }
    // A native snapshot without a checkpoint reference cannot be resumed after
    // a process restart. Keep the failure explicit instead of returning a
    // seemingly durable snapshot that only contains a session identifier.
    if (plan.selected === "native" && !checkpoint)
      throw new ContextControllerError("CHECKPOINT_UNAVAILABLE", "cannot export a native context checkpoint");
    const body: Omit<KernelContextSnapshot, "checksum"> = {
      snapshotVersion: 1,
      mode: plan.selected,
      source: checkpoint === undefined ? "portable" : "native",
      conversationId: input.conversationId,
      sourceSessionId,
      createdAt: new Date().toISOString(),
      ...(checkpoint === undefined ? {} : { nativeCheckpoint: checkpoint }),
      ...(manifest === undefined ? {} : { manifest }),
    };
    return Object.freeze({ ...body, checksum: hashCanonical(snapshotBody(body)) });
  }

  function shouldCompact(input: { usage: ContextUsage; safety?: ContextSafetyState }): ContextCompactionDecision {
    const usage = normalizeUsage(input.usage);
    const safety = input.safety ?? {};
    const ratio = usage.used / usage.limit;
    const reasons: string[] = [];
    if (usage.used < policy.minUsed) reasons.push("below_minimum");
    if (ratio < policy.threshold) reasons.push("below_threshold");
    if (safety.turnActive === true) reasons.push("turn_active");
    if (!policy.allowQueued && (safety.queueDepth ?? 0) > 0) reasons.push("queue_not_idle");
    if (!policy.allowActiveWorkers && (safety.activeWorkers ?? 0) > 0) reasons.push("workers_active");
    if (!policy.allowPendingInput && safety.waitingForInput === true) reasons.push("waiting_for_input");
    if (!policy.allowPendingApproval && safety.approvalPending === true) reasons.push("approval_pending");
    return { eligible: reasons.length === 0, ratio, threshold: policy.threshold, reasons };
  }

  async function compact(input: ContextCompactionInput): Promise<{
    status: "compacted" | "skipped";
    mode: ContextMode;
    decision: ContextCompactionDecision;
    nativeResult?: unknown;
    manifest?: ContextManifest;
    snapshot?: KernelContextSnapshot;
  }> {
    id(input?.conversationId, "conversationId");
    id(input?.sessionId, "sessionId");
    abort(input.signal);
    const decision = shouldCompact({ usage: input.usage ?? { used: 1, limit: 1 }, safety: input.safety });
    if (!input.force && !decision.eligible) {
      const plan = await negotiate();
      return { status: "skipped", mode: plan.selected, decision };
    }
    const plan = await negotiate();
    if (plan.selected !== "portable" && plan.capabilities.nativeCompaction && config.adapter.compact) {
      const nativeResult = await config.adapter.compact({ conversationId: input.conversationId, sessionId: input.sessionId, signal: input.signal });
      let nativeCheckpoint: NativeCheckpoint | undefined;
      if (nativeResult && typeof nativeResult === "object" && "checkpoint" in nativeResult && (nativeResult as { checkpoint?: unknown }).checkpoint)
        nativeCheckpoint = normalizeCheckpoint((nativeResult as { checkpoint: NativeCheckpoint }).checkpoint);
      let portableManifest = input.manifest === undefined ? undefined : manifestInput(input.manifest, "hybrid");
      if (!nativeCheckpoint && !portableManifest && config.adapter.buildManifest) {
        portableManifest = validateContextManifest(await config.adapter.buildManifest({
          conversationId: input.conversationId,
          sourceSessionId: input.sessionId,
          summary: "Context snapshot generated by Harness adapter",
          eventWatermark: 0,
          mode: "portable",
        }));
      }
      // A native compactor may acknowledge compaction without exporting a
      // resumable checkpoint. In that case a portable manifest is mandatory.
      // Returning a snapshot with neither would make restore appear durable
      // while inevitably failing after a process restart.
      if (!nativeCheckpoint && !portableManifest)
        throw new ContextControllerError("COMPACTION_UNAVAILABLE", "native compaction returned no checkpoint or portable manifest");
      const body: Omit<KernelContextSnapshot, "checksum"> = {
        snapshotVersion: 1, mode: plan.selected, source: nativeCheckpoint ? "native" as const : "portable" as const,
        conversationId: input.conversationId, sourceSessionId: input.sessionId, createdAt: new Date().toISOString(),
        ...(nativeCheckpoint === undefined ? {} : { nativeCheckpoint }),
        ...(portableManifest === undefined ? {} : { manifest: portableManifest }),
      };
      const snapshot = Object.freeze({ ...body, checksum: hashCanonical(snapshotBody(body)) });
      return { status: "compacted", mode: plan.selected, decision, nativeResult, snapshot };
    }
    const manifest = buildManifest(input.manifest, "portable", input.signal);
    if (manifest) return { status: "compacted", mode: "portable", decision, manifest };
    if (config.adapter.buildManifest) {
      const generated = validateContextManifest(await config.adapter.buildManifest({
        conversationId: input.conversationId, sourceSessionId: input.sessionId,
        summary: "Context snapshot generated by Harness adapter", eventWatermark: 0, mode: "portable",
      }));
      return { status: "compacted", mode: "portable", decision, manifest: generated };
    }
    throw new ContextControllerError("COMPACTION_UNAVAILABLE", "no native compactor or portable manifest");
  }

  async function restore(input: { snapshot: KernelContextSnapshot; targetSessionId?: string; signal?: AbortSignal }): Promise<ContextRestoreResult> {
    abort(input.signal);
    const snapshot = validateContextSnapshot(input.snapshot);
    const current = await capabilities();
    if (snapshot.nativeCheckpoint && current.checkpointImport && config.adapter.importCheckpoint) {
      const nativeResult = await config.adapter.importCheckpoint({
        conversationId: snapshot.conversationId,
        targetSessionId: input.targetSessionId,
        checkpoint: snapshot.nativeCheckpoint,
        signal: input.signal,
      });
      return { mode: snapshot.mode, restored: true, nativeResult, manifest: snapshot.manifest, usedPortableFallback: false };
    }
    if (snapshot.manifest) return { mode: "portable", restored: true, manifest: snapshot.manifest, usedPortableFallback: snapshot.mode !== "portable" };
    throw new ContextControllerError("CHECKPOINT_UNAVAILABLE", "native checkpoint cannot be imported");
  }

  return Object.freeze({
    requestedMode: requested,
    policy,
    capabilities,
    negotiate,
    snapshot,
    shouldCompact,
    compact,
    restore,
    async migrate(snapshot: KernelContextSnapshot, target: ContextControllerAdapter, targetSessionId?: string) {
      const checked = validateContextSnapshot(snapshot);
      const controller = createContextController({ adapter: target, mode: checked.mode, fallbackMode: "portable" });
      return controller.restore({ snapshot: checked, targetSessionId });
    },
  });
}

export interface ContextController {
  readonly requestedMode: ContextMode;
  readonly policy: Readonly<Required<BackgroundCompactionPolicy>>;
  capabilities(): Promise<ContextCapabilities>;
  negotiate(): Promise<{ requested: ContextMode; selected: ContextMode; capabilities: ContextCapabilities; fallback: boolean; reason?: string }>;
  snapshot(input: ContextSnapshotInput): Promise<KernelContextSnapshot>;
  shouldCompact(input: { usage: ContextUsage; safety?: ContextSafetyState }): ContextCompactionDecision;
  compact(input: ContextCompactionInput): Promise<{
    status: "compacted" | "skipped";
    mode: ContextMode;
    decision: ContextCompactionDecision;
    nativeResult?: unknown;
    manifest?: ContextManifest;
    snapshot?: KernelContextSnapshot;
  }>;
  restore(input: { snapshot: KernelContextSnapshot; targetSessionId?: string; signal?: AbortSignal }): Promise<ContextRestoreResult>;
  migrate(snapshot: KernelContextSnapshot, target: ContextControllerAdapter, targetSessionId?: string): Promise<ContextRestoreResult>;
}

/** Validate a snapshot before accepting it from another process or node. */
export function validateContextSnapshot(value: unknown): KernelContextSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ContextControllerError("INVALID_SNAPSHOT", "context snapshot must be an object");
  const row = value as Record<string, unknown>;
  if (row.snapshotVersion !== 1 || !modes.includes(row.mode as ContextMode) ||
      (row.source !== "native" && row.source !== "portable") || typeof row.checksum !== "string")
    throw new ContextControllerError("INVALID_SNAPSHOT", "unsupported context snapshot");
  const body = {
    snapshotVersion: 1 as const,
    mode: row.mode as ContextMode,
    source: row.source === "native" ? "native" as const : "portable" as const,
    conversationId: id(row.conversationId, "conversationId"),
    sourceSessionId: id(row.sourceSessionId, "sourceSessionId"),
    createdAt: id(row.createdAt, "createdAt"),
    ...(row.nativeCheckpoint === undefined ? {} : { nativeCheckpoint: normalizeCheckpoint(row.nativeCheckpoint as NativeCheckpoint) }),
    ...(row.manifest === undefined ? {} : { manifest: validateContextManifest(row.manifest) }),
  };
  if ((body.source === "native" && !body.nativeCheckpoint) ||
      (body.mode === "native" && body.source !== "native"))
    throw new ContextControllerError("INVALID_SNAPSHOT", "native snapshot lacks a checkpoint");
  if (hashCanonical(snapshotBody(body)) !== row.checksum)
    throw new ContextControllerError("INVALID_SNAPSHOT", "context snapshot checksum mismatch");
  return Object.freeze({ ...body, checksum: row.checksum as string });
}
