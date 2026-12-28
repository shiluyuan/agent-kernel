import { readFileSync } from "node:fs";

let shared;

export function policy() {
  return shared ??= new WebAssembly.Instance(
    new WebAssembly.Module(readFileSync(new URL("./kernel-policy.wasm", import.meta.url))),
  ).exports;
}
