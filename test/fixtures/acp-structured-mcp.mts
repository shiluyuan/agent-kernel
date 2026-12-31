// Report both public projections observed by the real MCP client.
import { createInterface } from "node:readline";
import { Client } from "../../bridges/sdk-node/node_modules/@modelcontextprotocol/client/dist/index.mjs";
import { StdioClientTransport } from "../../bridges/sdk-node/node_modules/@modelcontextprotocol/client/dist/stdio.mjs";

const send = (payload) => console.log(JSON.stringify({ jsonrpc: "2.0", ...payload }));
const sessionId = "structured-test";
const client = new Client({ name: "structured-test", version: "1" });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  } else if (method === "session/new") {
    const [server] = params.mcpServers;
    await client.connect(
      new StdioClientTransport({
        ...server,
        env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
      }),
    );
    send({ id, result: { sessionId } });
  } else if (method === "session/prompt") {
    const result = await client.callTool({ name: "lookup", arguments: { word: "hello" } });
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify(result) },
        },
      },
    });
    await client.close();
    send({ id, result: { stopReason: "end_turn" } });
  }
}
