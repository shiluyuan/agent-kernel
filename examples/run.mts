// node target/ts-runtime/examples/run.mjs CONFIG BACKEND "your prompt" [ACP_AGENT_REF]
// KERNEL_BIN points to the built worker. Host state lives in KERNEL_JOURNAL.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { createKernelClient } from "../bindings/node/dist/index.mjs";
const [config, backend, input, agentRef] = process.argv.slice(2);
if (!config || !backend || !input)
  throw Error(
    "Usage: node target/ts-runtime/examples/run.mjs CONFIG BACKEND TEXT [ACP_AGENT_REF]",
  );
const bundledBinary = fileURLToPath(
  new URL("../bin/agent-kernel", import.meta.url),
);
const sourceBinary = fileURLToPath(
  new URL("../target/release/agent-kernel", import.meta.url),
);
const binary = process.env.KERNEL_BIN
  ? resolve(process.env.KERNEL_BIN)
  : existsSync(bundledBinary)
    ? bundledBinary
    : sourceBinary;
const db = new DatabaseSync(
  process.env.KERNEL_JOURNAL ?? "kernel-events.sqlite",
);
db.exec(
  "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS events (execution TEXT,epoch TEXT,seq TEXT,event TEXT NOT NULL,PRIMARY KEY(execution,epoch,seq))",
);
const insert = db.prepare("INSERT OR IGNORE INTO events VALUES (?,?,?,?)"),
  existing = db.prepare(
    "SELECT event FROM events WHERE execution=? AND epoch=? AND seq=?",
  );
let client;
try {
  client = await createKernelClient({
    binary,
    config: resolve(config),
    commitEvent(e) {
      const key = [e.executionId, e.epoch, e.runtimeSequence];
      if (!insert.run(...key, JSON.stringify(e)).changes) {
        if (!isDeepStrictEqual(JSON.parse(existing.get(...key).event), e))
          throw Error("Conflicting durable event");
        return;
      }
      if (e.type === "message.completed")
        process.stdout.write(e.data.text + "\n");
      if (e.type === "run.closed")
        process.stderr.write(JSON.stringify(e.data) + "\n");
      // A headless example grants no interactive privileges.
      if (e.type === "approval.requested") {
        const deny = e.data.options.find((o) => o.effect === "deny");
        if (deny)
          void client
            .resolveApproval(e.data.requestId, deny.id)
            .catch(() => {});
        else void client.cancel().catch(() => {});
      }
      if (e.type === "interaction.requested")
        void client.cancel().catch(() => {});
    },
  });
  await client.start({
    executionId: randomUUID(),
    epoch: randomUUID(),
    sessionId: randomUUID(),
    runId: randomUUID(),
    backend,
    agentRef,
    input,
    workspaceRef: "project",
    policyRef: "default",
    requiredCapabilities: [],
    model: process.env.KERNEL_MODEL || undefined,
    nativeSessionId: process.env.KERNEL_RESUME || undefined,
  });
  const end = await client.completion;
  if (end.data.outcome !== "succeeded" || end.data.cleanup !== "confirmed")
    process.exitCode = 1;
} finally {
  if (client) await client.close();
  db.close();
}
