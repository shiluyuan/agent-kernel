// Verify the installed Linux distribution without using a login or contacting a model.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { selectEngines } from "./engine-selection.mjs";
import { verifyComponents, verifySdkPolicy } from "./component-versions.mjs";

const root = resolve(process.env.KERNEL_SOURCE_ROOT ?? fileURLToPath(new URL("../../..", import.meta.url)));
const sdk = join(root, "bridges/sdk-node");
const codex = join(root, "bridges/codex-cli");
const modules = join(sdk, "node_modules");
const pkg = async (dir) =>
  JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
const home = await mkdtemp(join(tmpdir(), "kernel-engine-check-"));
function claudeNativePackage() {
  const arch = process.arch;
  if (process.platform === "darwin")
    return `@anthropic-ai/claude-agent-sdk-darwin-${arch}`;
  if (process.platform === "win32")
    return `@anthropic-ai/claude-agent-sdk-win32-${arch}`;
  if (process.platform === "linux") {
    const report = process.report.getReport() as unknown as { header: { glibcVersionRuntime?: string } };
    const header = report.header;
    const libc = header.glibcVersionRuntime
      ? ""
      : "-musl";
    return `@anthropic-ai/claude-agent-sdk-linux-${arch}${libc}`;
  }
  throw Error(`Unsupported Claude platform: ${process.platform}-${arch}`);
}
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
  const engines = selectEngines(process.argv.slice(2));
  const binary = resolve(
    process.env.KERNEL_BIN ?? join(root, "bin/agent-kernel"),
  );
  const versions: Record<string, string> = await verifyComponents(root, version(binary));
  if (engines.packages.length) {
    verifySdkPolicy(await import(join(root, "bindings/host/dist/rust-policy.mjs")), engines);
    const manifest = await pkg(sdk);
    for (const name of engines.packages) {
      versions[name] = (await pkg(join(modules, name))).version;
      assert.equal(versions[name], manifest.dependencies[name]);
    }
  }
  if (engines.dsh) {
    await import("../bridges/sdk-node/dist/dsh/dsh.mjs");
    await import("../bridges/sdk-node/dist/dsh/dsh-host.mjs");
    await import("../bridges/sdk-node/dist/dsh/dsh-mcp.mjs");
    // The native flock addon is lazy. Resolve it against a disposable home
    // so a missing platform package fails here, before a real session resumes.
    const { createHandoff } = await import("../bridges/sdk-node/dist/dsh/dsh-handoff.mjs");
    const handoff = await createHandoff(home);
    try {
      await handoff.acquire("engine-check");
    } finally {
      await handoff.close();
    }
    versions.dsh = version(join(modules, ".bin/dsh"));
    assert.equal(versions.dsh, versions["@deepseek-ai/dsh-sdk-client"]);
  }
  if (engines.claude) {
    await import("../bridges/sdk-node/dist/claude.mjs");
    const native = join(modules, claudeNativePackage());
    const claude = versions["@anthropic-ai/claude-agent-sdk"];
    assert.equal((await pkg(native)).version, claude);
    versions.claude = version(join(native, "claude"));
    assert.equal(versions.claude, "2.1.348 (Claude Code)");
  }
  if (engines.codex) {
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
