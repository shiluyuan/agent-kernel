import { isRecord, plainRecord, identifier } from "./runtime-connection.mjs";
import { decide } from "../rust-policy.mjs";

export type RuntimeIdentity = {
  ownerId: string;
  actorId?: string;
  revision?: string;
};
export type RuntimeSpec = Record<string, unknown> & { sessionId?: string };
export type RuntimeProfile = {
  readonly kind: "agent-kernel.runtime-profile";
  readonly version: 1;
  readonly ownerId: string;
  readonly actorId?: string;
  readonly revision?: string;
  readonly runtimeSpec: RuntimeSpec;
  readonly forSession: (sessionId: string) => RuntimeProfile;
};
export type RuntimeProfileInput = Partial<RuntimeIdentity> & RuntimeSpec;
export type RuntimeProfileInfo = { profile: RuntimeProfile; identity: RuntimeIdentity; sessionId?: string };
export type RuntimeProfileOptions = {
  runtimeOwnerId: string;
  runtimeActorId?: string;
  runtimeRevision?: string;
  runtimeSpec: RuntimeSpec;
};

let shapes: Record<string, any> | undefined;
function shape(name: string): any {
  shapes ??= decide("assembly", "shapes", null);
  return (shapes ?? {})[name];
}

const runtimeFields = () => Object.keys(shape("runtime").fields);

function unknown(name: string, key: string): never {
  if (name.startsWith("MCP ")) throw new TypeError("Unknown " + name + " field " + key);
  if (name === "driver") throw new TypeError("Unknown driver field " + key);
  if (name === "tool") throw new TypeError("Unknown agent bundle capabilities.tools field");
  if (name === "resource") throw new TypeError("Unknown session resource field " + key);
  throw new TypeError("Unknown agent bundle " + (name === "trigger" ? "triggers" : name) + "." + key);
}

function ownData(input: object, key: PropertyKey): unknown {
  const entry = Object.getOwnPropertyDescriptor(input, key);
  if (entry && !Object.hasOwn(entry, "value")) throw new TypeError("Expected a data property");
  return entry?.value;
}

// Serialize facts only. Do not stringify an input object or allow a caller to
// supply slot records. Slots expire at return and never contain raw identifiers.
export function assemble(name: string, value: unknown, custom = false,
  local?: (input: unknown, name: string, max?: number, reference?: boolean) => unknown): any {
  const ids = new Map<string, number>(), strings: string[] = [];
  function project(input: unknown, spec: any): any {
    if (input == null) return input;
    if (spec?.local) {
      if (!local) throw new TypeError("Missing local projection");
      input = local(input, spec.local, spec.max, spec.reference);
    }
    if (Array.isArray(spec)) {
      if (!Array.isArray(input) || input.length > spec[0]) return false;
      return Array.from({ length: input.length }, (_, i) => project(ownData(input, i), spec[1]));
    }
    if (spec?.fields) {
      if (!(name === "runtime" ? isRecord(input) : plainRecord(input))) return false;
      if (name !== "runtime") {
        for (const key of Object.keys(input as object))
          if (!Object.hasOwn(spec.fields, key)) unknown(spec.name, key);
      }
      const result = Object.create(null);
      for (const [key, child] of Object.entries(spec.fields)) {
        const item = ownData(input as object, key);
        if (item !== undefined) result[key] = project(item, child);
      }
      return result;
    }
    if (typeof input === "boolean" || Number.isSafeInteger(input)) return input;
    if (typeof input !== "string") return { invalid: true };
    if (spec?.choices?.includes(input)) return input;
    if (!ids.has(input)) ids.set(input, strings.push(input) - 1);
    return { slot: ids.get(input), units: input.trim() ? input.length : 0 };
  }
  function restore(item: any): any {
    if (!item || typeof item !== "object") return item;
    if (Object.hasOwn(item, "slot")) return strings[item.slot];
    for (const key of Object.keys(item)) item[key] = restore(item[key]);
    return Object.freeze(item);
  }
  const input = project(value, shape(name));
  const result = decide("assembly", name, { input, custom });
  if (result.error) throw new TypeError(result.error);
  return restore(result.value);
}

const profiles = new WeakMap<object, RuntimeIdentity>();

export function continuationSpec(start: RuntimeSpec, route: RuntimeSpec, history: unknown): RuntimeSpec {
  const spec: Record<string, unknown> = { ...start, history };
  for (const key of runtimeFields()) delete spec[key];
  // Harness metadata selects the adapter but is not part of the Worker v1
  // execution envelope. Keep it in the immutable profile and route resolver,
  // while forwarding only fields understood by `run.start`.
  const execution = { ...route };
  for (const key of ["transport", "harnessRef", "sessionStrategy", "resumeMode"])
    delete execution[key];
  return { ...spec, ...execution };
}

export function createRuntimeProfile(input: RuntimeProfileInput = {}): RuntimeProfile {
  const identity: RuntimeIdentity = { ownerId: "" };
  for (const key of ["ownerId", "actorId", "revision"]) {
    const value = (input as Record<string, unknown>)[key];
    if (key === "ownerId" || value !== undefined)
      (identity as Record<string, string | undefined>)[key] = identifier(value, "Invalid runtime profile " + key);
  }
  const runtimeSpec = assemble("runtime", input);
  const profile = Object.freeze({
    kind: "agent-kernel.runtime-profile", version: 1, ...identity, runtimeSpec,
    forSession: (sessionId: string) => createRuntimeProfile({ ...identity, ...runtimeSpec, sessionId }),
  });
  profiles.set(profile, Object.freeze(identity));
  return profile as RuntimeProfile;
}

// Treat a profile from another package like untrusted input. Every consumer
// gets the same immutable, revalidated snapshot, including its forSession.
export function profileInfo(profile: unknown): RuntimeProfileInfo {
  const candidate = profile && typeof profile === "object" ? profile : undefined;
  if (!candidate || !profiles.has(candidate)) {
    const raw = (candidate ?? {}) as Record<string, unknown>;
    const { kind, version, ownerId, actorId, revision, runtimeSpec } = raw;
    const allowed = runtimeFields();
    if (kind !== "agent-kernel.runtime-profile" || version !== 1 || !runtimeSpec ||
        Object.keys(runtimeSpec).some(key => !allowed.includes(key)))
      throw new TypeError("Invalid runtime profile");
    profile = createRuntimeProfile({ ...(runtimeSpec as RuntimeSpec), ownerId: ownerId as string,
      actorId: actorId as string | undefined, revision: revision as string | undefined });
  }
  const typed = profile as RuntimeProfile;
  const identity = profiles.get(typed);
  if (!identity) throw new TypeError("Invalid runtime profile");
  return { profile: typed, identity, sessionId: typed.runtimeSpec.sessionId };
}

export function runtimeProfileOptions(profile: RuntimeProfile): RuntimeProfileOptions {
  const { ownerId, actorId, revision, runtimeSpec } = profileInfo(profile).profile;
  const options: RuntimeProfileOptions = { runtimeOwnerId: ownerId, runtimeSpec };
  if (actorId !== undefined) options.runtimeActorId = actorId;
  if (revision !== undefined) options.runtimeRevision = revision;
  return options;
}
