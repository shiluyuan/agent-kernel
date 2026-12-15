import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

async function call(host, tool) {
  host.bind("session");
  const { AGENT_KERNEL_DSH_PORT: port, AGENT_KERNEL_DSH_TOKEN: token } =
    host.env;
  const response = await fetch(`http://127.0.0.1:${port}/call`, {
    method: "POST",
    headers: { authorization: "Bearer " + token },
    body: JSON.stringify({ callId: "id", tool, input: { word: "hello" } }),
  });
  assert.equal(response.status, 200);
  return response.json();
}

test("DSH loads MCP only for selected server tools", async (t) => {
  const imports = [];
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (
        specifier.endsWith("/dsh-mcp.mjs") ||
        specifier.startsWith("@modelcontextprotocol/")
      )
        imports.push(specifier);
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { openHost } = await import("../bridges/sdk-node/dsh-host.mjs");
  const local = await openHost(
    { capabilities: ["stream"], callbackTools: [{ name: "echo" }], tools: [] },
    { ask: (_, data) => ({ status: "succeeded", output: data.input.word }) },
  );
  t.after(() => local.close());
  assert.deepEqual(await call(local, "echo"), {
    status: "succeeded",
    output: "hello",
  });
  assert.deepEqual(imports, []);

  const cwd = await mkdtemp(join(tmpdir(), "dsh-mcp-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const trace = join(cwd, "calls");
  const remote = await openHost({
    cwd,
    capabilities: ["stream", "mcp"],
    tools: [{ server: "notes", name: "lookup" }],
    mcpServers: {
      notes: {
        type: "stdio",
        command: process.execPath,
        args: [join(import.meta.dirname, "fixtures/registered-mcp.mjs"), trace],
      },
    },
  });
  t.after(() => remote.close());
  assert.ok(imports.includes("@modelcontextprotocol/client"));
  assert.deepEqual(await call(remote, "lookup"), {
    status: "succeeded",
    output: "host-result-41",
  });
  assert.deepEqual(JSON.parse(await readFile(trace, "utf8")), {
    word: "hello",
  });
});
