import { createKernelClient } from "./client.mjs";
import { kernelServer } from "./kernel-server.mjs";
import { createRuntimeManager as createRuntimeManagerImpl } from "./runtime-manager.mjs";
export { createRuntimeProfile, runtimeProfileOptions } from "./runtime-profile.mjs";
export { createRuntimePool } from "./runtime-pool.mjs";

/** One Rust scheduler per immutable owner, route and credential revision. */
export function createKernelServer(options) {
  return kernelServer(createKernelClient, options);
}

/** Create a host-side RuntimeProfile lease manager backed by createKernelClient. */
export function createRuntimeManager(options = {}) {
  return createRuntimeManagerImpl({
    ...options,
    createClient: createKernelClient,
  });
}
