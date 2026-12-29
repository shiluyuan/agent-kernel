// Compile the native host rules together with the existing low-level policy ABI.
import { renameSync, writeFileSync } from "node:fs";
import { buildWasm } from "./build-wasm.mjs";
import { policyLayout } from "./policy-layout.mjs";

const { bytes, api } = buildWasm(policyLayout.node.kernel.crate, "decisions", 256);
for (const [name, { kernel }] of Object.entries(policyLayout)) {
  if (kernel.crate !== policyLayout.node.kernel.crate) throw Error("Inconsistent decision crate");
  for (const method of kernel.required)
    if (typeof api[method] !== "function") throw Error("Missing method " + method);
  const file = "bindings/" + name + "/kernel-policy.wasm";
  const temp = file + "." + process.pid;
  writeFileSync(temp, bytes);
  renameSync(temp, file);
}
