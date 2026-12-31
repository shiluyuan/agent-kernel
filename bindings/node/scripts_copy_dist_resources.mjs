import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const dist = join(root, "dist");
await mkdir(dist, { recursive: true });
// NodeNext resolves the public index's `run-registry.mjs` declaration import
// to a `.d.mts` file. This generated shim reuses the typed package facade.
await writeFile(join(root, "run-registry.d.mts"), 'export * from "./run-registry.js";\n');
for (const name of ["kernel-policy.wasm", "provider-policy.wasm", "workflow-policy.wasm"]) {
  await cp(join(root, name), join(dist, name));
}

// The package historically exposes its compiled entrypoints from the package
// root. Keep that public layout while keeping TypeScript sources and compiler
// output isolated under src/ and dist/. These are generated files, never a
// second hand-written runtime implementation.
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
      // Root entrypoints are one directory shallower than the compiler output.
      // Keep generated imports valid in both dist/ and the public package root.
      if (!relative.includes("/")) {
        source = source.replaceAll("../protocol.generated.mjs", "./protocol.generated.mjs");
      } else if (relative.startsWith("runtime/")) {
        source = source.replaceAll("../../protocol.generated.mjs", "../protocol.generated.mjs");
      } else if (relative === "managed/index.mjs") {
        source = source.replaceAll("../../managed/wire.generated.mjs", "./wire.generated.mjs");
      }
      await writeFile(to, source);
    }
  }
}

await mirror(dist, root);
