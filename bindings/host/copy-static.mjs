import { copyFile, cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const dist = join(root, "dist");
await mkdir(dist, { recursive: true });
for (const name of ["kernel-policy.wasm", "memory-policy.wasm"]) {
  await copyFile(join(root, name), join(dist, name));
}
// Keep the direct Host entrypoint generated and lazy. The entrypoint test
// intentionally imports it without loading optional Host subsystems.
await copyFile(join(dist, "core.mjs"), join(root, "core.mjs"));

// Keep the package's established root entrypoints as generated output. The
// TypeScript source remains the only editable implementation under src/.
async function mirror(directory, target) {
  await mkdir(target, { recursive: true });
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const from = join(directory, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) {
      await mirror(from, to);
    } else if (entry.name.endsWith(".mjs")) {
      let source = await readFile(from, "utf8");
      const relative = from.slice(dist.length + 1);
      if (!relative.includes("/")) {
        source = source
          .replaceAll("../contracts.generated.mjs", "./contracts.generated.mjs")
          .replaceAll("../runtime-binding.generated.mjs", "./runtime-binding.generated.mjs")
          .replaceAll("../exchange.generated.mjs", "./exchange.generated.mjs");
      } else if (relative.startsWith("storage/")) {
        source = source.replaceAll("../../contracts.generated.mjs", "../contracts.generated.mjs");
      }
      await writeFile(to, source);
    }
  }
}

await mirror(dist, root);
