import { resolve } from "node:path";
import { preflight } from "./runtime-connection.mjs";
import { createKernelClient } from "./client.mjs";
import { kernelServer } from "./kernel-server.mjs";
import { createRuntimeManager as createRuntimeManagerImpl } from "./runtime-manager.mjs";
export { createRuntimeProfile, runtimeProfileOptions } from "./runtime-profile.mjs";
export { createRuntimePool } from "./runtime-pool.mjs";
export { createRuntimeSupervisorPool } from "./runtime-supervisor.mjs";
/** One Rust scheduler per immutable owner, route and credential revision. */
export function createKernelServer(options) {
    return kernelServer(createKernelClient, options);
}
// Read-only run.preview uses the target kernel's actual config and policy.
// Never take a second pool lease while still owning the same session.
async function previewContinuation({ pool, route, identity, spec, signal, request }) {
    const checkCapacity = await pool[preflight]({ ...route, ...identity, spec });
    signal.throwIfAborted();
    const client = await createKernelClient({
        ...route,
        binary: resolve(route.binary),
        config: resolve(route.config),
        requestTimeoutMs: request.requestTimeoutMs,
        closeTimeoutMs: request.closeTimeoutMs,
        commitEvent() { throw Error("Unexpected execution event during preview"); },
    });
    try {
        signal.throwIfAborted();
        const result = await client.preview(spec);
        if (!result?.valid) {
            throw Object.assign(Error("Continuation rejected by kernel preview"), {
                code: "RUNTIME_PREVIEW_REJECTED", reason: result?.reason,
            });
        }
    }
    finally {
        await client.close();
    }
    signal.throwIfAborted();
    checkCapacity();
}
/** Create a host-side RuntimeProfile lease manager backed by createKernelClient. */
export function createRuntimeManager(options = {}) {
    return createRuntimeManagerImpl({
        ...options,
        createClient: createKernelClient,
        previewContinuation,
    });
}
//# sourceMappingURL=server.mjs.map