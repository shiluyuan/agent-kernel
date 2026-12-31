import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { createKernelClient } from "../bindings/node/dist/index.mjs";
import { root, schema, scope, setup, tool } from "./support/extensions.mjs";

for (const type of ["http", "sse"]) {
  test(`registered ${type} MCP refuses sensitive headers before persistence`, async (t) => {
    const x = await setup(t);
    const definition = {
      kind: "mcp",
      id: "receipts",
      description: "Receipt metadata",
      tools: [{ name: "lookup", description: "Lookup receipt", inputSchema: schema }],
      server: {
        type,
        url: "https://example.invalid/mcp",
        headers: { "X-Service": "receipt" },
      },
    };
    await x.add(definition);
    const path = join(x.dir, "registry.json");
    const previous = await readFile(path, "utf8");
    for (const name of ["authorization", "Proxy-Authorization", "X-API-Key", "COOKIE"]) {
      await assert.rejects(
        x.apply(2, {
          op: "put",
          definition: {
            ...definition,
            server: { ...definition.server, headers: { [name]: "private-marker" } },
          },
        }),
        (err) => err.kind === "invalid_operation" && !err.message.includes("private-marker"),
      );
    }
    assert.equal(await readFile(path, "utf8"), previous);
    const saved = await x.client.getExtension(scope, definition.id);
    assert.deepEqual(saved, { revision: 2, enabled: true, definition });
  });
}

test("ACP host relay exposes the same JSON object and text through a real MCP client", async (t) => {
  const x = await setup(t);
  await x.add(tool);
  const config = JSON.parse(await readFile(join(x.dir, "config.json"), "utf8"));
  config.backends["acp-v1"].args = [join(root, "test/fixtures/acp-structured-mcp.mjs")];
  const path = join(x.dir, "structured.json");
  await writeFile(path, JSON.stringify(config));
  const output = { summary: "进度", rows: [{ id: 41 }] };
  const events = [];
  let calls = 0;
  const client = await createKernelClient({
    binary: resolve(process.env.KERNEL_BIN ?? join(root, "target/debug/agent-kernel")),
    config: path,
    commitEvent: (event) => events.push(event),
    invokeTool(req) {
      calls++;
      assert.equal(req.tool, "lookup");
      return { status: "succeeded", output };
    },
  });
  t.after(() => client.close());
  await client.start(x.spec("acp-v1", [tool.id]));
  assert.equal((await client.completion).data.outcome, "succeeded");
  assert.equal(calls, 1);
  const response = JSON.parse(events.find((e) => e.type === "message.completed").data.text);
  assert.equal(response.isError, false);
  assert.deepEqual(response.structuredContent, output);
  assert.deepEqual(JSON.parse(response.content[0].text), output);
});
