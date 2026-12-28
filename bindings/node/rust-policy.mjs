import { readFileSync } from "node:fs";

// One compiled module per feature. Mutable schedulers, DAGs and circuits need
// private memory. Stateless, synchronous calls may reuse the shared instance.
const modules = new Map(), shared = new Map();
export function newPolicy(name = "kernel") {
  if (!modules.has(name)) {
    const url = new URL(`./${name}-policy.wasm`, import.meta.url);
    modules.set(name, new WebAssembly.Module(readFileSync(url)));
  }
  return new WebAssembly.Instance(modules.get(name)).exports;
}
export function policy(name = "kernel") {
  if (!shared.has(name)) shared.set(name, newPolicy(name));
  return shared.get(name);
}
