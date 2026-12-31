// A real stdio MCP client behind a deterministic ACP peer.
import { createInterface } from "node:readline";
import { Client } from "../../bridges/sdk-node/node_modules/@modelcontextprotocol/client/dist/index.mjs";
import { StdioClientTransport } from "../../bridges/sdk-node/node_modules/@modelcontextprotocol/client/dist/stdio.mjs";
let client;
const send = (v) => console.log(JSON.stringify({ jsonrpc: "2.0", ...v }));
for await (const line of createInterface({ input: process.stdin })) {
  const f = JSON.parse(line);
  if (f.method === "initialize")
    send({
      id: f.id,
      result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
    });
  if (f.method === "session/new") {
    const s = f.params.mcpServers[0];
    client = new Client({ name: "acceptance", version: "1" });
    await client.connect(
      new StdioClientTransport({
        ...s,
        env: Object.fromEntries(s.env.map((e) => [e.name, e.value])),
      }),
    );
    send({ id: f.id, result: { sessionId: "test-acp" } });
  }
  if (f.method === "session/prompt") {
    const tools = await client.listTools();
    if (tools.tools.length !== 1 || tools.tools[0].name !== "lookup")
      throw Error("unexpected tool set");
    const result = await client.callTool({
      name: "lookup",
      arguments: { word: "hello" },
    });
    const text = result.content[0].text;
    send({
      method: "session/update",
      params: {
        sessionId: "test-acp",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        },
      },
    });
    await client.close();
    send({ id: f.id, result: { stopReason: "end_turn" } });
  }
}
