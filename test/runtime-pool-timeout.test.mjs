import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import {
  createKernelClient,
  createRuntimePool,
  KernelCloseTimeoutError,
} from "../bindings/node/index.mjs";

// A real OS process with independent logical channels. The first channel can
// lose either handshake or close acknowledgements. In the handshake case,
// ignore both EOF and SIGTERM so the pool must escalate to release the slot.
const peer = `#!/usr/bin/env node
import { createInterface } from "node:readline";
const send = (packet) => console.log(JSON.stringify(packet));
const mode = process.env.MODE;
let first, turn;
if (mode === "handshake") {
  process.on("SIGTERM", () => {});
  setTimeout(() => process.exit(2), 8000);
}
for await (const line of createInterface({ input: process.stdin })) {
  const {channel, frame, close} = JSON.parse(line);
  first ??= channel;
  if (mode === "handshake") continue;
  if (mode === "second-handshake" && channel !== first) continue;
  if (close) {
    if (mode === "disappear") process.exit(0);
    if (mode !== "stuck" || channel !== first) send({channel, closed: true});
    continue;
  }
  const {id, method, params} = frame;
  send({channel, frame: {jsonrpc:"2.0", id, result: {accepted:true}}});
  if (method === "run.start") turn = params;
  if (method === "events.replay") {
    send({channel,frame:{jsonrpc:"2.0",method:"runtime.event",params:{
      ...turn, eventVersion:1, scope:"run", runtimeSequence:"1",
      type:"run.closed",data:{outcome:"succeeded",cleanup:"confirmed"}
    }}});
  }
}
`;

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "kernel-timeouts-"));
  const binary = join(root, "peer.mjs");
  const config = join(root, "config.json");
  await writeFile(binary, peer, { mode: 0o700 });
  await writeFile(config, JSON.stringify({ timeoutSeconds: 2 }));
  const pool = createRuntimePool({ waitMs: 3500, ...options });
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await pool.close();
    assert.equal(pool.stats().workers, 0);
    await rm(root, { recursive: true, force: true });
  });
  async function connect(sessionId, mode, overrides = {}) {
    const client = await createKernelClient({
      binary,
      config,
      env: { PATH: dirname(process.execPath), MODE: mode },
      runtimePool: pool,
      runtimeSpec: { sessionId, backend: "dsh" },
      runtimeOwnerId: "owner",
      requestTimeoutMs: 2500,
      closeTimeoutMs: 2500,
      commitEvent: () => {},
      ...overrides,
    });
    clients.push(client);
    return client;
  }
  return { pool, connect };
}

test(
  "a missing initialize response cannot pin the only worker",
  { timeout: 7000 },
  async (t) => {
    const { pool, connect } = await fixture(t, { maxWorkers: 1, maxActive: 1 });
    await assert.rejects(
      connect("a", "handshake", { requestTimeoutMs: 650 }),
      /kernel.initialize/,
    );
    assert.equal(pool.stats().active, 0);
    const next = await connect("b", "normal");
    assert.equal(pool.stats().unconfirmedExits, 1);
    assert.equal(pool.stats().launched, 2);
    assert.equal(pool.stats().workers, 1);
    await next.close();
  },
);

test(
  "handshake timeout retires the worker without interrupting an admitted peer",
  { timeout: 7000 },
  async (t) => {
    const { pool, connect } = await fixture(t, { maxWorkers: 1 });
    const b = await connect("b", "second-handshake");
    await assert.rejects(
      connect("a", "second-handshake", { requestTimeoutMs: 120 }),
      /kernel.initialize/,
    );
    assert.equal(pool.stats().active, 1);
    assert.equal(pool.stats().runtimes[0].retiring, true);
    await b.start({
      backend: "dsh",
      executionId: "execution",
      runId: "run",
      epoch: "1",
      sessionId: "b",
      input: "finish",
    });
    await b.replay();
    assert.equal((await b.completion).data.outcome, "succeeded");
    await b.close();
    await pool.close();
    assert.equal(pool.stats().active, 0);
  },
);

