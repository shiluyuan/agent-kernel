import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifyComponents } from "../scripts/component-versions.mjs";

const worker = "agent-kernel 1.2.3";
const client = {
  name: "@shiluyuan/agent-kernel-client",
  version: "2.0.0-rc.1",
};
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "kernel versions "));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "bindings/node"), { recursive: true });
  await mkdir(join(root, "scripts"));
  const file = join(root, "bindings/node/package.json");
  await writeFile(file, JSON.stringify(client));
  return { root, file };
}

test("source checks Cargo package and host client independently", async (t) => {
  const { root, file } = await fixture(t);
  const cargo = join(root, "Cargo.toml");
  await writeFile(
    cargo,
    '[package]\nrust-version = "1.88"\nversion = "1.2.3"\n',
  );
  assert.deepEqual(await verifyComponents(root, worker), {
    worker,
    client: client.version,
  });
  await assert.rejects(
    verifyComponents(root, "agent-kernel " + client.version),
    /1\.2\.3/,
  );
  await writeFile(
    cargo,
    '[package]\nrust-version = "1.88"\n[dependencies.tool]\nversion = "1.2.3"\n',
  );
  await assert.rejects(verifyComponents(root, worker), /Missing .*version/);
  await writeFile(file, JSON.stringify({ ...client, name: "another-client" }));
  await assert.rejects(verifyComponents(root, worker), /another-client/);
});

test("unpacked distribution rejects missing pins and component substitutions", async (t) => {
  const { root, file } = await fixture(t);
  await assert.rejects(verifyComponents(root, worker), /components.json/);
  await writeFile(
    join(root, "scripts/components.json"),
    JSON.stringify({
      worker: "1.2.3",
      clientManifestSha256: createHash("sha256")
        .update(JSON.stringify(client))
        .digest("hex"),
    }),
  );
  assert.deepEqual(await verifyComponents(root, worker), {
    worker,
    client: client.version,
  });
  await assert.rejects(verifyComponents(root, "agent-kernel 1.2.4"), /1\.2\.3/);
  await writeFile(file, JSON.stringify({ ...client, version: "1.2.3" }));
  await assert.rejects(verifyComponents(root, worker), /Node client manifest/);
});
