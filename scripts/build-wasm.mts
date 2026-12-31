// Use the same path mapping in both packages, including when Cargo's
// registry lives outside the checkout or a directory name contains spaces.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(process.env.KERNEL_SOURCE_ROOT ?? fileURLToPath(new URL("../../..", import.meta.url)));
const target = "wasm32-unknown-unknown";

export function buildWasm(crate, name, maxMiB, feature = undefined) {
  process.chdir(root);
  const cargoHome = resolve(process.env.CARGO_HOME || resolve(homedir(), ".cargo"));
  // A concurrent build can replace the final cdylib after Cargo releases its lock.
  const output = "target/" + name + (feature ? "-" + feature : "");
  execFileSync(
    "cargo",
    [
      "build",
      "--locked",
      "--release",
      "--manifest-path",
      crate + "/Cargo.toml",
      ...(feature ? ["--no-default-features", "--features", feature] : []),
      "--target",
      target,
      "--target-dir",
      output,
    ],
    {
      env: {
        ...process.env,
        CARGO_ENCODED_RUSTFLAGS: [
          "--remap-path-prefix=" + root + "=.",
          "--remap-path-prefix=" + cargoHome + "=./.cargo",
          "-Clink-arg=--max-memory=" + maxMiB * 1024 * 1024,
        ].join("\x1f"),
      },
      stdio: "inherit",
    },
  );
  const bytes = readFileSync(output + "/" + target + "/release/agent_kernel_" + name + ".wasm");
  const module = new WebAssembly.Module(bytes);
  if (WebAssembly.Module.imports(module).length) throw Error("Unexpected " + name + " imports");
  return { bytes, api: new WebAssembly.Instance(module).exports };
}
