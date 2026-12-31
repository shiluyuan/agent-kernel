import { test } from "node:test";
import { strict as assert } from "node:assert";
import { access } from "node:fs/promises";

const groups = [
  {
    root: "bindings/node",
    directory: "src/runtime",
    generatedDirectory: "dist/runtime",
    facades: [
      "runtime-binding",
      "runtime-connection",
      "runtime-manager",
      "runtime-pool",
      "runtime-profile",
      "runtime-route",
      "runtime-supervisor",
    ],
  },
  {
    root: "bindings/host",
    directory: "src/storage",
    generatedDirectory: "dist/storage",
    facades: [
      "store",
      "store-memories",
      "store-sql",
      "store-tools",
      "store-values",
      "store-workspace-directory",
      "store-workspace-index",
    ],
  },
  {
    root: "bridges/sdk-node",
    directory: "src/dsh",
    generatedDirectory: "dist/dsh",
    facades: [
      "dsh",
      "dsh-handoff",
      "dsh-host-plugin",
      "dsh-host",
      "dsh-mcp",
      "dsh-messages",
      "dsh-tools",
    ],
  },
];

async function exists(path) {
  await access(new URL("../" + path, import.meta.url));
}

test("migrated runtime groups publish only nested implementations", async () => {
  for (const { root, directory, generatedDirectory, facades } of groups) {
    await exists(`${root}/${directory}`);
    for (const name of facades) {
      await exists(`${root}/${directory}/${name}.mts`);
      await exists(`${root}/${generatedDirectory}/${name}.mjs`);
      await assert.rejects(access(new URL("../" + `${root}/src/${name}.mts`, import.meta.url)), { code: "ENOENT" });
      await assert.rejects(access(new URL("../" + `${root}/dist/${name}.mjs`, import.meta.url)), { code: "ENOENT" });
    }
  }
});
