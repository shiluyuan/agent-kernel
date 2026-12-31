import { checkPolicy, pairedPolicies, policyLayout } from "./policy-layout.mjs";
// Check the actual release archives against the checkout and their checksum list.
// Run from the repository root with Node.js 24 and tar.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";

const [dest, flag, ...extra] = process.argv.slice(2);
const published = flag === "--published";
assert(
  dest && (flag === undefined || published) && !extra.length,
  "Usage: node target/ts-runtime/scripts/check-release.mjs <asset-directory> [--published]",
);
const assets = readdirSync(dest);
const names = ["@shiluyuan/agent-kernel-client", "@shiluyuan/agent-host"];
const directories = ["bindings/node", "bindings/host"];
const packages = directories.map((dir) =>
  JSON.parse(readFileSync(join(dir, "package.json"), "utf8")),
);
assert.equal(packages[1].peerDependencies[names[0]], packages[0].version);
// A client-only RC can keep a previously released worker. For a joint RC,
// decide from the source versions, never from which files happened to arrive.
const { version } = packages[0];
const section = readFileSync("Cargo.toml", "utf8")
  .split(/^\[package\]\s*$/m)[1]?.split(/^\[/m)[0];
const workerVersion = section?.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
assert.ok(workerVersion, "Missing [package] version in Cargo.toml");
const joint = workerVersion === version;
assert(joint || version.includes("-rc."), "Stable worker and client versions must match");
const expected = [];
const policies = [];
const relativeImport = /(?:from\s+|import\s*(?:\(\s*)?)["'](\.[^"']+)["']/g;
const resolveArchiveImport = (module, specifier, files) => {
  const base = posix.normalize(posix.join(posix.dirname(module), specifier));
  const candidates = [base];
  if (!/\.[a-z0-9]+$/i.test(base)) candidates.push(base + ".mjs", base + ".json", base + "/index.mjs");
  return candidates.find((candidate) => files.has("package/" + candidate));
};
const assertImportClosure = (path, files) => {
  for (const entry of files) {
    if (!entry.startsWith("package/") || !entry.endsWith(".mjs")) continue;
    const source = execFileSync("tar", ["-xOzf", path, entry], { encoding: "utf8" });
    for (const match of source.matchAll(relativeImport)) {
      const target = resolveArchiveImport(entry.slice("package/".length), match[1], files);
      assert(target, `Missing relative import ${match[1]} from ${entry}`);
    }
  }
};
for (const [i, manifest] of packages.entries()) {
  const { name, version } = manifest;
  assert.equal(name, names[i]);
  assert.match(version, /^\d+\.\d+\.\d+(?:-rc\.\d+)?$/);
  assert.equal(version.includes("-rc."), packages[0].version.includes("-rc."));
  const file = name.slice(1).replace("/", "-") + "-" + version + ".tgz";
  const path = join(dest, file);
  const extract = (entry) =>
    execFileSync("tar", ["-xOzf", path, "package/" + entry], { encoding: "utf8" });
  const packed = JSON.parse(extract("package.json"));
  assert.equal(packed.name, name);
  assert.equal(packed.version, version);
  assert.deepEqual(packed.peerDependencies, manifest.peerDependencies);
  assert.deepEqual(packed.exports, manifest.exports);
  assert.equal(packed.license, "MIT");
  assert(extract("LICENSE").includes("Permission is hereby granted"));
  const files = new Set(
    execFileSync("tar", ["-tzf", path], { encoding: "utf8" }).trim().split("\n"),
  );
  for (const entry of [
    ...Object.values(packed.exports).flatMap((value) =>
      typeof value === "string" ? [value] : Object.values(value),
    ),
    ...Object.values(packed.bin ?? {}),
  ]) {
    assert(files.has("package/" + entry.replace(/^\.\//, "")), "Missing " + entry);
  }
  // Verify every relative runtime import against the actual npm archive. This
  // catches generated module directories that are present in the source tree
  // but missing from a package or Linux staging directory. Build helpers are
  // intentionally ignored when npm does not include them in the archive.
  assertImportClosure(path, files);
  const binding = directories[i].split("/").at(-1);
  const bundled = new Map();
  for (const feature of Object.keys(policyLayout[binding])) {
    const file = feature + "-policy.wasm";
    const bytes = execFileSync("tar", ["-xOzf", path, "package/dist/" + file], { maxBuffer: 16 << 20 });
    const wasm = new WebAssembly.Module(bytes);
    assert.deepEqual(WebAssembly.Module.imports(wasm), []);
    checkPolicy(binding, feature, new WebAssembly.Instance(wasm).exports);
    bundled.set(file, bytes);
  }
  policies.push(bundled);
  const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
  expected.push(digest + "  " + file);
  console.log(name, version, digest);
}
assert.ok(
  pairedPolicies(policies[0].get("kernel-policy.wasm"), policies[1].get("kernel-policy.wasm")),
  "Client and Host must contain a matching Rust policy pair",
);
assert.deepEqual(
  assets.filter((file) => file.endsWith(".tgz")).sort(),
  expected.map((line) => line.slice(66)).sort(),
);
// Candidates can list the worker digest only in its sidecar. Published
// releases must also include it in the shared checksum list.
const checksums = readFileSync(join(dest, "SHA256SUMS"), "utf8").trimEnd().split("\n");
const prefix = "agent-kernel-" + version + "-linux-x86_64";
const worker = prefix + ".tar.gz";
if (joint || published) {
  assert.deepEqual(
    assets.filter((file) => /\.tar\.gz(?:\.sha256)?$/.test(file)).sort(),
    joint ? [worker, worker + ".sha256"] : [],
  );
}
if (joint) {
  const path = join(dest, worker);
  const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
  const line = digest + "  " + worker;
  assert.equal(readFileSync(path + ".sha256", "utf8").trimEnd(), line);
  if (published || checksums.some((entry) => entry.endsWith("  " + worker))) expected.push(line);
  const read = (file) => JSON.parse(
    execFileSync("tar", ["-xOzf", path, prefix + "/" + file], { encoding: "utf8" }),
  );
  // The Node runtime-supervisor facade starts this Rust Host from the release
  // archive. Keep the binary in the archive contract so a source-tree-only
  // supervisor cannot accidentally ship as a broken release.
  const archiveEntries = new Set(
    execFileSync("tar", ["-tzf", path], { encoding: "utf8" }).trim().split("\n"),
  );
  assert(
    archiveEntries.has(prefix + "/bin/agent-kernel-host"),
    "Missing Rust runtime supervisor host",
  );
  for (const entry of [
    "bindings/node/dist/runtime/runtime-connection.mjs",
    "bindings/node/dist/runtime/runtime-pool.mjs",
    "bindings/node/dist/runtime/runtime-supervisor.mjs",
    "bindings/host/dist/storage/store.mjs",
    "bindings/host/dist/storage/store-sql.mjs",
  ]) {
    assert(archiveEntries.has(prefix + "/" + entry), "Missing " + entry);
  }
  assert.equal(read("scripts/components.json").worker, version);
  assert.deepEqual(read("bindings/node/package.json"), packages[0]);
  assert.deepEqual(read("bindings/host/package.json"), packages[1]);
  for (const [i, dir] of directories.entries()) {
    for (const [file, expectedBytes] of policies[i]) {
      const asset = prefix + "/" + dir + "/dist/" + file;
      const bytes = execFileSync("tar", ["-xOzf", path, asset], { maxBuffer: 16 << 20 });
      assert.ok(bytes.equals(expectedBytes), "Mismatched " + asset);
    }
  }
  console.log("Linux worker", version, digest);
}
assert.deepEqual(checksums.sort(), expected.sort());
