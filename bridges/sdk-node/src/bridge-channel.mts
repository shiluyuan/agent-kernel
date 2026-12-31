// @ts-nocheck
import { randomUUID } from "node:crypto";
import { createDecider } from "../../bindings/host/rust-policy.mjs";

type JsonRecord = Record<string, any>;
type Send = (packet: JsonRecord) => Promise<unknown> | unknown;
type ContentBlock = { type?: string; text?: string; [key: string]: any };
type SdkConfig = { version: number; backend: "claude" | "dsh"; [key: string]: any };
export type BridgeOutput = {
  accepted(): Promise<unknown> | unknown;
  event(type: any, data?: any): Promise<unknown> | unknown;
  dsh(sessionId: string, type: any, data?: any): Promise<unknown> | unknown;
  claude(sessionId: string, type: any, data?: any): Promise<unknown> | unknown;
  toolResult(sessionId: string, data: any): Promise<unknown> | unknown;
  injection(id: string, state: string): Promise<unknown> | unknown;
  expire(kind: string, id: string): Promise<unknown> | unknown;
  ask(kind: string, data: JsonRecord): Promise<any>;
};
type Settlement = {
  accept(): Promise<unknown> | unknown;
  cancel(): any;
  emit(op: string, data?: any): Promise<unknown> | unknown;
  notice(schema: JsonRecord, sessionId: string, kind: string, source: JsonRecord): Promise<unknown> | unknown;
  finish(packet: JsonRecord | string, usage?: JsonRecord): any;
};

// Local SDK admission signal. Never trust a vendor error message or name.
export class HandoffInterrupted extends Error {}

// Shared bounds for scalar fields on the private SDK protocol. Never truncate
// an opaque identity, which could make two observations share a key.
export const field = (v: unknown, max = 512): string | undefined =>
  typeof v === "string" && v.length <= max && v.isWellFormed() && v.trim()
    ? v : undefined;
export const tag = (v: unknown): string | undefined => v == null ? undefined : field(v, 64) ?? "unknown";

// Never stringify an SDK packet. The adapter reads only the scalars in
// the Rust plan, using a private Wasm instance for each execution.
function scalars(keys: string[], source: JsonRecord | undefined): JsonRecord {
  const values = {};
  for (const key of keys) {
    let v = source?.[key];
    if (v == null || (key === "status" && !v && keys.includes("state"))) continue;
    if (key === "reason") v = v.kind ?? v;
    if (typeof v === "string") {
      const label = ["description", "tool_name", "last_tool_name"].includes(key);
      values[key] = label ? v.slice(0, 512).toWellFormed() : field(v) ?? false;
    } else {
      values[key] = Number.isFinite(v) || v === true ? v : false;
    }
  }
  return values;
}

export function settlement(out: BridgeOutput, backend: string): Settlement {
  const decide = createDecider("settlement");
  let accepted = false;
  return {
    accept() {
      if (accepted) return;
      accepted = true;
      return out.accepted();
    },
    cancel: () => decide("cancel"),
    emit(op, data) {
      const event = decide(backend + "." + op, data);
      if (event) return out.event(...event);
    },
    notice(schema, sessionId, kind, source) {
      if (typeof kind !== "string" || !Object.hasOwn(schema, kind)) return;
      const data = decide(backend + ".notice", [kind, scalars(schema[kind], source)]);
      if (data) return out[backend](sessionId, kind, data);
    },
    finish(packet, usage) {
      const result = decide(backend + ".result", usage ? {
        subtype: tag(packet.subtype), stopReason: tag(packet.stop_reason),
        isError: Boolean(packet.is_error), usage: scalars(usage, packet.usage),
      } : tag(packet));
      if (!result) throw Error("Native stream settlement incomplete");
      return result;
    },
  };
}

export async function adapter(config: SdkConfig): Promise<any> {
  if (config.version !== 1 || !["claude", "dsh"].includes(config.backend))
    throw Error("Invalid SDK runtime");
  return config.backend === "claude" ? import("./claude.mjs") : import("./dsh.mjs");
}

// Stop waiting when the SDK drops a request, even on a warm worker.
export async function ask(out: BridgeOutput, kind: string, signal: AbortSignal, data: JsonRecord): Promise<any> {
  const expire = async () => {
    try { await out.expire(kind, data.requestId); } catch {}
  };
  signal.addEventListener("abort", expire, { once: true });
  try {
    return await out.ask(kind, data);
  } finally {
    signal.removeEventListener("abort", expire);
  }
}

export function promptContent(text: string, blocks: ContentBlock[]): string | ContentBlock[] {
  if (!blocks.length) return text;
  return text ? [{ type: "text", text }, ...blocks] : blocks.slice();
}

// An explicit empty text block can settle a message. A tool-only block cannot.
export function visibleText(blocks: ContentBlock[] | undefined): string | undefined {
  const texts = (blocks ?? [])
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text);
  return texts.length ? texts.join("") : undefined;
}

// Callback identities are local to a Rust execution, including on a warm runtime.
export function createChannel(send: Send): any {
  const pending = new Map();
  let closed = false;
  function reply(p) {
    const waiter = pending.get(p.id);
    if (!waiter) return;
    pending.delete(p.id);
    if (p.error) waiter.reject(Error("Request denied"));
    else waiter.resolve(p.data);
  }
  return {
    reply,
    async inject(driver, { clientRequestId, input }) {
      let state = "rejected";
      if (!closed && typeof driver?.injectPrompt === "function") {
        try {
          const receipt = await driver.injectPrompt(input, clientRequestId);
          state = receipt?.state ?? "deferred";
        } catch {
          // A rejected SDK request must not expose the SDK exception.
        }
      }
      return send({ op: "injection", clientRequestId, state });
    },
    close() {
      closed = true;
      for (const waiter of pending.values())
        waiter.reject(Error("Worker closed"));
      pending.clear();
    },
    out: {
      dsh(sessionId, type, data) {
        return send({ op: "dsh.notice", sessionId, type, data });
      },
      claude(sessionId, type, data) {
        return send({ op: "claude.notice", sessionId, type, data });
      },
      toolResult(sessionId, data) {
        return send({ op: "tool.result", sessionId, data });
      },
      event(type, data) {
        return send({ op: "event", type, data });
      },
      injection(clientRequestId, state) {
        return send({ op: "injection", clientRequestId, state });
      },
      accepted() {
        return send({ op: "accepted" });
      },
      expire(kind, id) {
        reply({ id, error: true });
        return send({ op: "expire", kind, id });
      },
      async ask(kind, data) {
        const id = data.requestId ?? randomUUID();
        if (closed || pending.size >= 64 || pending.has(id))
          throw Error("Invalid pending SDK request");
        const waiter = Promise.withResolvers();
        pending.set(id, waiter);
        try {
          send({ op: "ask", kind, data: { ...data, requestId: id } }).catch(
            waiter.reject,
          );
          return await waiter.promise;
        } finally {
          if (pending.get(id) === waiter) pending.delete(id);
        }
      },
    },
  };
}
