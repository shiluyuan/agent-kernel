import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  cp,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { selectEngines } from "../scripts/engine-selection.mjs";

const root = resolve(import.meta.dirname, "..");
const sdk = join(root, "bridges/sdk-node");
const sdkBuild = join(sdk, "dist");
const hostBuild = join(root, "bindings/host/dist");

test("engine selection partitions the pinned SDK roots and preserves full installs", async () => {
  const pkg = JSON.parse(await readFile(join(sdk, "package.json")));
  const selected = (engine) => selectEngines(["--engine", engine]);
  const claude = selected("claude");
  const dsh = selected("dsh");
  assert.deepEqual(claude.packages, ["@anthropic-ai/claude-agent-sdk"]);
  assert.ok(dsh.packages.every((name) => !name.startsWith("@anthropic-ai/")));
  assert.deepEqual(
    [...claude.packages, ...dsh.packages].sort(),
    Object.keys(pkg.dependencies).sort(),
  );
  assert.deepEqual(selected("codex").packages, []);
  assert.deepEqual(selectEngines([]), selected("all"));
  assert.deepEqual(selectEngines(["--sdk-only"]), {
    ...selected("all"),
    codex: false,
  });
  for (const args of [
    ["claude"],
    ["--engine"],
    ["--engine", "other"],
    ["--sdk-only", "--engine", "claude"],
  ]) {
    assert.throws(() => selectEngines(args));
  }
});

async function isolated(t) {
  const dir = await mkdtemp(join(tmpdir(), "engine isolation "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("offline npm ci installs only the selected roots and never overwrites a tree", async (t) => {
  const dir = await isolated(t);
  const target = join(dir, "bridges/sdk-node");
  await mkdir(target, { recursive: true });
  await mkdir(join(dir, "scripts"));
  for (const name of ["install-engines.mjs", "engine-selection.mjs"])
    await copyFile(join(root, "scripts", name), join(dir, "scripts", name));
  // Local packages exercise npm's actual lockfile resolution without the
  // vendor downloads or a pre-existing global cache.
  const source = join(dir, "package");
  await mkdir(source);
  const dependencies = {};
  const packages = { "": { dependencies } };
  for (const [i, name] of selectEngines([]).packages.entries()) {
    const tar = join(dir, i + ".tgz");
    const version = "1.0.0";
    await writeFile(
      join(source, "package.json"),
      JSON.stringify({ name, version }),
    );
    execFileSync("tar", ["-czf", tar, "package"], { cwd: dir });
    const resolved = "file:" + tar;
    dependencies[name] = resolved;
    packages["node_modules/" + name] = { version, resolved };
  }
  const manifest = JSON.stringify({ dependencies });
  const lock = JSON.stringify({ lockfileVersion: 3, packages });
  await writeFile(join(target, "package.json"), manifest);
  await writeFile(join(target, "package-lock.json"), lock);
  const install = () =>
    spawnSync(
      process.execPath,
      ["scripts/install-engines.mjs", "--engine", "claude"],
      {
        cwd: dir,
        env: { HOME: dir, PATH: process.env.PATH, npm_config_offline: "true" },
        encoding: "utf8",
        timeout: 15000,
      },
    );
  const first = install();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(await readFile(join(target, "package.json"), "utf8"), manifest);
  assert.equal(await readFile(join(target, "package-lock.json"), "utf8"), lock);
  const installed = (name) =>
    readFile(join(target, "node_modules", name, "package.json"), "utf8");
  assert.ok(await installed("@anthropic-ai/claude-agent-sdk"));
  for (const name of selectEngines(["--engine", "dsh"]).packages)
    await assert.rejects(installed(name), { code: "ENOENT" });
  const retry = install();
  assert.notEqual(retry.status, 0);
  assert.match(retry.stderr, /Refusing to overwrite/);
});

// No node_modules, no other adapter, no DSH lock/host, no pool in single
// mode. Only the selected vendor import is supplied by its SDK fixture.
for (const [backend, pooled] of [
  ["claude", false],
  ["claude", true],
  ["dsh", false],
]) {
  test(
    backend + (pooled ? " pooled" : " single") + " starts in isolation",
    async (t) => {
      const deployment = await isolated(t);
      const dir = join(deployment, "bridges/sdk-node");
      const host = join(deployment, "bindings/host/dist");
      const build = join(dir, "dist");
      await mkdir(dir, { recursive: true });
      await mkdir(host, { recursive: true });
      await mkdir(build, { recursive: true });
      // Install only the selected adapter and the shared decision runtime.
      // No sibling SDK, callback server, package resolver or source tree.
      for (const file of ["rust-policy.mjs", "kernel-policy.wasm"])
        await copyFile(join(hostBuild, file), join(host, file));
      const files = ["bridge.mjs", "bridge-channel.mjs", "local-cli.mjs"];
      if (backend === "claude") files.push("claude.mjs");
      if (pooled) files.push("pool.mjs");
      for (const name of files)
        await copyFile(join(sdkBuild, name), join(build, name));
      if (backend === "dsh")
        await cp(join(sdkBuild, "dsh"), join(build, "dsh"), { recursive: true });
      const fixture = join(
        import.meta.dirname,
        "fixtures",
        backend + "-projection.mjs",
      );
      const child = spawn(
        process.execPath,
        ["--import", fixture, "dist/bridge.mjs"],
        {
          cwd: dir,
          env: pooled ? { AGENT_KERNEL_RUNTIME_POOL: "1" } : {},
          timeout: 8000,
        },
      );
      const done = once(child, "close");
      t.after(() => child.kill());
      const lines = createInterface({ input: child.stdout });
      const frame = {
        op: "prepare",
        version: 1,
        backend,
        cwd: dir,
        capabilities: [],
        tools: [],
        claudeProjection: 1,
        dshProjection: 1,
        toolProjection: 1,
      };
      child.stdin.write(
        JSON.stringify(pooled ? { channel: "a", frame } : frame) + "\n",
      );
      const { value } = await lines[Symbol.asyncIterator]().next();
      child.stdin.end();
      assert.equal((await done)[0], 0);
      const packet = JSON.parse(value);
      assert.equal((pooled ? packet.frame : packet).op, "ready");
    },
  );
}
