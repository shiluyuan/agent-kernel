import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

async function readJson(path) {
  return JSON.parse(await readFile(join(root, path), "utf8"));
}

test("runtime-to-ui v1 maps every Kernel event explicitly", async () => {
  const runtime = await readJson("docs/contracts/runtime-event.schema.json");
  const mapping = await readJson("docs/contracts/runtime-to-ui.v1.json");
  assert.equal(mapping.version, 1);
  assert.equal(mapping.source, runtime.$id);
  assert.equal(mapping.target, "urn:shiluyuan:agent-ui-kit:event:1");
  const sourceTypes = runtime.properties.type.enum;
  for (const type of sourceTypes) {
    const projection = mapping.mapping[type];
    assert.ok(projection, `missing runtime-to-ui mapping for ${type}`);
    assert.ok(["project", "host-only", "drop"].includes(projection.mode));
    assert.ok(Array.isArray(projection.targetTypes));
    if (projection.mode === "project") assert.ok(projection.targetTypes.length > 0);
  }
  assert.deepEqual(
    Object.keys(mapping.mapping).sort(),
    [...sourceTypes].sort(),
    "mapping must not silently add an event outside runtime-event.v1",
  );
});
