import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// This module is executed from target/ts-runtime/scripts after compilation.
// Walk back through `scripts` and `target/ts-runtime` to the repository root.
const root = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const out = join(root, "target", "ts-runtime");

function linkPackage(name: string) {
  const destination = join(out, name);
  try {
    if (lstatSync(destination).isSymbolicLink()) unlinkSync(destination);
    else rmSync(destination, { recursive: true, force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  mkdirSync(join(destination, ".."), { recursive: true });
  symlinkSync(relative(join(destination, ".."), join(root, name)), destination, "dir");
}

// Most compiled tests and examples import the already-built package dist trees.
// Keep their package metadata and generated artifacts available below the
// isolated runtime directory without copying hand-written sources back into it.
// The Rust tree is linked below after extracting the one compiled interoperability
// fixture. This avoids letting the link hide TypeScript output under crates/.
const compiledLegacyFixture = join(
  out,
  "crates/agent-kernel-host/tests/fixtures/legacy-roundtrip.mjs",
);
const rustFixtureDir = join(out, "rust-fixtures");
if (existsSync(compiledLegacyFixture)) {
  mkdirSync(rustFixtureDir, { recursive: true });
  cpSync(compiledLegacyFixture, join(rustFixtureDir, "legacy-roundtrip.mjs"));
  const map = compiledLegacyFixture + ".map";
  if (existsSync(map)) cpSync(map, join(rustFixtureDir, "legacy-roundtrip.mjs.map"));
}
for (const name of ["bindings/node", "bindings/host", "bindings/python", "bridges/sdk-node", "crates", "docs", "target"]) linkPackage(name);

// The gateway test itself is compiled into target/ts-runtime/bindings/gateway.
// Stage only the package assets it needs, leaving the generated test beside them.
const gateway = join(out, "bindings", "gateway");
mkdirSync(gateway, { recursive: true });
for (const name of ["dist", "package.json", "README.md", "LICENSE", "index.d.ts", "levels.d.ts", "gateway.wasm"]) {
  const source = join(root, "bindings", "gateway", name);
  const destination = join(gateway, name);
  if (!existsSync(source)) continue;
  rmSync(destination, { recursive: true, force: true });
  if (name === "dist") symlinkSync(relative(gateway, source), destination, "dir");
  else cpSync(source, destination);
}

function copyStatic(source: string, destination: string) {
  if (!existsSync(source)) return;
  mkdirSync(destination, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isDirectory()) copyStatic(from, to);
    else if (!/\.(?:m?ts|[cm]?js|map)$/i.test(entry.name)) cpSync(from, to);
  }
}

// YAML, JSON, markdown, Python adapters and other fixture assets are not emitted by tsc.
// Keep the test-only protocol adapter beside the compiled tests so live Claude/Luna
// acceptance runs remain executable from the isolated target tree.
for (const name of ["examples", "test/fixtures", "test/support"]) {
  copyStatic(join(root, name), join(out, name));
}
if (!existsSync(join(out, "test", "support", "live-messages.py"))) {
  throw new Error("missing staged live Messages adapter");
}
