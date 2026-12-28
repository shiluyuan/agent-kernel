// Build the same Rust policies used by the worker, without WASI or host imports.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../", import.meta.url));
process.chdir(cwd);
mkdirSync("target", { recursive: true });
const policies = {
  host: ["context", "contracts", "memory", "session"],
  node: ["context", "contracts", "pool", "provider", "workflow"],
};
for (const [binding, modules] of Object.entries(policies)) {
  const out = "target/kernel-" + binding + "-" + process.pid + ".wasm";
  try {
    execFileSync("rustc", [
      "--edition=2024", "--crate-type=cdylib", "--crate-name", "kernel_" + binding,
      "--target=wasm32-unknown-unknown", "-Copt-level=z", "-Cpanic=abort", "-Clto=yes",
      "-Cstrip=symbols", "-Clink-arg=-zstack-size=65536", "--remap-path-prefix=" + cwd + "=.",
      "-o", out, "-",
    ], {
      input: modules.map(name => '#[path="src/policy/' + name + '.rs"] pub mod ' + name + ';').join("\n"),
      stdio: ["pipe", "inherit", "inherit"],
    });
    const wasm = new WebAssembly.Module(readFileSync(out));
    if (WebAssembly.Module.imports(wasm).length) throw new Error("Unexpected policy imports");
    renameSync(out, "bindings/" + binding + "/kernel-policy.wasm");
  } finally {
    rmSync(out, { force: true });
  }
}
