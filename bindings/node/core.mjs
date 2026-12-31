// Minimal Kernel Client surface.
//
// The package root keeps its historical compatibility exports. New Hosts and
// products can import this subpath to avoid pulling workflow, context,
// telemetry and product-side helpers into their Kernel boundary.
export * from "./client.mjs";
export { createKernelServer, createRuntimeManager, createRuntimePool, createRuntimeSupervisorPool, createRuntimeProfile, runtimeProfileOptions, } from "./server.mjs";
export { builtinDrivers, builtinHarnesses, createCanonicalEventLog, createDriverRegistry, createHarnessRegistry, } from "./driver-spi.mjs";
export { createCapabilityRegistry } from "./capability-registry.mjs";
export { createRouteMultiplexer, RuntimeRouteError } from "./runtime-route.mjs";
export { createMcpCapabilitySnapshot, validateMcpCapabilitySnapshot } from "./mcp-snapshot.mjs";
//# sourceMappingURL=core.mjs.map