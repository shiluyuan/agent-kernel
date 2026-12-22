// Check the actual release archives against the checkout and their checksum list.
// Run from the repository root with Node.js 24 and tar.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const dest = process.argv[2];
assert(dest, "Usage: node scripts/check-release.mjs <asset-directory>");
const names = ["@shiluyuan/agent-kernel-client", "@shiluyuan/agent-host"];
const packages = ["bindings/node", "bindings/host"].map((dir) =>
  JSON.parse(readFileSync(join(dir, "package.json"), "utf8")),
);
assert.equal(packages[1].peerDependencies[names[0]], packages[0].version);
const expected = [];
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
    i === 0 ? "runtime-pool.mjs" : "native-resume.mjs",
  ]) {
    assert(files.has("package/" + entry.replace(/^\.\//, "")), "Missing " + entry);
  }
  const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
  expected.push(digest + "  " + file);
  console.log(name, version, digest);
}
assert.deepEqual(
  readdirSync(dest).filter((file) => file.endsWith(".tgz")).sort(),
  expected.map((line) => line.slice(66)).sort(),
);
// Stable releases pair the Worker and the SDK archives. The CI candidate
// initially lists the SDKs in SHA256SUMS and the worker in its own sidecar.
// Publication appends the same worker digest to the shared list.
const { version } = packages[0];
const checksums = readFileSync(join(dest, "SHA256SUMS"), "utf8").trimEnd().split("\n");
if (!version.includes("-rc.") || readdirSync(dest).includes(
  "agent-kernel-" + version + "-linux-x86_64.tar.gz",
)) {
  const prefix = "agent-kernel-" + version + "-linux-x86_64";
  const worker = prefix + ".tar.gz";
  const path = join(dest, worker);
  const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
  const line = digest + "  " + worker;
  assert.equal(readFileSync(path + ".sha256", "utf8").trimEnd(), line);
  if (checksums.some((entry) => entry.endsWith("  " + worker))) expected.push(line);
  const read = (file) => JSON.parse(
    execFileSync("tar", ["-xOzf", path, prefix + "/" + file], { encoding: "utf8" }),
  );
  assert.equal(read("scripts/components.json").worker, version);
  assert.deepEqual(read("bindings/node/package.json"), packages[0]);
  assert.deepEqual(read("bindings/host/package.json"), packages[1]);
  console.log("Linux worker", version, digest);
}
assert.deepEqual(checksums.sort(), expected.sort());
