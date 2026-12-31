// Isolated caller and external service. These processes never share storage.
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { openAgentTurns } from "../../bindings/host/dist/agent-turns.mjs";

function startService(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY, marker TEXT);
    CREATE TABLE IF NOT EXISTS receipts(owner TEXT, operation TEXT, token TEXT, result TEXT,
      PRIMARY KEY(owner,operation,token));
    CREATE TABLE IF NOT EXISTS audit(method TEXT)`);
  const server = createServer((req, res) => {
    const key = req.headers["idempotency-key"];
    const owner = req.headers["x-test-owner"];
    if (!key || owner !== "one" || req.url !== "/order")
      return res.writeHead(403).end();
    db.prepare("INSERT INTO audit VALUES(?)").run(req.method);
    const previous = db
      .prepare(
        "SELECT result FROM receipts WHERE owner=? AND operation='order' AND token=?",
      )
      .get(owner, key);
    if (req.method === "GET") {
      if (!previous) return res.writeHead(404).end();
      return res.end(previous.result);
    }
    if (req.method !== "POST") return res.writeHead(405).end();
    if (previous) return res.end(previous.result);
    db.exec("BEGIN IMMEDIATE");
    db.prepare("INSERT INTO orders VALUES(1,'created')").run();
    db.prepare("INSERT INTO receipts VALUES(?,'order',?,'confirmed-1')").run(
      owner,
      key,
    );
    db.exec("COMMIT");
    // Deliberately withhold the acknowledgement. The test kills the caller
    // now, after durable business commit and before it sees an HTTP response.
    process.send("committed");
  });
  server.listen(0, "127.0.0.1", () => process.send(server.address().port));
}

async function runHost({ filename, key, port, start }) {
  const scope = {
    ownerId: "one",
    agentId: "a",
    threadId: "t",
    provider: "test",
  };
  const send = (method, token, signal) =>
    fetch("http://127.0.0.1:" + port + "/order", {
      method,
      signal,
      headers: { "Idempotency-Key": token, "X-Test-Owner": scope.ownerId },
    });
  const host = openAgentTurns({
    filename,
    key: Uint8Array.from(key),
    authorize: () => true,
    validate: () => true,
    validateState: () => true,
    lookupReceipt: async (s, ticket, signal) => {
      const response = await send("GET", ticket.claim, signal);
      if (!response.ok) return null;
      return {
        kind: "tool",
        id: ticket.toolCallId,
        claim: ticket.claim,
        status: "resolved",
        content: await response.text(),
      };
    },
  });
  if (start)
    host.record(scope, {
      events: [
        { type: "RUN_STARTED", runId: "r", threadId: "t" },
        { type: "TOOL_CALL_START", toolCallName: "order", toolCallId: "c" },
        { type: "TOOL_CALL_END", toolCallId: "c" },
        { type: "RUN_FINISHED", runId: "r", threadId: "t" },
      ],
      messages: [
        {
          role: "assistant",
          id: "m",
          toolCalls: [
            {
              id: "c",
              type: "function",
              function: { name: "order", arguments: "{}" },
            },
          ],
        },
      ],
    });
  const status = await host.executeTool(
    scope,
    "r",
    "c",
    async (ticket, signal) => {
      const response = await send("POST", ticket.claim, signal);
      return response.text();
    },
  );
  const result = host.prepare(scope, "r", "next", 0);
  host.close();
  process.send({
    status,
    fresh: result.fresh,
    content: result.input.messages.at(-1).content,
  });
  process.disconnect();
}

process.once("message", (options) => {
  if (options.service) startService(options.filename);
  else
    runHost(options).catch(() => {
      process.exitCode = 1;
      process.disconnect();
    });
});
