// Each peer opens its own driver and pool. IPC is used only for test barriers.
// No parent-side database handle, clock, or in-memory lease map is shared.
import { appendFile } from "node:fs/promises";
import {
  createAgentHost,
  createWorkspaceSupervisor,
  openPostgresStore,
  openSqliteStore,
} from "../../bindings/host/dist/index.mjs";

const { schema, path, marker } = JSON.parse(process.argv[2]);
let pool;
if (schema) {
  const { Pool } = await import(process.env.AGENT_HOST_TEST_PG_MODULE || "pg");
  pool = new Pool({
    connectionString: process.env.AGENT_HOST_TEST_PG_URL,
    options: "-c search_path=" + schema,
  });
}
const store = pool ? await openPostgresStore(pool) : await openSqliteStore(path);
const write = { operationId: "write", tool: "export", input: { version: 7 } };
let lease, inFlight, queued;

// Use the Host's real admission and tool path. The synthetic client starts a
// single export and the downstream service withholds its reply until SIGKILL.
async function exportAndWait(request) {
  const host = await createAgentHost({
    store,
    supervisor: createWorkspaceSupervisor({
      store,
      authorize: () => true,
      effectKey: () => "export-v7",
    }),
    configure: () => ({ execution: { backend: "fixture" } }),
    createClient: ({ invokeTool }) => ({
      completion: new Promise(() => {}),
      async start({ executionId, epoch }) {
        await invokeTool({ ...write, executionId, epoch }, new AbortController().signal);
        throw Error("unexpected export response");
      },
    }),
    async invokeTool(_call, _signal, lease, receiptKey) {
      await appendFile(marker, receiptKey + "\n", { flush: true });
      process.send({ lease });
      return new Promise(() => {});
    },
    onError: (error) => {
      throw error;
    },
  });
  await host.start(request, request);
}

function command(actor, kind, request) {
  return store.operations.enqueue(actor, {
    kind,
    lease,
    signature: request,
    ttl: 60_000,
    receipt: { state: "submitted", runId: lease.runId, clientRequestId: request },
    body: { requestId: request, optionId: "yes" },
  });
}

async function acquire(request) {
  const admitted = await store.begin(request);
  if (!admitted.created) throw Error("duplicate admission");
  lease = admitted.lease;
  const requests = ["dispatched", "unclaimed"].map((requestId) => ({
    runId: lease.runId,
    type: "approval.requested",
    data: { requestId, options: [{ id: "yes" }] },
  }));
  await store.commit(
    lease,
    { ...lease, scope: "run", runtimeSequence: "1", type: "test" },
    [
      {
        runId: lease.runId,
        type: "message.delta",
        data: { role: "assistant", messageId: "m", text: "部分结果" },
      },
      ...requests,
    ],
  );
  for (const offer of requests) await command(request, "approve", offer.data.requestId);
  [inFlight, queued] = await store.operations.waiting(lease);
  if (
    inFlight.body.requestId !== "dispatched" ||
    !(await store.operations.claim(lease, inFlight))
  )
    throw Error("cannot reserve decision");
  if (!(await store.claimTool(lease, write)).claimed)
    throw Error("unexpected duplicate effect");
  // A separate synthetic target commits the effect. No local settleTool follows.
  await appendFile(marker, "exported-v7\n");
  await store.heartbeat(lease);
  return { lease, pid: process.pid };
}

async function lateWrites() {
  const event = { ...lease, scope: "run", runtimeSequence: "2", type: "run.closed" };
  const text = [
    {
      runId: lease.runId,
      type: "message.completed",
      data: { role: "assistant", messageId: "m", text: "stale" },
    },
  ];
  const actions = {
    heartbeat: () => store.heartbeat(lease),
    commit: () => store.commit(lease, { ...event, type: "message.completed" }, text),
    terminal: () =>
      store.commit(lease, event, text, {
        status: "succeeded",
        nativeSessionId: "old-binding",
      }),
    finish: () => store.finish(lease, "succeeded", text, "old-binding"),
    claim: () => store.claimTool(lease, { ...write, operationId: "extra" }),
    settle: () => store.settleTool(lease, "write", "succeeded", { result: "stale" }),
    decision: () => store.operations.claim(lease, queued),
    receipt: () => store.operations.settle(inFlight, "accepted"),
  };
  const results = {};
  for (const [key, action] of Object.entries(actions)) {
    try {
      results[key] = await action();
    } catch (e) {
      results[key] = e.code ?? "ERROR";
    }
  }
  return results;
}

process.on("message", async ({ method, input }) => {
  if (method === "acquire") process.send(await acquire(input));
  else if (method === "exportAndWait") await exportAndWait(input);
  else if (method === "recover") process.send(await store.recover(input));
  else if (method === "lateWrites") process.send(await lateWrites());
  else if (method === "ready") process.send({ pid: process.pid });
  else throw Error("unexpected peer command");
});
process.once("disconnect", async () => {
  await store.close();
  await pool?.end();
});
