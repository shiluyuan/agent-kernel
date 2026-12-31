import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { access } from "node:fs/promises";

const groups = [
  {
    root: "bindings/node",
    directory: "src/runtime",
    generatedDirectory: "runtime",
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
    generatedDirectory: "storage",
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
    generatedDirectory: "dsh",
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

test("migrated runtime groups keep implementations behind explicit facades", async () => {
  for (const { root, directory, generatedDirectory, facades } of groups) {
    await exists(`${root}/${directory}`);
    for (const name of facades) {
      const facadePath = `${root}/src/${name}.mts`;
      const target = `./${directory.slice(directory.indexOf("/") + 1)}/${name}.mjs`;
      const source = (await readFile(new URL("../" + facadePath, import.meta.url), "utf8")).trim();
      assert.equal(source, `export * from "${target}";`, `${facadePath} must stay a thin facade`);
      await exists(`${root}/${directory}/${name}.mts`);
      await exists(`${root}/${generatedDirectory}/${name}.mjs`);
    }
  }
});
