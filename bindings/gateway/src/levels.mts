// Canonical TypeScript surface for the Rust gateway thinking capabilities.
// build-gateway.mjs verifies these values against the compiled Wasm policy.
export const levels = Object.freeze(["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const);
export const adaptive = Object.freeze(["none", "low", "medium", "high", "xhigh", "max"] as const);
export const budget = Object.freeze(["none", "low", "medium", "high"] as const);
