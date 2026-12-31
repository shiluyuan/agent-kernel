import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createSessionContext, createKernelClient } from "../../bindings/node/dist/index.mjs";
import {
  createAgentHost,
  createWorkspaceService,
  createWorkspaceContext,
  openSqliteStore,
  openPostgresStore,
} from "../../bindings/host/dist/index.mjs";

export const settings = {
  execution: {
    backend: "bridge-v1",
    agentRef: "local",
    workspaceRef: "work",
    policyRef: "standard",
    requiredCapabilities: ["stream"],
  },
};
export const create = (store, options = {}) =>
  createWorkspaceContext({
    store,
    createSessionContext,
    authorize: () => true,
    ...options,
  });
export async function pair(t, pg) {
  let connect, cleanup;
  if (pg) {
    const { Pool } = await import(process.env.AGENT_HOST_TEST_PG_MODULE || "pg");
    const connectionString = process.env.AGENT_HOST_TEST_PG_URL;
    const admin = new Pool({ connectionString });
    const schema = "memory_" + randomUUID().replaceAll("-", "");
    await admin.query("CREATE SCHEMA " + schema);
    const pool = new Pool({
      connectionString,
      options: "-c search_path=" + schema,
    });
    connect = () => openPostgresStore(pool);
    cleanup = async () => {
      await pool.end();
      try {
        await admin.query("DROP SCHEMA " + schema + " CASCADE");
      } finally {
        await admin.end();
      }
    };
  } else {
    const dir = await mkdtemp(join(tmpdir(), "agent-context-"));
    connect = () => openSqliteStore(join(dir, "workspace.sqlite"));
    cleanup = () => rm(dir, { recursive: true, force: true });
  }
  const a = await connect(),
    b = await connect();
  const services = [];
  t.after(async () => {
    for (const close of services) await close();
    await Promise.all([a.close(), b.close()]);
    await cleanup();
  });
  return {
    a,
    b,
    ctx: create(a),
    otherCtx: create(b),
    live: (store, options) => live(services, store, options),
  };
}
export const databases = process.env.AGENT_HOST_TEST_PG_URL
  ? ["SQLite", "PostgreSQL"]
  : ["SQLite"];

async function live(services, store, { context = create(store), ...options } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "ctx-live-"));
  const config = join(dir, "worker.json");
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { work: dir },
      backends: {},
      policies: {
        standard: {
          backends: ["bridge-v1"],
          workspaces: ["work"],
          bridgeAgents: ["local"],
          capabilities: ["stream"],
        },
      },
      bridgeAgents: {
        local: {
          program: {
            command: process.execPath,
            args: [resolve(import.meta.dirname, "../../examples/echo-bridge.mjs")],
          },
          capabilities: ["stream"],
        },
      },
    }),
  );
  let launches = 0;
  const errors = [];
  const host = await createAgentHost({
    store,
    createClient: (o) => {
      launches++;
      return createKernelClient(o);
    },
    configure: () => ({
      ...settings,
      clientOptions: {
        config,
        binary:
          process.env.KERNEL_BIN ||
          resolve(import.meta.dirname, "../../target/debug/agent-kernel"),
      },
    }),
    onError: (e) => errors.push(e.message),
  });
  const service = createWorkspaceService({
    host,
    context,
    authorize: () => true,
    pollMs: 60000,
    ...options,
    onError: (e) => errors.push(e.message),
  });
  services.push(async () => {
    await service.close();
    await host.close();
    await rm(dir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  async function complete(scope, questionId) {
    for (let n = 0; n < 500; n++) {
      const { items } = await service.call(scope, "readTurnWindow", {
        sessionId: scope.sessionId,
        ...(questionId && { questionId }),
      });
      const row = questionId
        ? items.find((r) => r.questionId === questionId)
        : items.at(-1);
      if (row?.status === "succeeded") return row;
      if (row?.status === "failed" || row?.status === "interrupted" || n === 499)
        assert.fail(JSON.stringify({ errors, runId: row?.runId, status: row?.status }));
      await wait(15);
    }
    assert.fail("turn timed out");
  }
  return {
    service,
    complete,
    get launches() {
      return launches;
    },
  };
}

export function start(scope, n, question = "需求-" + n, prepared, questionId = "q" + n) {
  const runId = "r" + n;
  return {
    ...scope,
    runId,
    questionId,
    executionId: "e" + n,
    epoch: "1",
    clientRequestId: "request" + n,
    input: question,
    ...(prepared
      ? {
          submission: {
            contextFence: prepared.contextFence,
            signature: "sig" + n,
            receipt: {
              questionId,
              clientRequestId: "request" + n,
              sessionId: scope.sessionId,
            },
          },
        }
      : {}),
    events: [
      { type: "run.started", runId },
      {
        type: "message.completed",
        runId,
        data: { role: "user", messageId: "u" + n, text: question },
      },
    ],
  };
}
