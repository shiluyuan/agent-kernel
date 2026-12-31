import { cp, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Build resources into the single published runtime tree. The package root
// intentionally contains no generated JavaScript entrypoints.
const dist = dirname(fileURLToPath(import.meta.url));
const packageRoot = dirname(dist);
await mkdir(dist, { recursive: true });
for (const name of ["kernel-policy.wasm", "provider-policy.wasm", "workflow-policy.wasm"])
  await cp(join(packageRoot, name), join(dist, name));
