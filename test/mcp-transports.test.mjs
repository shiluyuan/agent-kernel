import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { connectMcp } from "../bridges/sdk-node/dist/dsh/dsh-mcp.mjs";

for (const type of ["http", "sse"]) {
  test(
    "DSH MCP uses the authorized header and export over " + type,
    async (t) => {
      let events,
        executed = 0;
      const server = createServer(async (req, res) => {
        if (req.headers["x-service"] !== "receipt") {
          res.writeHead(403).end();
          return;
        }
        if (req.method === "GET" && type === "sse") {
          events = res;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write("event: endpoint\ndata: /messages\n\n");
          return;
        }
        if (req.method !== "POST") {
          res.writeHead(405).end();
          return;
        }
        let body = "";
        for await (const chunk of req) body += chunk;
        const f = JSON.parse(body);
        if (!Object.hasOwn(f, "id")) {
          res.writeHead(202).end();
          return;
        }
        let result;
        if (f.method === "initialize")
          result = {
            protocolVersion: f.params.protocolVersion,
            serverInfo: { name: "remote", version: "1" },
            capabilities: { tools: {} },
          };
        if (f.method === "tools/list")
          result = {
            tools: ["lookup", "other"].map((name) => ({
              name,
              inputSchema: { type: "object" },
            })),
          };
        if (f.method === "tools/call") {
          assert.equal(f.params.name, "lookup");
          executed++;
          result = { content: [{ type: "text", text: "receipt" }] };
        }
        const reply = JSON.stringify({ jsonrpc: "2.0", id: f.id, result });
        if (type === "sse") {
          events.write("event: message\ndata: " + reply + "\n\n");
          res.writeHead(202).end();
        } else
          res.writeHead(200, { "content-type": "application/json" }).end(reply);
      });
      await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
      t.after(() => {
        events?.end();
        server.closeAllConnections();
        return new Promise((ok) => server.close(ok));
      });
      const client = await connectMcp({
        cwd: process.cwd(),
        tools: [{ server: "notes", name: "lookup" }],
        mcpServers: {
          notes: {
            type,
            url: "http://127.0.0.1:" + server.address().port + "/mcp",
            headers: { "X-Service": "receipt" },
          },
        },
      });
      try {
        await assert.rejects(client.invoke("other", {}), /Unregistered/);
        assert.deepEqual(await client.invoke("lookup", {}), {
          status: "succeeded",
          output: "receipt",
        });
        assert.equal(executed, 1);
      } finally {
        await client.close();
      }
    },
  );
}
