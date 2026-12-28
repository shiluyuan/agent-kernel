// Per-execution admission runs before either the host callback or direct MCP.
// Keep a marker for every admitted ID even if its reply is too large to cache.
import { createHash } from "node:crypto";
import { field } from "./bridge-channel.mjs";

const maxCalls = 8192; // Same upper bound as the Rust tool projection.
const maxReplyBytes = 8 * 1024 * 1024;

// Inputs are JSON from the loopback server. Object key order is immaterial,
// but array order, the selected transport and the tool itself are significant.
function signature(remote, tool, input) {
  if (input === undefined) throw Error("Missing tool input");
  const value = JSON.stringify([remote, tool, input], (_, v) => {
    if (typeof v === "number" && !Number.isFinite(v)) throw Error("Invalid number");
    if (v && typeof v === "object" && !Array.isArray(v))
      return Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]]));
    return v;
  });
  return createHash("sha256").update(value).digest("hex");
}

export function createToolDispatch(out, mcp) {
  const calls = new Map();
  let retained = 0, closed = false;

  async function dispatch(slot, { callId, tool, input }, remote) {
    if (closed) throw Error("Inactive callback");
    await out?.event?.("tool.started", { callId, name: tool, input });
    if (closed) throw Error("Inactive callback");
    try {
      const result = remote
        ? await mcp.invoke(tool, input)
        : await out.ask("tool", { callId, tool, input });
      slot.status = result.status;
      if (closed) throw Error("Inactive callback");
      const encoded = JSON.stringify(result);
      const bytes = Buffer.byteLength(encoded);
      if (retained + bytes <= maxReplyBytes) {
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
    async call(body, remote) {
      const { callId, tool, input } = body;
      if (closed || !field(callId)) throw Error("Invalid callback");
      const key = signature(remote, tool, input);
      const old = calls.get(callId);
      if (old) {
        if (old.key !== key) throw Error("Tool identity conflict");
        if (old.pending) return old.pending;
        if (old.reply !== undefined) return JSON.parse(old.reply);
        // A rejected, lost or uncached reply cannot authorize another attempt.
        throw Error("Tool result unavailable");
      }
      if (calls.size >= maxCalls) throw Error("Tool tracking limit");
      const slot = { key };
      calls.set(callId, slot);
      // Publish the pending promise synchronously, before any callback can
      // re-enter this route. Release the settled value after dispatch.
      slot.pending = Promise.resolve()
        .then(() => dispatch(slot, body, remote))
        .finally(() => { slot.pending = undefined; });
      return slot.pending;
    },
    status(id) {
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
