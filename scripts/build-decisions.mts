// Compile both profiles from the same Rust sources. Verify the entire pair
// before replacing either local policy. Packages can still run independently.
import { renameSync, writeFileSync } from "node:fs";
import { buildWasm } from "./build-wasm.mjs";
import { checkPolicy, policyLayout, pairPolicies } from "./policy-layout.mjs";

const profiles: { node: Buffer; host: Buffer } = {
  node: Buffer.alloc(0),
  host: Buffer.alloc(0),
};
for (const [name, { kernel }] of Object.entries(policyLayout)) {
  if (kernel.crate !== policyLayout.node.kernel.crate) throw Error("Inconsistent decision crate");
  const { bytes, api } = buildWasm(kernel.crate, "decisions", 256, name);
  checkPolicy(name, "kernel", api);
  profiles[name] = bytes;
}
const pair = pairPolicies(profiles);
for (const [name, bytes] of Object.entries(pair)) {
  const file = "bindings/" + name + "/kernel-policy.wasm";
  const temp = file + "." + process.pid;
  writeFileSync(temp, bytes);
  renameSync(temp, file);
}
