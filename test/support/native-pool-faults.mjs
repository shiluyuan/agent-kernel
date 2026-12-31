// Exercise a real app-server with one altered RPC response, then block
// persistence on a separate lane after it receives actual model output.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
  createKernelClient,
  createRuntimePool,
  KernelCloseTimeoutError,
} from "../../bindings/node/dist/index.mjs";
import { goRuntime } from "./go-runtime.mjs";
import { sendTextResponse } from "../fixtures/responses-stream.mjs";

export async function faults({
  inference,
  binary,
  codex,
  wireModel,
  codes,
  first,
}) {
  const root = await mkdtemp(join(tmpdir(), "kernel-native-fault-"));
  const token = randomUUID(),
    marker = join(root, "injected");
  const pool = createRuntimePool({ maxWorkers: 2, maxPerRuntime: 2, maxUses: 34 });
  const release = Promise.withResolvers(),
    persist = Promise.withResolvers();
  const live = new Set(),
    seen = new Set(),
    errors = [];
  let longOpen = false;
  async function until(f) {
    for (let i = 0; i < 1500; i++) {
      if (errors.length) throw errors[0];
      if (f()) return;
      await wait(20);
    }
    throw Error("Native fault checkpoint timed out");
  }
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, "Bearer " + token);
      let raw = "";
      for await (const part of req) raw += part;
      const body = JSON.parse(raw);
      const input = body.input
        .filter((x) => x.role === "user")
        .at(-1)
        .content.at(-1).text;
      const [, label, question] = input.match(/^\[(\w+)\] (.+)$/);
      assert(!seen.has(label), "Duplicate submission");
      seen.add(label);
      const i = first.indexOf(question);
      assert.notEqual(i, -1);
      const answer = await inference.answer({
        prompts: [question],
        previous: [],
      });
      assert.equal(answer, codes[i]);
      if (label === "long") {
        // Keep this turn in flight until the old worker has stopped admission.
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": waiting\n\n");
        longOpen = true;
        const timer = setInterval(() => res.write(": waiting\n\n"), 5000);
        try {
          await release.promise;
        } finally {
          clearInterval(timer);
        }
        sendTextResponse(
          { writeHead() {}, write: (s) => res.write(s), end: () => res.end() },
          body.model,
          answer,
          randomUUID(),
        );
      } else sendTextResponse(res, body.model, answer, randomUUID());
    } catch (error) {
      errors.push(error);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const { program, cwd } = await goRuntime(
      "codex",
      root,
      { token, origin: "http://127.0.0.1:" + server.address().port },
      "",
      codex,
    );
    program.args = [
      resolve(import.meta.dirname, "../fixtures/codex-unsubscribe-fault.mjs"),
      marker,
      program.command,
      ...program.args,
    ];
    program.command = process.execPath;
    const config = join(root, "worker.json");
    await writeFile(
      config,
      JSON.stringify({
        workspaces: { w: cwd },
        backends: { codex: program },
        policies: {
          p: {
            workspaces: ["w"],
            backends: ["codex"],
            capabilities: ["stream"],
            codexSandbox: "read-only",
          },
        },
        timeoutSeconds: 600,
      }),
      { mode: 0o600 },
    );
    async function run(label, i) {
      const spec = {
        sessionId: randomUUID(),
        backend: "codex",
        model: wireModel,
        workspaceRef: "w",
        policyRef: "p",
        requiredCapabilities: ["stream"],
      };
      const events = [];
      const client = await createKernelClient({
        binary,
        config,
        env: {},
        runtimePool: pool,
        runtimeSpec: spec,
        runtimeOwnerId: "test",
        closeTimeoutMs: label === "blocked" ? 250 : 5000,
        async commitEvent(event) {
          events.push(event);
          if (label === "blocked" && event.type === "message.delta")
            await persist.promise;
        },
      });
      live.add(client);
      await client.start({
        ...spec,
        executionId: randomUUID(),
        runId: randomUUID(),
        epoch: "1",
        input: "[" + label + "] " + first[i],
      });
      await until(() => events.some((event) => event.type === "runtime.process_bound"));
      return {
        client,
        events,
        i,
        workerPid: events.find((event) => event.type === "runtime.process_bound").data.pid,
      };
    }
    async function finish({ client, events, i }) {
      const { data } = await client.completion;
      assert.equal(data.outcome, "succeeded");
      assert.equal(data.cleanup, "confirmed");
      assert.equal(events.filter((e) => e.type === "run.closed").length, 1);
      assert.equal(
        events.find((e) => e.type === "message.completed")?.data.text,
        codes[i],
      );
      await client.close();
      live.delete(client);
    }
    const long = await run("long", 0);
    await until(() => longOpen);
    for (let i = 0; i < 33; i++) {
      const short = await run("s" + i, 1);
      assert.equal(short.workerPid, long.workerPid);
      await finish(short);
    }
    await until(() => pool.stats().retiring > 0);
    assert.match(
      await readFile(marker, "utf8"),
      /^(unsubscribed|notLoaded|notSubscribed)$/,
    );
    const fresh = await run("fresh", 1);
    assert.notEqual(fresh.workerPid, long.workerPid);
    await finish(fresh);
    release.resolve();
    await finish(long);
    await until(() => pool.stats().workers === 1);
    assert.equal(seen.size, 35);
    console.log(
      "PASS native Codex, 33 short sessions, failed unsubscribe, new PID, long turn finished once",
    );
    const a = await run("blocked", 0);
    await until(() => a.events.some((e) => e.type === "message.delta"));
    const b = await run("peer", 1);
    assert.equal(a.workerPid, b.workerPid);
    await assert.rejects(a.client.close(), KernelCloseTimeoutError);
    await finish(b);
    persist.resolve();
    await until(() => pool.stats().active === 0);
    assert.equal(pool.stats().workers, 1);
    assert.equal(pool.stats().unconfirmedExits, 0);
    assert.equal(seen.size, 37);
    if (errors.length) throw errors[0];
    console.log(
      "PASS native Codex stalled commit, sibling finished and worker exited",
    );
  } finally {
    release.resolve();
    persist.resolve();
    await Promise.allSettled([...live].map((c) => c.close()));
    await pool.close();
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
}
