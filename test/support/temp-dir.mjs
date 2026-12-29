// The Worker requires canonical paths for SKILL.md. macOS normally exposes
// the per-user temp directory through a /var -> /private/var symlink.
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function privateDir(prefix) {
  return mkdtemp(join(await realpath(tmpdir()), prefix));
}
