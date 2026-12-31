import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(process.env.KERNEL_SOURCE_ROOT ?? process.cwd());
const packages = ["bindings/node", "bindings/host", "bridges/sdk-node", "bindings/gateway"];
const relativeImport = /(?:from\s+|import\s*(?:\(\s*)?|export\s+(?:type\s+)?\{[^}]*\}\s+from\s+)["'](\.[^"']+)["']/g;

function typeCandidates(file, specifier) {
  const base = resolve(dirname(file), specifier);
  const stripped = base.replace(/\.(?:mjs|js|mts|ts)$/i, "");
  return [
    base,
    base + ".d.ts",
    base + ".d.mts",
    stripped + ".d.ts",
    stripped + ".d.mts",
    base + ".ts",
    base + ".mts",
    join(base, "index.d.ts"),
    join(base, "index.d.mts"),
  ];
}

function packedFiles(directory) {
  const output = execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
    cwd: join(root, directory),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  return new Set(JSON.parse(output)[0].files.map(({ path }) => path));
}

let checked = 0;
for (const directory of packages) {
  const packageRoot = join(root, directory);
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  const archiveFiles = packedFiles(directory);
  for (const [subpath, raw] of Object.entries(manifest.exports ?? {})) {
    const entry = typeof raw === "string" ? { import: raw } : raw;
    for (const kind of ["import", "types"]) {
      const target = entry[kind];
      if (!target) continue;
      const file = join(packageRoot, target);
      assert(existsSync(file), `${directory} ${subpath} ${kind} is missing ${target}`);
      assert(archiveFiles.has(target.replace(/^\.\//, "")),
        `${directory} ${subpath} ${kind} is excluded from npm pack: ${target}`);
      checked++;
      if (kind !== "types") continue;
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(relativeImport)) {
        assert(typeCandidates(file, match[1]).some(existsSync),
          `${directory} ${target} has an unresolved declaration import ${match[1]}`);
      }
    }
  }
}

console.log(`public API declaration and export checks passed (${checked} entries)`);
