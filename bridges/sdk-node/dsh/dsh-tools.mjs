// @ts-nocheck
// Per-execution admission runs before either the host callback or direct MCP.
// Keep a marker for every admitted ID even if its reply is too large to cache.
import { digest } from "../../../bindings/host/store-values.mjs";
import { field } from "../bridge-channel.mjs";
import { toolAdmission } from "../../../bindings/host/tool-policy.mjs";
import { policy } from "../../../bindings/host/rust-policy.mjs";
export function createToolDispatch(out, mcp) {
    const calls = new Map();
    let retained = 0, closed = false;
    async function dispatch(slot, { callId, tool, input }, remote) {
        if (closed)
            throw Error("Inactive callback");
        await out?.event?.("tool.started", { callId, name: tool, input });
        if (closed)
            throw Error("Inactive callback");
        try {
            const result = remote
                ? await mcp.invoke(tool, input)
                : await out.ask("tool", { callId, tool, input });
            slot.status = result.status;
            if (closed)
                throw Error("Inactive callback");
            const encoded = JSON.stringify(result);
            const bytes = Buffer.byteLength(encoded);
            if (policy().tool_keep_reply(retained, bytes)) {
                slot.reply = encoded;
                retained += bytes;
            }
            return result;
        }
        catch (error) {
            // A lost remote reply leaves effects uncertain. The SDK may still send
            // a tool/result. Rust suppresses the second terminal observation.
            slot.status ??= remote || closed ? "unknown" : "failed";
            if (!closed)
                await out?.event?.("tool.completed", {
                    callId, name: tool, status: slot.status, output: "Tool failed",
                });
            throw error;
        }
    }
    return {
        async call(body, remote) {
            const { callId, tool, input } = structuredClone(body);
            if (closed || !field(callId))
                throw Error("Invalid callback");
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
        status(id) {
            const slot = calls.get(id);
            return slot && (slot.status ?? "unknown");
        },
        close() {
            closed = true;
            // Late SDK results may race cancellation. Preserve the known disposition
            // until the route is released, but never serve a cached payload again.
            for (const slot of calls.values())
                slot.reply = undefined;
        },
    };
}
