// The Rust worker and the Node host client have independent release lines.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export async function verifyComponents(root, worker) {
  const file = await readFile(join(root, "bindings/node/package.json"), "utf8");
  const client = JSON.parse(file);
  assert.equal(client.name, "@shiluyuan/agent-kernel-client");
  assert.match(client.version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/);
  let cargo: string | undefined;
  try {
    cargo = await readFile(join(root, "Cargo.toml"), "utf8");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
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

// The package version alone cannot distinguish two local pre-release builds.
// Probe the policy used by each installed adapter before accepting real input.
export function verifySdkPolicy({ policy, createDecider }, { claude, dsh }) {
  const api = policy();
  assert.equal(typeof api.run, "function", "Missing Host gateway");
  assert.equal(typeof api.tool_admit, "function", "Missing tool policy");
  assert.equal(createDecider("settlement")("verify"), true, "Invalid SDK decision runtime");
  const route = createDecider("routing");
  if (claude) {
    const plan = route("sdk.claude");
    assert.equal(plan.projectionVersion, 2, "Incompatible Claude projection");
    assert.ok(plan.activity?.tool_progress, "Missing Claude activity policy");
  }
  if (dsh) {
    const plan = route("sdk.dsh", {
      pooled: false, steering: false, responses: false, endpoint: false,
      key: false, model: false, efforts: [], stream: false, injection: false,
      tools: false, interaction: false, prompt: false, image: false,
    });
    assert.equal(plan.projectionVersion, 2, "Incompatible DSH projection");
    assert.deepEqual(plan.patches, ["policy"], "Missing DSH routing policy");
  }
}
