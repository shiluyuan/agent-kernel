// Verify the installed Linux distribution without using a login or contacting a model.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const sdk = join(root, "bridges/sdk-node");
const codex = join(root, "bridges/codex-cli");
const modules = join(sdk, "node_modules");
const pkg = async (dir) =>
  JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
const home = await mkdtemp(join(tmpdir(), "kernel-engine-check-"));
function version(file) {
  return execFileSync(file, ["--version"], {
    cwd: home,
    timeout: 15000,
    encoding: "utf8",
    env: {
      HOME: home,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      PATH: dirname(process.execPath) + ":/usr/bin:/bin",
    },
  }).trim();
}
try {
  const manifest = await pkg(sdk);
  const versions = {};
  if (
    process.argv.length > 2 &&
    !(process.argv.length === 3 && process.argv[2] === "--sdk-only")
  )
    throw Error("Usage: node scripts/verify-engines.mjs [--sdk-only]");
  const binary = resolve(
    process.env.KERNEL_BIN ?? join(root, "bin/agent-kernel"),
  );
  versions.worker = version(binary);
  assert.equal(
    versions.worker,
    "agent-kernel " + (await pkg(join(root, "bindings/node"))).version,
  );
  for (const name of [
    "@anthropic-ai/claude-agent-sdk",
    "@deepseek-ai/dsh-sdk-client",
  ]) {
    versions[name] = (await pkg(join(modules, name))).version;
    assert.equal(versions[name], manifest.dependencies[name]);
  }
  versions.dsh = version(join(modules, ".bin/dsh"));
  assert.equal(versions.dsh, versions["@deepseek-ai/dsh-sdk-client"]);
  const libc = process.report.getReport().header.glibcVersionRuntime
    ? ""
    : "-musl";
  const native = join(
    modules,
    "@anthropic-ai/claude-agent-sdk-linux-" + process.arch + libc,
  );
  const claude = versions["@anthropic-ai/claude-agent-sdk"];
  assert.equal((await pkg(native)).version, claude);
  versions.claude = version(join(native, "claude"));
  assert.equal(versions.claude, "2.1.348 (Claude Code)");
  if (!process.argv.includes("--sdk-only")) {
    const cli = resolve(
      process.env.KERNEL_CODEX_BIN ?? join(codex, "node_modules/.bin/codex"),
    );
    versions.codex = version(cli);
    assert.equal(
      versions.codex,
      "codex-cli " + (await pkg(codex)).dependencies["@openai/codex"],
    );
  }
  console.log(JSON.stringify(versions));
} finally {
  await rm(home, { recursive: true, force: true });
}
