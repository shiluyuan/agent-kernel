import { readFileSync } from "node:fs";

let compiled, shared;

// Compile once. Each scheduler gets private memory, separate from stateless calls.
export function newPolicy() {
  compiled ??= new WebAssembly.Module(readFileSync(new URL("./kernel-policy.wasm", import.meta.url)));
  return new WebAssembly.Instance(compiled).exports;
}
export const policy = () => shared ??= newPolicy();
