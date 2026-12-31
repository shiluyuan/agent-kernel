import { cp, mkdir, readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const files = [
  ["bindings/node/protocol.generated.mjs", "bindings/node/dist/protocol.generated.mjs"],
  ["bindings/node/managed/wire.generated.mjs", "bindings/node/dist/managed/wire.generated.mjs"],
  ["bindings/node/managed/wire.generated.d.mts", "bindings/node/dist/managed/wire.generated.d.mts"],
  ["bindings/host/contracts.generated.mjs", "bindings/host/dist/contracts.generated.mjs"],
  ["bindings/host/exchange.generated.mjs", "bindings/host/dist/exchange.generated.mjs"],
  ["bindings/host/runtime-binding.generated.mjs", "bindings/host/dist/runtime-binding.generated.mjs"],
  ["bindings/host/rust-policy.mjs", "bindings/host/dist/rust-policy.mjs"],
];

const check = process.argv.includes("--check");
for (const [sourceName, targetName] of files) {
  const source = join(root, "..", sourceName);
  const target = join(root, "..", targetName);
  const sourceBytes = await readFile(source);
  if (check) {
    const targetBytes = await readFile(target).catch(() => null);
    if (!targetBytes || !sourceBytes.equals(targetBytes)) {
      throw new Error(`stale generated runtime ${targetName}`);
    }
    continue;
  }
  await mkdir(dirname(target), { recursive: true });
  await cp(source, target);
}

async function listFiles(directory, prefix = "") {
  if (!existsSync(directory)) return [];
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = prefix ? join(prefix, entry.name) : entry.name;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await listFiles(path, relative));
    else files.push(relative);
  }
  return files.filter(file => file.endsWith(".mjs")).sort();
}

async function checkMirror(sourceName, targetName, rewrite) {
  const source = join(root, "..", sourceName);
  const target = join(root, "..", targetName);
  if (!existsSync(source)) return false;
  const sourceFiles = await listFiles(source);
  const targetFiles = await listFiles(target);
  if (sourceFiles.join("\n") !== targetFiles.join("\n"))
    throw new Error(`stale generated module layout ${targetName}`);
  for (const relative of sourceFiles) {
    const sourceText = await readFile(join(source, relative), "utf8");
    const targetText = await readFile(join(target, relative), "utf8");
    if (rewrite(sourceText, relative) !== targetText)
      throw new Error(`stale generated module ${join(targetName, relative)}`);
  }
  return true;
}

if (check) {
  // `npm run check` builds first, so compare the public grouped files with the
  // compiler output whenever it exists. A source-only checkout still gets a
  // useful check from the required-file list below without needing dist/.
  await checkMirror(
    "bindings/node/dist/runtime",
    "bindings/node/runtime",
    text => text.replaceAll("../../protocol.generated.mjs", "../protocol.generated.mjs"),
  );
  await checkMirror(
    "bindings/host/dist/storage",
    "bindings/host/storage",
    text => text.replaceAll("../../contracts.generated.mjs", "../contracts.generated.mjs"),
  );
  const required = [
    "bindings/node/runtime/runtime-binding.mjs",
    "bindings/node/runtime/runtime-connection.mjs",
    "bindings/node/runtime/runtime-manager.mjs",
    "bindings/node/runtime/runtime-pool.mjs",
    "bindings/node/runtime/runtime-profile.mjs",
    "bindings/node/runtime/runtime-route.mjs",
    "bindings/node/runtime/runtime-supervisor.mjs",
    "bindings/host/storage/store-memories.mjs",
    "bindings/host/storage/store-sql.mjs",
    "bindings/host/storage/store-tools.mjs",
    "bindings/host/storage/store-values.mjs",
    "bindings/host/storage/store-workspace-directory.mjs",
    "bindings/host/storage/store-workspace-index.mjs",
    "bindings/host/storage/store.mjs",
    "bridges/sdk-node/dsh/dsh-endpoint.yml",
    "bridges/sdk-node/dsh/dsh-host.yml",
    "bridges/sdk-node/dsh/dsh-policy.yml",
    "bridges/sdk-node/dsh/dsh-prompt.yml",
    "bridges/sdk-node/dsh/dsh-questions.yml",
    "bridges/sdk-node/dsh/dsh-responses.yml",
    "bridges/sdk-node/dsh/dsh-handoff.mjs",
    "bridges/sdk-node/dsh/dsh-host-plugin.mjs",
    "bridges/sdk-node/dsh/dsh-host.mjs",
    "bridges/sdk-node/dsh/dsh-mcp.mjs",
    "bridges/sdk-node/dsh/dsh-messages.mjs",
    "bridges/sdk-node/dsh/dsh-tools.mjs",
    "bridges/sdk-node/dsh/dsh.mjs",
  ];
  for (const path of required) {
    if (!existsSync(join(root, "..", path))) throw new Error(`missing generated module ${path}`);
  }
}
