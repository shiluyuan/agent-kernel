import { readFileSync } from "node:fs";

function lazy(file) {
  let shared;
  return () => shared ??= new WebAssembly.Instance(
    new WebAssembly.Module(readFileSync(new URL(file, import.meta.url))),
  ).exports;
}

export const policy = lazy("./kernel-policy.wasm");
export const memoryPolicy = lazy("./memory-policy.wasm");
