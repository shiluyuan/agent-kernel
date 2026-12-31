// @ts-nocheck
// Per-execution admission runs before either the host callback or direct MCP.
// Keep a marker for every admitted ID even if its reply is too large to cache.
import { digest } from "../../../bindings/host/dist/storage/store-values.mjs";
import { field } from "../bridge-channel.mjs";
import { toolAdmission } from "../../../bindings/host/dist/tool-policy.mjs";
import { policy } from "../../../bindings/host/dist/rust-policy.mjs";
type ToolResult = { status: string; output?: any; [key: string]: any };
type ToolSlot = { key: any; status?: string; reply?: string; pending?: Promise<ToolResult> };
type ToolOut = { event?: (type: string, data: any) => Promise<unknown> | unknown; ask(kind: string, data: any): Promise<ToolResult> };
type Mcp = { invoke(tool: string, input: any): Promise<ToolResult> };

export function createToolDispatch(out: ToolOut, mcp?: Mcp): { call(body: any, remote?: boolean): Promise<ToolResult>; status(id: string): string | undefined; close(): void } {
  const calls = new Map<string, ToolSlot>();
  let retained = 0, closed = false;

  async function dispatch(slot: ToolSlot, { callId, tool, input }: { callId: string; tool: string; input: any }, remote?: boolean): Promise<ToolResult> {
    if (closed) throw Error("Inactive callback");
    await out?.event?.("tool.started", { callId, name: tool, input });
    if (closed) throw Error("Inactive callback");
    try {
      const result = remote
        ? await mcp!.invoke(tool, input)
        : await out.ask("tool", { callId, tool, input });
      slot.status = result.status;
      if (closed) throw Error("Inactive callback");
      const encoded = JSON.stringify(result);
      const bytes = Buffer.byteLength(encoded);
      if (policy().tool_keep_reply(retained, bytes)) {
        slot.reply = encoded;
        retained += bytes;
      }
      return result;
    } catch (error) {
      // A lost remote reply leaves effects uncertain. The SDK may still send
      // a tool/result. Rust suppresses the second terminal observation.
      slot.status ??= remote || closed ? "unknown" : "failed";
      if (!closed) await out?.event?.("tool.completed", {
        callId, name: tool, status: slot.status, output: "Tool failed",
      });
      throw error;
    }
  }

  return {
    async call(body: { callId: string; tool: string; input: any }, remote?: boolean): Promise<ToolResult> {
      const { callId, tool, input } = structuredClone(body);
      if (closed || !field(callId)) throw Error("Invalid callback");
      // Canonical JSON keeps object key order out of callback identity.
      const key = digest([remote, tool, input]);
      const old = calls.get(callId);
      switch (toolAdmission(old, old?.key === key, old?.pending, old?.reply !== undefined, calls.size)) {
        case "conflict": throw Error("Tool identity conflict");
        case "join": return old.pending;
        case "replay": return JSON.parse(old.reply);
        case "unavailable": throw Error("Tool result unavailable");
        case "full": throw Error("Tool tracking limit");
        case "dispatch": break;
        default: throw Error("Invalid tool admission");
      }
      const slot = { key };
      calls.set(callId, slot);
      // Publish the pending promise synchronously, before any callback can
      // re-enter this route. Release the settled value after dispatch.
      slot.pending = Promise.resolve()
        .then(() => dispatch(slot, { callId, tool, input }, remote))
        .finally(() => { slot.pending = undefined; });
      return slot.pending;
    },
    status(id: string): string | undefined {
      const slot = calls.get(id);
      return slot && (slot.status ?? "unknown");
    },
    close() {
      closed = true;
      // Late SDK results may race cancellation. Preserve the known disposition
      // until the route is released, but never serve a cached payload again.
      for (const slot of calls.values()) slot.reply = undefined;
    },
  };
}