test(
  "close timeout detaches one lane, preserves sibling and fences migration",
  { timeout: 8000 },
  async (t) => {
    const { pool, connect } = await fixture(t, { maxWorkers: 2, maxActive: 2 });
    const a = await connect("a", "stuck", { closeTimeoutMs: 120 });
    const b = await connect("b", "stuck");
    assert.equal(b.pid, a.pid);
    await b.start({
      backend: "dsh",
      executionId: "execution",
      runId: "run",
      epoch: "1",
      sessionId: "b",
      input: "wait",
    });
    const closing = a.close();
    assert.equal(a.close(), closing);
    await assert.rejects(closing, KernelCloseTimeoutError);
    assert.equal(pool.stats().active, 1);
    assert.equal(pool.stats().runtimes[0].retiring, true);
    // Capacity can be used by a different session immediately. The failed
    // session cannot move to this new process while its old worker lives.
    const c = await connect("c", "normal");
    assert.notEqual(c.pid, b.pid);
    await c.close();
    const next = connect("a", "normal");
    for (let i = 0; i < 100 && !pool.stats().pending; i++) await wait(10);
    assert.equal(pool.stats().pending, 1);
    await b.replay();
    assert.equal((await b.completion).data.outcome, "succeeded");
    await b.close();
    const resumed = await next;
    assert.equal(resumed.pid, c.pid);
    assert.equal(pool.stats().workers, 1);
    await resumed.close();
  },
);

test(
  "a missing close response releases a single-slot pool",
  { timeout: 7000 },
  async (t) => {
    const { pool, connect } = await fixture(t, { maxWorkers: 1, maxActive: 1 });
    const c = await connect("a", "stuck", { closeTimeoutMs: 100 });
    await assert.rejects(c.close(), KernelCloseTimeoutError);
    const replacement = await connect("a", "normal");
    assert.notEqual(replacement.pid, c.pid);
    assert.equal(pool.stats().active, 1);
    await replacement.close();
  },
);

test(
  "worker exit is not a logical close acknowledgement",
  { timeout: 7000 },
  async (t) => {
    const { connect } = await fixture(t);
    const c = await connect("a", "disappear");
    await assert.rejects(c.close(), /without acknowledgement/);
  },
);

test(
  "Rust drains the shared engine after a stuck commit and a healthy sibling",
  { timeout: 20000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "kernel-stalled-commit-"));
    const config = join(root, "config.json");
    const pool = createRuntimePool({ maxWorkers: 1 });
    const gate = Promise.withResolvers();
    const bound = Promise.withResolvers();
    const clients = [];
    t.after(async () => {
      gate.resolve();
      await Promise.allSettled(clients.map((client) => client.close()));
      await pool.close();
      await rm(root, { recursive: true, force: true });
    });
    await writeFile(
      config,
      JSON.stringify({
        workspaces: { w: root },
        backends: {
          dsh: {
            command: process.execPath,
            args: [resolve(import.meta.dirname, "fixtures/pool-peer.mjs")],
          },
        },
        policies: {
          p: { workspaces: ["w"], backends: ["dsh"], capabilities: ["stream"] },
        },
        timeoutSeconds: 10,
      }),
    );
    async function connect(sessionId) {
      const spec = {
        backend: "dsh",
        sessionId,
        workspaceRef: "w",
        policyRef: "p",
        requiredCapabilities: ["stream"],
      };
      const client = await createKernelClient({
        binary:
          process.env.KERNEL_BIN ??
          resolve(import.meta.dirname, "../target/release/agent-kernel"),
        config,
        env: {},
        runtimePool: pool,
        runtimeSpec: spec,
        runtimeOwnerId: "owner",
        closeTimeoutMs: sessionId === "a" ? 150 : 5000,
        async commitEvent(event) {
          if (sessionId === "a" && event.type === "runtime.process_bound") {
            bound.resolve(event.data.pid);
            await gate.promise;
          }
        },
      });
      clients.push(client);
      return Object.assign(client, {
        run: () =>
          client.start({
            ...spec,
            executionId: sessionId,
            runId: sessionId,
            epoch: "1",
            input: sessionId,
          }),
      });
    }
    const a = await connect("a");
    const b = await connect("b");
    assert.equal(a.pid, b.pid);
    await a.run();
    const nativePid = await bound.promise;
    await assert.rejects(a.close(), KernelCloseTimeoutError);
    await b.run();
    assert.equal((await b.completion).data.outcome, "succeeded");
    gate.resolve();
    await b.close();
    await pool.close();
    assert.equal(pool.stats().unconfirmedExits, 0);
    assert.equal(existsSync("/proc/" + a.pid), false);
    assert.equal(existsSync("/proc/" + nativePid), false);
  },
);

test(
  "stuck execution after start frees the slot without a manual close",
  { timeout: 24000 },
  async (t) => {
    const { pool, connect } = await fixture(t, { maxWorkers: 1 });
    const a = await connect("stalled", "normal");
    await a.start({
      backend: "dsh",
      executionId: "e",
      runId: "r",
      epoch: "1",
      sessionId: "stalled",
      input: "never completes",
    });
    await assert.rejects(a.completion, /deadline exceeded without completion/);
    const b = await connect("next", "normal");
    assert.notEqual(a.pid, b.pid);
    assert.equal(pool.stats().workers, 1);
    await b.close();
  },
);
