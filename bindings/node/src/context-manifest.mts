import { hashCanonical } from "./canonical-json.mjs";

/** A decision retained when a native session is exported to a portable context. */
export interface ContextDecision {
  id: string;
  text: string;
  sourceEventId?: string;
  revision?: number;
}

/** An open task retained by a portable context. */
export interface ContextTask {
  id: string;
  text: string;
  status?: string;
  sourceEventId?: string;
}

export interface ContextFileReference {
  key: string;
  checksum: string;
  revision?: string;
}

export interface ContextObjectReference {
  key: string;
  checksum: string;
  contentType?: string;
  bytes?: number;
}

export interface ContextMemoryReference {
  memoryId: string;
  revision: number;
  checksum: string;
  provider: string;
}

export interface ContextManifestInput {
  conversationId: string;
  sourceSessionId: string;
  provider?: string;
  model?: string;
  summary: string;
  decisions?: readonly ContextDecision[];
  openTasks?: readonly ContextTask[];
  constraints?: readonly string[];
  activeFiles?: readonly ContextFileReference[];
  toolResultRefs?: readonly ContextObjectReference[];
  memoryRefs?: readonly ContextMemoryReference[];
  eventWatermark: number;
  nativeCheckpointRef?: string;
  createdAt?: string;
}

export interface ContextManifest extends Omit<ContextManifestInput, "createdAt"> {
  manifestVersion: 1;
  decisions: ContextDecision[];
  openTasks: ContextTask[];
  constraints: string[];
  activeFiles: ContextFileReference[];
  toolResultRefs: ContextObjectReference[];
  memoryRefs: ContextMemoryReference[];
  createdAt: string;
  checksum: string;
}

const MAX_ID = 512;
const MAX_TEXT = 64 * 1024;
const MAX_ITEMS = 4096;
const CHECKSUM = /^[0-9a-f]{64}$/;

function invalid(message: string): never {
  throw new TypeError(message);
}

function stringValue(value: unknown, name: string, max = MAX_ID): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") ||
      !value.isWellFormed() || value.length > max)
    invalid(`${name} must be a non-empty well-formed string`);
  return value;
}

function optionalString(value: unknown, name: string, max = MAX_ID): string | undefined {
  return value === undefined ? undefined : stringValue(value, name, max);
}

function revision(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) invalid(`${name} must be a safe integer`);
  return value as number;
}

function list<T>(value: readonly T[] | undefined, name: string): T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_ITEMS) invalid(`${name} is too large`);
  return [...value];
}

function decision(value: unknown, index: number): ContextDecision {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(`decisions[${index}] is invalid`);
  const row = value as Record<string, unknown>;
  return {
    id: stringValue(row.id, `decisions[${index}].id`),
    text: stringValue(row.text, `decisions[${index}].text`, MAX_TEXT),
    ...(row.sourceEventId === undefined ? {} : { sourceEventId: stringValue(row.sourceEventId, `decisions[${index}].sourceEventId`) }),
    ...(row.revision === undefined ? {} : { revision: revision(row.revision, `decisions[${index}].revision`) }),
  };
}

function openTask(value: unknown, index: number): ContextTask {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(`openTasks[${index}] is invalid`);
  const row = value as Record<string, unknown>;
  return {
    id: stringValue(row.id, `openTasks[${index}].id`),
    text: stringValue(row.text, `openTasks[${index}].text`, MAX_TEXT),
    ...(row.status === undefined ? {} : { status: stringValue(row.status, `openTasks[${index}].status`, 128) }),
    ...(row.sourceEventId === undefined ? {} : { sourceEventId: stringValue(row.sourceEventId, `openTasks[${index}].sourceEventId`) }),
  };
}

function fileRef(value: unknown, index: number): ContextFileReference {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(`activeFiles[${index}] is invalid`);
  const row = value as Record<string, unknown>;
  return {
    key: stringValue(row.key, `activeFiles[${index}].key`, 2048),
    checksum: stringValue(row.checksum, `activeFiles[${index}].checksum`, 256),
    ...(row.revision === undefined ? {} : { revision: stringValue(row.revision, `activeFiles[${index}].revision`, 256) }),
  };
}

function objectRef(value: unknown, index: number): ContextObjectReference {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(`toolResultRefs[${index}] is invalid`);
  const row = value as Record<string, unknown>;
  return {
    key: stringValue(row.key, `toolResultRefs[${index}].key`, 2048),
    checksum: stringValue(row.checksum, `toolResultRefs[${index}].checksum`, 256),
    ...(row.contentType === undefined ? {} : { contentType: stringValue(row.contentType, `toolResultRefs[${index}].contentType`, 256) }),
    ...(row.bytes === undefined ? {} : { bytes: revision(row.bytes, `toolResultRefs[${index}].bytes`) }),
  };
}

