// Prepare a standalone, relocatable worker directory for a desktop service.
// Build the local Rust binary first. Install dependencies only at setup time.
import { execFileSync } from "node:child_process";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
  lstat,
} from "node:fs/promises";
import { dirname, join, resolve, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chooseCli, nativeCodex } from "./local-cli.mjs";
import { verifyComponents, verifySdkPolicy } from "./component-versions.mjs";

const root = resolve(process.env.KERNEL_SOURCE_ROOT ?? fileURLToPath(new URL("../../..", import.meta.url)));
if (process.argv.length !== 3)
  throw Error("Usage: node target/ts-runtime/scripts/install-local.mjs NEW_DIRECTORY");
const target = resolve(process.argv[2]);
await lstat(target).then(
  () => {
    throw Error("Choose a new directory");
  },
  (err) => {
    if (err.code !== "ENOENT") throw err;
  },
);
await mkdir(dirname(target), { recursive: true });
const stage = await mkdtemp(join(dirname(target), ".kernel-"));
try {
  const binary = join(stage, "bin/agent-kernel");
  await mkdir(dirname(binary));
  await copyFile(
    process.env.KERNEL_BIN || join(root, "target/release/agent-kernel"),
    binary,
  );
  await verifyComponents(
    root,
    execFileSync(binary, ["--version"], { encoding: "utf8" }).trim(),
  );
  const sdk = join(stage, "bridges/sdk-node");
  const source = join(root, "bridges/sdk-node");
  await mkdir(sdk, { recursive: true });
  await cp(join(source, "dist"), join(sdk, "dist"), { recursive: true });
  for (const file of await readdir(source))
    if (/\.yml$|^package(-lock)?\.json$/.test(file))
      await copyFile(join(source, file), join(sdk, file));
  const read = async (file) => JSON.parse(await readFile(file, "utf8"));
  const hostBindings = resolve(
    process.env.KERNEL_HOST_DIR || join(root, "bindings/host"),
  );
  const pinnedHost = await read(join(root, "bindings/host/package.json"));
  const installedHost = await read(join(hostBindings, "package.json"));
  if (
    installedHost.name !== pinnedHost.name ||
    installedHost.version !== pinnedHost.version
  )
    throw Error("KERNEL_HOST_DIR must match the Kernel host package");
  const hostDir = join(stage, "bindings/host");
  await mkdir(hostDir, { recursive: true });
  await cp(join(hostBindings, "dist"), join(hostDir, "dist"), { recursive: true });
  await cp(join(hostBindings, "package.json"), join(hostDir, "package.json"));
  verifySdkPolicy(await import(pathToFileURL(join(hostDir, "dist/rust-policy.mjs")).href), { claude: true, dsh: true });
  const versions = (await read(join(sdk, "package.json"))).dependencies;
  const codexVersion = (
    await read(join(root, "bridges/codex-cli/package.json"))
  ).dependencies["@openai/codex"];
  const bundled = process.env.KERNEL_CLI_SOURCE === "bundled";
  if (!bundled && ![undefined, "auto"].includes(process.env.KERNEL_CLI_SOURCE))
    throw Error("Set KERNEL_CLI_SOURCE to auto or bundled");
  const host = bundled
    ? {}
    : {
        dsh: await chooseCli("dsh", versions["@deepseek-ai/dsh-sdk-client"]),
        claude: await chooseCli("claude", "2.1.348 (Claude Code)"),
        codex: await chooseCli("codex", "codex-cli " + codexVersion),
      };
  execFileSync(
    "npm",
    [
      "ci",
      "--prefer-offline",
      "--omit=dev",
      "--include=optional",
      "--no-audit",
      "--no-fund",
    ],
    {
      cwd: sdk,
      stdio: "inherit",
    },
  );
  await writeFile(
    join(sdk, "local-cli.json"),
    JSON.stringify({ selectable: true, dsh: host.dsh, claude: host.claude }),
  );
  const codex = join(stage, "bridges/codex-cli");
  let cli = host.codex;
  if (!cli) {
    await mkdir(codex);
    for (const file of ["package.json", "package-lock.json"])
      await copyFile(join(root, "bridges/codex-cli", file), join(codex, file));
    execFileSync(
      "npm",
      [
        "ci",
        "--prefer-offline",
        "--include=optional",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
      ],
      {
        cwd: codex,
        stdio: "inherit",
      },
    );
    const native = await nativeCodex(join(codex, "node_modules/.bin/codex"));
    cli = relative(join(stage, "bin"), native);
  }
  await symlink(cli, join(stage, "bin/codex"));
  const sources = {
    dsh: host.dsh ? "host" : "sdk",
    claude: host.claude ? "host" : "sdk",
    codex: host.codex ? "host" : "bundled",
  };
  await writeFile(join(stage, "cli-sources.json"), JSON.stringify(sources));
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        'import "./bridges/sdk-node/dist/dsh/dsh.mjs";',
        'import "./bridges/sdk-node/dist/claude.mjs";',
      ].join("\n"),
    ],
    { cwd: stage, stdio: "inherit" },
  );
  await rename(stage, target);
  console.log("Kernel CLI sources", sources);
} finally {
  await rm(stage, { recursive: true, force: true });
}
