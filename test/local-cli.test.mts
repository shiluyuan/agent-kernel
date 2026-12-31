import assert from "node:assert/strict";
import test from "node:test";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chooseCli, nativeCodex } from "../scripts/local-cli.mjs";

async function fixture(t) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "kernel-discovery-")),
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("CLI discovery checks only --version with an isolated environment", async (t) => {
  const root = await fixture(t);
  const cli = join(root, "claude");
  await writeFile(
    cli,
    `#!/bin/sh
[ "$#" = 1 ] && [ "$1" = "--version" ] || exit 1
[ "$HOME" -ef "$PWD" ] && [ "$HOME" = "$CLAUDE_CONFIG_DIR" ] || exit 2
[ -z "$ANTHROPIC_AUTH_TOKEN" ] && [ -z "$CODEX_HOME" ] || exit 3
echo compatible
`,
    { mode: 0o700 },
  );
  const env = {
    PATH: root,
    ANTHROPIC_AUTH_TOKEN: "placeholder",
    CODEX_HOME: root,
  };
  assert.equal(await chooseCli("claude", "compatible", env), cli);
  assert.equal(await chooseCli("claude", "other", env), undefined);
  assert.equal(await chooseCli("codex", "other", env), undefined);
  await assert.rejects(
    chooseCli("claude", "other", { KERNEL_CLAUDE_BIN: cli }),
    /incompatible/,
  );
  await assert.rejects(
    chooseCli("claude", "compatible", { KERNEL_CLAUDE_BIN: "./claude" }),
    /absolute/,
  );
});

test("DSH requires a JS entry point, not a desktop launcher", async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, "dsh"), "#!/bin/sh\necho compatible\n", {
    mode: 0o700,
  });
  assert.equal(await chooseCli("dsh", "compatible", { PATH: root }), undefined);
  const entry = join(root, "cli.mjs");
  await writeFile(entry, '#!/usr/bin/env node\nconsole.log("compatible");\n', {
    mode: 0o700,
  });
  assert.equal(
    await chooseCli("dsh", "compatible", { KERNEL_DSH_BIN: entry }),
    entry,
  );
});

test("Codex resolves npm launchers to the platform executable", async (t) => {
  const root = await fixture(t);
  const dir = join(root, "@openai", "codex", "bin");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "codex.js"), "");
  const launcher = join(root, "codex");
  await symlink(join(dir, "codex.js"), launcher);
  await assert.rejects(nativeCodex(launcher), /Missing native/);
  const triple =
    (process.arch === "arm64" ? "aarch64" : "x86_64") +
    (process.platform === "darwin" ? "-apple-darwin" : "-unknown-linux-musl");
  for (const parent of [root, join(root, "@openai/codex/node_modules")]) {
    const bin = join(
      parent,
      "@openai",
      "codex-" + process.platform + "-" + process.arch,
      "vendor",
      triple,
      "bin",
    );
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "codex"), "");
    assert.equal(await nativeCodex(launcher), join(bin, "codex"));
  }
});
