import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { verifyWorktree } from "../examples/codex-worktree.mjs";

const mode = process.argv[2] ?? "native";
assert.ok(["native", "host-tool"].includes(mode));
const model = process.env.KERNEL_MODEL;
assert.ok(
  model && process.env.KERNEL_LIVE_CONFIG,
  "Set KERNEL_MODEL and KERNEL_LIVE_CONFIG",
);
await verifyWorktree({
  config: JSON.parse(await readFile(process.env.KERNEL_LIVE_CONFIG, "utf8")),
  model,
  mode,
  binary: resolve(process.env.KERNEL_BIN ?? "target/release/agent-kernel"),
  parent: tmpdir(),
  resume: true,
  proofPath: process.env.KERNEL_WORKTREE_PROOF,
});
console.log(
  "PASS",
  mode,
  model,
  "worktree bytes, git diff, clean primary, session resume and confirmed cleanup",
);
