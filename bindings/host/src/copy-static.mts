import { copyFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// This script runs from dist/ after TypeScript compilation. Resources live
// beside package.json and are copied into the only published runtime tree.
const dist = dirname(fileURLToPath(import.meta.url));
const packageRoot = dirname(dist);
for (const name of ["kernel-policy.wasm", "memory-policy.wasm"])
  await copyFile(join(packageRoot, name), join(dist, name));
