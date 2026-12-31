import { Buffer } from "node:buffer";
import { FRAME_LIMIT } from "./worker-frames.mjs";
// A callback may have committed externally. Never retry a timeout or an
// encoding error. Cancelling one callback must not cancel its siblings.
export async function dispatchHostTool({ id, params }, { signal: lifetime, owns, invokeTool, toolTimeoutMs, writeLine }) {
    if (lifetime.aborted)
        return;
    const encode = (result) => JSON.stringify({ jsonrpc: "2.0", id, result });
    if (!owns(params) || !invokeTool)
        return writeLine(encode({ status: "denied", error: "Tool unavailable" }));
    const ctrl = new AbortController();
    const signal = AbortSignal.any([ctrl.signal, lifetime]);
    let timer, result, onAbort;
    try {
        if (toolTimeoutMs !== undefined)
            timer = setTimeout(() => ctrl.abort(), toolTimeoutMs);
        // Stop waiting even if a host ignores its signal and settles much later.
        const aborted = new Promise((resolve) => {
            onAbort = () => resolve(undefined);
            signal.addEventListener("abort", onAbort, { once: true });
        });
        result = await Promise.race([invokeTool(params, signal), aborted]);
    }
    catch {
        result = { status: "unknown", error: "Host tool failed" };
    }
    finally {
        clearTimeout(timer);
        if (onAbort)
            signal.removeEventListener("abort", onAbort);
    }
    if (lifetime.aborted)
        return;
    if (ctrl.signal.aborted)
        result = { status: "unknown", error: "Host tool deadline exceeded" };
    let line;
    try {
        line = encode(result);
    }
    catch {
        // Avoid exposing data from the private callback in the error.
    }
    if (!line || Buffer.byteLength(line) > FRAME_LIMIT)
        line = encode({ status: "unknown", error: "Tool result could not be encoded" });
    return writeLine(line);
}
//# sourceMappingURL=host-tool.mjs.map