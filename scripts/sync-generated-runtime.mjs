import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const check = process.argv.includes("--check");
const required = [
  "bindings/node/dist/protocol.generated.mjs",
  "bindings/node/dist/managed/wire.generated.mjs",
  "bindings/node/dist/managed/wire.generated.d.mts",
  "bindings/host/dist/contracts.generated.mjs",
  "bindings/host/dist/exchange.generated.mjs",
  "bindings/host/dist/runtime-binding.generated.mjs",
  "bindings/host/dist/rust-policy.mjs",
  "bindings/gateway/dist/exchange.mjs",
  "bindings/gateway/dist/levels.mjs",
  "bindings/gateway/dist/index.mjs",
  "bindings/node/dist/runtime/runtime-binding.mjs",
  "bindings/node/dist/runtime/runtime-connection.mjs",
  "bindings/node/dist/runtime/runtime-manager.mjs",
  "bindings/node/dist/runtime/runtime-pool.mjs",
  "bindings/node/dist/runtime/runtime-profile.mjs",
  "bindings/node/dist/runtime/runtime-route.mjs",
  "bindings/node/dist/runtime/runtime-supervisor.mjs",
  "bindings/host/dist/storage/store-memories.mjs",
  "bindings/host/dist/storage/store-sql.mjs",
  "bindings/host/dist/storage/store-tools.mjs",
  "bindings/host/dist/storage/store-values.mjs",
  "bindings/host/dist/storage/store-workspace-directory.mjs",
  "bindings/host/dist/storage/store-workspace-index.mjs",
  "bindings/host/dist/storage/store.mjs",
  "bridges/sdk-node/dist/dsh/dsh-handoff.mjs",
  "bridges/sdk-node/dist/dsh/dsh-host-plugin.mjs",
  "bridges/sdk-node/dist/dsh/dsh-host.mjs",
  "bridges/sdk-node/dist/dsh/dsh-mcp.mjs",
  "bridges/sdk-node/dist/dsh/dsh-messages.mjs",
  "bridges/sdk-node/dist/dsh/dsh-tools.mjs",
  "bridges/sdk-node/dist/dsh/dsh.mjs",
];
for (const path of required) {
  if (!existsSync(join(root, "..", path))) throw new Error(`missing generated module ${path}`);
}
if (check) console.log(`generated dist runtime is complete (${required.length} files)`);
