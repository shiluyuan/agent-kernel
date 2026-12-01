import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const f = JSON.parse(line);
  if (!Object.hasOwn(f, "id")) continue;
  let result;
  if (f.method === "initialize")
    result = {
      protocolVersion: f.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "receipts", version: "1" },
    };
  if (f.method === "tools/list")
    result = {
      tools: [
        {
          name: "lookup",
          description: "Look up receipt",
          inputSchema: {
            type: "object",
            properties: { word: { type: "string" } },
            required: ["word"],
          },
        },
      ],
    };
  if (f.method === "tools/call" && f.params.name === "lookup") {
    appendFileSync(process.argv[2], JSON.stringify(f.params.arguments) + "\n");
    result = {
      content: [
        {
          type: "text",
          text: process.env.KERNEL_TEST_RECEIPT ?? "host-result-41",
        },
      ],
    };
  }
  if (f.method === "ping") result = {};
  console.log(
    JSON.stringify(
      result
        ? { jsonrpc: "2.0", id: f.id, result }
        : {
            jsonrpc: "2.0",
            id: f.id,
            error: { code: -32601, message: "Unknown request" },
          },
    ),
  );
}
