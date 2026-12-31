// Three independent worker leases. All data is local, synthetic and disposable.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  createContextStore, createKernelClient, createKernelTelemetry, createSessionContext,
  createWorkflow, runWorkflowWorker,
} from "../bindings/node/dist/index.mjs";

const local = (file) => fileURLToPath(new URL(file, import.meta.url));
const installed = local("../bin/agent-kernel");
const binary = resolve(process.env.KERNEL_BIN ||
  (existsSync(installed) ? installed : local("../target/release/agent-kernel")));
const dir = await mkdtemp(join(tmpdir(), "workflow-"));
const db = new DatabaseSync(join(dir, "host.sqlite"));
try {
  const config = join(dir, "kernel.json");
  await writeFile(config, JSON.stringify({
    workspaces: { project: dir },
    policies: { default: {
      backends: ["bridge-v1"], workspaces: ["project"], bridgeAgents: ["echo"],
      capabilities: ["stream"],
    } },
    backends: {},
    bridgeAgents: { echo: {
      program: { command: process.execPath, args: [local("echo-bridge.mjs")] },
      capabilities: ["stream"],
    } },
  }), { mode: 0o600 });
  db.exec(`
    PRAGMA synchronous=FULL;
    CREATE TABLE checkpoints (id TEXT PRIMARY KEY, rev INTEGER, body TEXT);
    CREATE TABLE events (execution TEXT, epoch TEXT, seq TEXT, body TEXT,
      PRIMARY KEY (execution, epoch, seq));
    CREATE TABLE results (ref TEXT PRIMARY KEY, reply TEXT NOT NULL);
  `);
  const store = createContextStore(db);
  const scope = {
    tenantId: "demo", subjectId: "user", sessionId: randomUUID(),
    workspaceRef: "project", policyRef: "default", agentRef: "echo",
  };
  const root = createSessionContext(scope);
  root.append({ id: "1", user: "Choose units", assistant: "Use seconds" });
  root.append({ id: "2", user: "Choose format", assistant: "Report totals" });
  root.remember("language", "English");
  store.save(root);

  const id = randomUUID();
  db.prepare("INSERT INTO checkpoints VALUES (?, 0, NULL)").run(id);
  const save = db.prepare("UPDATE checkpoints SET rev=?, body=? WHERE id=? AND rev=?");
  const insert = db.prepare("INSERT OR IGNORE INTO events VALUES (?,?,?,?)");
  const read = db.prepare("SELECT body FROM events WHERE execution=? AND epoch=? AND seq=?");
  const traces = [];
  const workflow = createWorkflow({
    id, version: "1", concurrency: 2,
    steps: [{ id: "east" }, { id: "west" }, { id: "combine", dependsOn: ["east", "west"] }],
    save(next, expected) {
      return save.run(next.revision, JSON.stringify(next), id, expected).changes === 1;
    },
    async run({ id: step, operationId, signal, dependencies }) {
      const sessionId = randomUUID();
      const branch = store.load(scope).context.fork(sessionId, { copyMemory: true });
      const inputs = dependencies.map(({ resultRef }) =>
        db.prepare("SELECT reply FROM results WHERE ref=?").get(resultRef).reply);
      const input = JSON.stringify({ step, inputs });
      const { execution, stats } = await branch.prepare({
        sessionId, executionId: operationId, epoch: randomUUID(), runId: randomUUID(),
        workspaceRef: "project", policyRef: "default", backend: "bridge-v1",
        agentRef: "echo", requiredCapabilities: ["stream"], input,
      }, {
        signal, maxBytes: 1024, maxMessages: 4, memoryKeys: ["language"],
        summarize: ({ turns }) => turns.map(t => t.assistant).join(" "),
      });
      const trace = createKernelTelemetry();
      let reply;
      const client = await createKernelClient({
        binary, config,
        ...trace.wrap({
          commitEvent(event) {
            const key = [event.executionId, event.epoch, event.runtimeSequence];
            const body = JSON.stringify(event);
            if (!insert.run(...key, body).changes && read.get(...key).body !== body)
              throw Error("Conflicting event");
            if (event.type === "message.completed" && event.data.role === "assistant")
              reply = event.data.text;
          },
        }),
      });
      const receipt = await runWorkflowWorker(signal, client, execution);
      const { cleanup, events, durationMs, incomplete } = trace.snapshot();
      traces.push({ step, cleanup, events, durationMs, incomplete,
        inputs: inputs.length, summarized: stats.summarizedTurns });
      if (receipt.status !== "succeeded") return receipt;
      if (!reply?.includes(input) || !reply.includes("Use seconds") || !reply.includes("English"))
        return { status: "failed" };
      branch.append({ id: "3", user: input, assistant: reply });
      store.save(branch);
      db.prepare("INSERT INTO results VALUES (?,?)").run(operationId, reply);
      return { status: "succeeded", resultRef: operationId };
    },
  });
  const result = await workflow.completion;
  const persisted = JSON.parse(db.prepare("SELECT body FROM checkpoints WHERE id=?").get(id).body);
  if (result.status !== "succeeded" || result.revision !== persisted.revision)
    throw Error("Workflow did not complete");
  console.log(JSON.stringify({ status: persisted.status, revision: persisted.revision, traces }));
} finally {
  db.close();
  await rm(dir, { recursive: true, force: true });
}
