// A clean deployment can install one SDK without touching an existing
// installation, modifying the checked-in manifest, or generating a new lock.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  lstat,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { selectEngines } from "./engine-selection.mjs";

const engines = selectEngines(process.argv.slice(2));
const root = fileURLToPath(new URL("../bridges/", import.meta.url));
const jobs = [];
if (engines.packages.length) jobs.push(join(root, "sdk-node"));
if (engines.codex) jobs.push(join(root, "codex-cli"));

for (const dir of jobs) {
  const modules = join(dir, "node_modules");
  const exists = await lstat(modules).catch((err) => {
    if (err.code !== "ENOENT") throw err;
  });
  if (exists)
    throw Error(
      "Refusing to overwrite " + modules + ". Use a fresh deployment.",
    );
}

for (const dir of jobs) {
  const codex = dir === join(root, "codex-cli");
  const stage = await mkdtemp(join(dir, ".install-"));
  try {
    const read = async (file) =>
      JSON.parse(await readFile(join(dir, file), "utf8"));
    const pkg = await read("package.json");
    const lock = await read("package-lock.json");
    const locked = lock.packages[""];
    assert.deepEqual(pkg.dependencies, locked.dependencies);
    if (!codex) {
      // Only alter the temporary manifests. Preserve the exact versions,
      // integrity hashes, optional packages and overrides for selected SDKs.
      const selected = Object.fromEntries(
        engines.packages.map((name) => {
          assert.ok(
            Object.hasOwn(pkg.dependencies, name),
            "Unpinned package " + name,
          );
          return [name, pkg.dependencies[name]];
        }),
      );
      if (engines.claude && engines.dsh)
        assert.deepEqual(selected, pkg.dependencies);
      pkg.dependencies = locked.dependencies = selected;
      if (!(engines.claude && engines.dsh))
        lock.packages = selectedPackages(lock.packages);
    }
    await writeFile(join(stage, "package.json"), JSON.stringify(pkg));
    await writeFile(join(stage, "package-lock.json"), JSON.stringify(lock));
    const args = ["ci", "--no-audit", "--no-fund", "--include=optional"];
    if (codex) args.push("--ignore-scripts");
    execFileSync("npm", args, { cwd: stage, stdio: "inherit" });
    await rename(join(stage, "node_modules"), join(dir, "node_modules"));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

// npm 10 can install orphaned lock entries even after the root list shrinks.
// Walk the pinned v3 tree using the nearest available package, including
// optional platform binaries and peer dependencies. Never re-resolve versions.
function selectedPackages(packages) {
  const selected = new Set([""]);
  for (const path of selected) {
    const entry = packages[path];
    const deps = { ...entry.dependencies, ...entry.optionalDependencies, ...entry.peerDependencies };
    for (const name of Object.keys(deps)) {
      let parent = path;
      for (;;) {
        const candidate = (parent ? parent + "/" : "") + "node_modules/" + name;
        if (Object.hasOwn(packages, candidate)) {
          selected.add(candidate);
          break;
        }
        if (!parent) break;
        const index = parent.lastIndexOf("/node_modules/");
        parent = index < 0 ? "" : parent.slice(0, index);
      }
    }
  }
  return Object.fromEntries([...selected].map((path) => [path, packages[path]]));
}
