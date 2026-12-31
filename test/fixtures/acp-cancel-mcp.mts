// ACP transport fixture using the installed MCP client and the real mcp-host.
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { Client } from "../../bridges/sdk-node/node_modules/@modelcontextprotocol/client/dist/index.mjs";
import { StdioClientTransport } from "../../bridges/sdk-node/node_modules/@modelcontextprotocol/client/dist/stdio.mjs";

const send = (payload) =>
  console.log(JSON.stringify({ jsonrpc: "2.0", ...payload }));
const sessionId = "relay-test";
const [mode, started] = process.argv.slice(2);
let descriptor, client;

async function connect() {
  const c = new Client({ name: sessionId, version: "1" });
  await c.connect(
    new StdioClientTransport({
      ...descriptor,
      env: Object.fromEntries(descriptor.env.map(({ name, value }) => [name, value])),
    }),
  );
  return c;
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  } else if (method === "session/new") {
    [descriptor] = params.mcpServers;
    client = await connect();
    send({ id, result: { sessionId } });
  } else if (method === "session/prompt") {
    const controller = new AbortController();
    const rejected = client.callTool(
      { name: "lookup", arguments: { word: "first" } },
      { signal: controller.signal },
    ).then(() => false, () => true);
    // Synchronize on the actual host invocation, not a blind delay.
    for (let i = 0; i < 600 && !existsSync(started); i++) await wait(10);
    if (!existsSync(started)) throw Error("Host callback missing");
    if (mode === "cancel") {
      controller.abort();
    } else {
      await client.close();
      client = await connect();
    }
    if (!(await rejected)) throw Error("Unexpected first success");
    const result = await client.callTool({
      name: "lookup",
      arguments: { word: "second" },
    });
    await client.close();
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: result.content[0].text },
        },
      },
    });
    send({ id, result: { stopReason: "end_turn" } });
  }
}
