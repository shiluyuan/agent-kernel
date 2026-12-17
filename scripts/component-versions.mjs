// The Rust worker and the Node host client have independent release lines.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export async function verifyComponents(root, worker) {
  const file = await readFile(join(root, "bindings/node/package.json"));
  const client = JSON.parse(file);
  assert.equal(client.name, "@shiluyuan/agent-kernel-client");
  assert.match(client.version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/);
  const cargo = await readFile(join(root, "Cargo.toml"), "utf8").catch(
    (err) => {
      if (err.code !== "ENOENT") throw err;
    },
  );
  let expected;
  if (cargo !== undefined) {
    // Read only the root package, never a dependency or rust-version.
    const section = cargo.split(/^\[package\]\s*$/m)[1]?.split(/^\[/m)[0];
    expected = section?.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
    assert.ok(expected, "Missing [package] version in Cargo.toml");
  } else {
    // An extracted Linux distribution has no Rust project or toolchain.
    const pinned = JSON.parse(
      await readFile(join(root, "scripts/components.json"), "utf8"),
    );
    expected = pinned.worker;
    assert.equal(
      createHash("sha256").update(file).digest("hex"),
      pinned.clientManifestSha256,
      "Node client manifest does not match this Linux distribution",
    );
  }
  assert.equal(worker, "agent-kernel " + expected);
  return { worker, client: client.version };
}