function memoryRef(value: unknown, index: number): ContextMemoryReference {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(`memoryRefs[${index}] is invalid`);
  const row = value as Record<string, unknown>;
  return {
    memoryId: stringValue(row.memoryId, `memoryRefs[${index}].memoryId`),
    revision: revision(row.revision, `memoryRefs[${index}].revision`),
    checksum: stringValue(row.checksum, `memoryRefs[${index}].checksum`, 256),
    provider: stringValue(row.provider, `memoryRefs[${index}].provider`, 256),
  };
}

function payload(manifest: Omit<ContextManifest, "checksum">) {
  return {
    manifestVersion: manifest.manifestVersion,
    conversationId: manifest.conversationId,
    sourceSessionId: manifest.sourceSessionId,
    ...(manifest.provider === undefined ? {} : { provider: manifest.provider }),
    ...(manifest.model === undefined ? {} : { model: manifest.model }),
    summary: manifest.summary,
    decisions: manifest.decisions,
    openTasks: manifest.openTasks,
    constraints: manifest.constraints,
    activeFiles: manifest.activeFiles,
    toolResultRefs: manifest.toolResultRefs,
    memoryRefs: manifest.memoryRefs,
    eventWatermark: manifest.eventWatermark,
    ...(manifest.nativeCheckpointRef === undefined ? {} : { nativeCheckpointRef: manifest.nativeCheckpointRef }),
    createdAt: manifest.createdAt,
  };
}

function freezeManifest(value: ContextManifest): ContextManifest {
  Object.freeze(value.decisions);
  Object.freeze(value.openTasks);
  Object.freeze(value.constraints);
  Object.freeze(value.activeFiles);
  Object.freeze(value.toolResultRefs);
  Object.freeze(value.memoryRefs);
  return Object.freeze(value);
}

/** Build a portable context snapshot without copying provider-private payloads. */
export function createContextManifest(input: ContextManifestInput, now = new Date().toISOString()): ContextManifest {
  const base: Omit<ContextManifest, "checksum"> = {
    manifestVersion: 1,
    conversationId: stringValue(input.conversationId, "conversationId"),
    sourceSessionId: stringValue(input.sourceSessionId, "sourceSessionId"),
    ...(input.provider === undefined ? {} : { provider: stringValue(input.provider, "provider", 256) }),
    ...(input.model === undefined ? {} : { model: stringValue(input.model, "model", 512) }),
    summary: stringValue(input.summary, "summary", MAX_TEXT),
    decisions: list(input.decisions, "decisions").map(decision),
    openTasks: list(input.openTasks, "openTasks").map(openTask),
    constraints: list(input.constraints, "constraints").map((value, index) => stringValue(value, `constraints[${index}]`, MAX_TEXT)),
    activeFiles: list(input.activeFiles, "activeFiles").map(fileRef),
    toolResultRefs: list(input.toolResultRefs, "toolResultRefs").map(objectRef),
    memoryRefs: list(input.memoryRefs, "memoryRefs").map(memoryRef),
    eventWatermark: revision(input.eventWatermark, "eventWatermark"),
    ...(input.nativeCheckpointRef === undefined ? {} : { nativeCheckpointRef: stringValue(input.nativeCheckpointRef, "nativeCheckpointRef", 2048) }),
    createdAt: stringValue(input.createdAt ?? now, "createdAt", 128),
  };
  return freezeManifest({ ...base, checksum: hashCanonical(payload(base)) });
}

/** Validate a manifest imported from another process or Harness. */
export function validateContextManifest(value: unknown): ContextManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("context manifest must be an object");
  const row = value as Record<string, unknown>;
  if (row.manifestVersion !== 1) invalid("unsupported context manifest version");
  if (typeof row.checksum !== "string" || !CHECKSUM.test(row.checksum)) invalid("invalid context manifest checksum");
  const created = createContextManifest({
    conversationId: row.conversationId as string,
    sourceSessionId: row.sourceSessionId as string,
    provider: row.provider as string | undefined,
    model: row.model as string | undefined,
    summary: row.summary as string,
    decisions: row.decisions as ContextDecision[],
    openTasks: row.openTasks as ContextTask[],
    constraints: row.constraints as string[],
    activeFiles: row.activeFiles as ContextFileReference[],
    toolResultRefs: row.toolResultRefs as ContextObjectReference[],
    memoryRefs: row.memoryRefs as ContextMemoryReference[],
    eventWatermark: row.eventWatermark as number,
    nativeCheckpointRef: row.nativeCheckpointRef as string | undefined,
    createdAt: row.createdAt as string,
  }, row.createdAt as string);
  if (created.checksum !== row.checksum) invalid("context manifest checksum mismatch");
  return created;
}
