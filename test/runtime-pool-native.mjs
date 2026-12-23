// Real engines and Rust worker. The default HTTP responder is a local fixture.
// With --qwen each completed request uses fresh, CPU-only GGUF inference on
// the synthetic user history actually sent over the engine's wire protocol.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  createKernelClient,
  createRuntimePool,
} from "../bindings/node/index.mjs";
import { createAgentHost, openSqliteStore } from "../bindings/host/index.mjs";
import { goRuntime } from "./support/go-runtime.mjs";
import { sendTextResponse } from "./fixtures/responses-stream.mjs";

const source = resolve(import.meta.dirname, "..");
const binary = resolve(
  process.env.KERNEL_BIN ?? join(source, "target/release/agent-kernel"),
);
const remote = process.argv.includes("--responses");
const wireModel = remote ? process.env.KERNEL_MODEL : "deepseek-v4.1-flash";
const qwen = process.argv.includes("--qwen");
if (remote && (qwen || process.argv.includes("--faults")))
  throw Error("Run --responses by itself");
const codes = remote
  ? [0, 1].map(() => "BOX-" + randomUUID().slice(0, 8).toUpperCase())
  : ["BOX-739", "BOX-284"];
const first = codes.map(
  (code) =>
    "The project receipt is " +
    code +
    ". Reply with the exact project receipt only.",
);
const follow =
  "What is the project receipt from the previous message? Reply with the receipt only.";

async function load() {
  if (remote) {
    const stream = (
      await import("./support/streamed-receipts.mjs")
    ).receiptRelay(wireModel);
    return { stream, state: stream.state, close() {} };
  }
  if (!qwen)
    return {
      answer: async ({ prompts }) =>
        codes[first.findIndex((prompt) => prompts.includes(prompt))],
      close() {},
    };
  const { getLlama, LlamaLogLevel, LlamaChatSession } = await import(
    process.env.KERNEL_LLAMA_MODULE
      ? pathToFileURL(resolve(process.env.KERNEL_LLAMA_MODULE)).href
      : "node-llama-cpp"
  );
  const llama = await getLlama({
    gpu: false,
    build: "never",
    logLevel: LlamaLogLevel.disabled,
  });
  try {
    const model = await llama.loadModel({
      modelPath: resolve(process.env.KERNEL_QWEN_GGUF),
      useMlock: false,
    });
    const context = await model.createContext({
      contextSize: 2048,
      sequences: 2,
      threads: 3,
    });
    return {
      close: () => llama.dispose(),
      async answer({ prompts, previous }) {
        const chat = new LlamaChatSession({
          contextSequence: context.getSequence(),
        });
        try {
          // Use the original first exchange from the wire for context, keeping
          // its roles separate from the current question. Do not feed the
          // model any expected answers, agent instructions or test metadata.
          if (previous.length)
            chat.setChatHistory([
              { type: "user", text: prompts[0] },
              { type: "model", response: [previous[0]] },
            ]);
          const raw = await chat.prompt(prompts.at(-1) + " /no_think", {
            maxTokens: 40,
            temperature: 0,
            seed: 123,
          });
          return raw.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
        } finally {
          chat.dispose({ disposeSequence: true });
        }
      },
    };
  } catch (e) {
    await llama.dispose();
    throw e;
  }
}

function reply({ res, body }, text) {
  const id = randomUUID();
  if (!body.messages) return sendTextResponse(res, body.model, text, id);
  const message = {
    id,
    role: "assistant",
    type: "message",
    model: body.model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 8, output_tokens: 0 },
  };
  res.writeHead(200, { "content-type": "text/event-stream" });
  const event = (type, payload) =>
    res.write(
      "event: " +
        type +
        "\ndata: " +
        JSON.stringify({ type, ...payload }) +
        "\n\n",
    );
  event("message_start", { message });
  event("content_block_start", {
    index: 0,
    content_block: { type: "text", text: "" },
  });
  event("content_block_delta", {
    index: 0,
    delta: { type: "text_delta", text },
  });
  event("content_block_stop", { index: 0 });
  event("message_delta", {
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 3 },
  });
  event("message_stop", {});
  res.end();
}

async function exercise(backend, inference) {
  const token = randomUUID(),
    errors = [],
    requests = new Map(),
    nativeIds = new Map();
  const home = await mkdtemp(join(tmpdir(), "kernel-pool-"));
  const scopes = codes.map(() => ({
    ownerId: "local",
    sessionId: randomUUID(),
  }));
  let inputs,
    start,
    round = 0;
  const cancelBase = inference.state?.cancelled ?? 0;
  const abortBase = inference.state?.upstreamAborted ?? 0;
  const server = createServer(async (req, res) => {
    try {
      const auth = req.headers.authorization ?? req.headers["x-api-key"];
      if (auth !== "Bearer " + token && auth !== token) {
        res.writeHead(403).end();
        return;
      }
      let raw = "";
      req.setEncoding("utf8");
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw),
        history = body.messages ?? body.input ?? [];
      const prompts = [],
        previous = [];
      let lastUserText;
      for (const u of history)
        if (u.role === "user" || u.role === "assistant")
          for (const part of Array.isArray(u.content)
            ? u.content
            : [u.content]) {
            const text = typeof part === "string" ? part : part?.text;
            if (typeof text !== "string") continue;
            if (u.role === "assistant") {
              if (text.trim()) previous.push(text.trim());
              continue;
            }
            lastUserText = text;
            for (const match of text.matchAll(/\[turn-\d+-\d+\] ([^\n]+)/g))
              prompts.push(match[1].trim());
          }
      if (!prompts.length) {
        res.writeHead(422).end();
        return;
      }
      const matches = codes.filter((code) =>
        JSON.stringify(history).includes(code),
      );
      assert.equal(matches.length, 1, "Missing or crossed session marker");
      const i = codes.indexOf(matches[0]);
      assert.equal(prompts[0], first[i]);
      if (round > 1) {
        assert.equal(
          previous[0],
          codes[i],
          "Missing historical assistant response",
        );
        assert.equal(prompts.at(-1), follow);
      }
      assert.ok(
        lastUserText?.includes(inputs[i].input),
        "Current user turn is missing, stale or misrouted",
      );
      assert.ok(!requests.has(i), "Duplicate model submission");
      requests.set(i, { prompts, previous, res, body, ms: Date.now() - start });
    } catch (e) {
      errors.push(e);
      res.writeHead(500).end();
    }
  });
  async function until(check) {
    for (let i = 0; i < 1500; i++) {
      if (errors.length) throw errors[0];
      if (await check()) return;
      await wait(20);
    }
    throw Error(backend + " timed out on phase " + round);
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  async function generate(i) {
    const request = requests.get(i);
    if (inference.stream) {
      const cancelled = round === 3 && i === 0;
      const answer = await inference.stream(request, cancelled);
      if (cancelled)
        assert.ok(answer.length > 0, "Cancellation needs a visible prefix");
      else assert.ok(answer === codes[i], "Wrong response or native history");
      return;
    }
    const answer = await inference.answer(request);
    assert.equal(answer, codes[i], "Wrong native history or model output");
    if (round !== 3 || i !== 0) return reply(request, answer);
    // Keep the model socket open after delivering a real text delta.
    let paused = false;
    reply(
      {
        ...request,
        res: {
          writeHead: (...args) => request.res.writeHead(...args),
          write(frame) {
            if (!paused) request.res.write(frame);
            if (
              /^event: (response[.]output_text[.]delta|content_block_delta)/.test(
                frame,
              )
            )
              paused = true;
          },
          end() {},
        },
      },
      answer.slice(0, 5),
    );
  }
  let secondary;
  let pool = createRuntimePool({
      maxWorkers: 2,
      idleMs: remote ? 240000 : 90000,
    }),
    previousPids;
  try {
    const relay = {
      origin: "http://127.0.0.1:" + server.address().port,
      token,
      model: wireModel,
    };
    const { program, cwd } = await goRuntime(
      backend,
      home,
      relay,
      join(source, "bridges/sdk-node/bridge.mjs"),
      process.env.KERNEL_CODEX_BIN ??
        join(source, "bridges/codex-cli/node_modules/.bin/codex"),
    );
    const config = join(home, "worker.json");
    await writeFile(
      config,
      JSON.stringify({
        workspaces: { project: cwd },
        backends: { [backend]: program },
        policies: {
          main: {
            backends: [backend],
            workspaces: ["project"],
            codexSandbox: "read-only",
            capabilities: ["stream", "native-resume"],
          },
        },
        timeoutSeconds: remote ? 165 : 90,
      }),
      { mode: 0o600 },
    );
    const coldRound = backend === "dsh" ? 6 : 5;
    for (round = 1; round <= coldRound; round++) {
      const migrating = backend === "dsh" && round === 5;
      if (round === coldRound) {
        await secondary?.close();
        if (secondary) assert.equal(secondary.stats().unconfirmedExits, 0);
        await pool.close();
        assert.equal(pool.stats().unconfirmedExits, 0);
        assert.equal(pool.stats().workers, 0);
        pool = createRuntimePool({ maxWorkers: 2 });
      }
      requests.clear();
      const events = [];
      const store = await openSqliteStore(join(home, "history.sqlite"));
      const openHost = (store, runtimePool, leaseMs) =>
        createAgentHost({
          store,
          leaseMs,
          onError: (e) => errors.push(e),
          createClient: (o) =>
            createKernelClient({
              ...o,
              commitEvent: async (e, signal) => {
                events.push(e);
                await o.commitEvent(e, signal);
              },
            }),
          configure: () => ({
            resume: true,
            clientOptions: { runtimePool, binary, config, env: {} },
            execution: {
              backend,
              model: wireModel,
              workspaceRef: "project",
              policyRef: "main",
              requiredCapabilities: ["stream", "native-resume"],
            },
          }),
        });
      const host = await openHost(store, pool, 60000);
      let peer, peerStore;
      try {
        inputs = first.map((question, i) => {
          const prompt = round === 1 ? question : follow;
          return {
            clientRequestId: randomUUID(),
            input: `[turn-${round}-${i}] ${prompt}`,
          };
        });
        start = Date.now();
        const runs = [];
        if (migrating) {
          // Keep B in flight while a second service asks to resume A. Shared
          // durable state, independent pools and separate native processes.
          runs[1] = await host.start(scopes[1], inputs[1]);
          await until(() => requests.has(1));
          await wait(3200);
          secondary = createRuntimePool({ maxWorkers: 1 });
          peerStore = await openSqliteStore(join(home, "history.sqlite"));
          peer = await openHost(peerStore, secondary, 3000);
          assert.equal(
            (await peer.history(scopes[1])).active?.runId,
            runs[1].runId,
          );
          runs[0] = await peer.start(scopes[0], inputs[0]);
          await until(() => pool.stats().runtimes.some((s) => s.retiring));
          assert.ok(!requests.has(0), "New writer opened before B drained");
          await generate(1);
          await until(() => pool.stats().workers === 0);
        } else {
          runs.push(
            ...(await Promise.all(
              scopes.map((s, i) => host.start(s, inputs[i])),
            )),
          );
        }
        assert.notEqual(runs[0].runId, runs[1].runId);
        assert.equal(
          (await host.start(scopes[0], inputs[0])).runId,
          runs[0].runId,
        );
        await assert.rejects(
          host.start(scopes[0], {
            input: "other",
            clientRequestId: randomUUID(),
          }),
          { code: "BUSY" },
        );
        // Handoff intentionally waits for the old writer before starting A.
        await until(() => requests.size === 2);
        const facts = (i, type) =>
          events.filter((e) => e.runId === runs[i].runId && e.type === type);
        const pids = scopes.map(
          (_, i) => facts(i, "runtime.process_bound")[0].data.pid,
        );
        assert.equal(
          new Set(pids).size,
          backend === "claude" || migrating ? 2 : 1,
        );
        if (round === 2) assert.deepEqual(pids, previousPids);
        if (migrating) {
          assert.notEqual(pids[0], previousPids[0]);
          assert.equal(pids[1], previousPids[1]);
        }
        if (round === coldRound)
          assert.ok(pids.every((pid) => !previousPids.includes(pid)));
        previousPids = pids;
        if (round === 3) {
          await generate(0);
          await until(() =>
            facts(0, "message.delta").some((e) =>
              remote
                ? e.data.text?.length > 0
                : e.data.text === codes[0].slice(0, 5),
            ),
          );
          await host.cancel(scopes[0], runs[0].runId);
          await until(async () => !(await host.history(scopes[0])).active);
          assert.ok((await host.history(scopes[1])).active);
        }
        await Promise.all(
          (migrating ? [0] : round === 3 ? [1] : [0, 1]).map(generate),
        );
        for (const i of [0, 1]) {
          const cancelled = round === 3 && i === 0;
          await until(async () => !(await host.history(scopes[i])).active);
          if (cancelled) assert.equal(facts(i, "message.completed").length, 0);
          const terminal = facts(i, "run.closed");
          assert.equal(terminal.length, 1);
          assert.equal(terminal[0].data.cleanup, "confirmed");
          assert.equal(
            terminal[0].data.outcome,
            cancelled ? "cancelled" : "succeeded",
          );
          const id = facts(i, "runtime.session_bound")[0].data.nativeSessionId;
          if (round === 1) nativeIds.set(i, id);
          else assert.equal(id, nativeIds.get(i));
          if (!cancelled)
            assert.equal(
              facts(i, "message.completed").at(-1)?.data.text,
              codes[i],
            );
        }
        assert.notEqual(nativeIds.get(0), nativeIds.get(1));
        if (remote && round === 3 && inference.state) {
          await until(
            () =>
              inference.state.upstreamAborted > abortBase ||
              inference.state.errors > 0,
          );
          assert.equal(inference.state.cancelled, cancelBase + 1);
          // The caller closes the withheld stream immediately after the first
          // delta. The relay must observe that close and abort the provider
          // request instead of waiting for a hidden final answer.
          assert.ok(
            inference.state.upstreamAborted > abortBase,
            "provider stream was not aborted after host cancellation",
          );
          assert.equal(inference.state.errors, 0);
        }
        console.log(
          JSON.stringify({
            backend,
            round,
            inference: remote ? wireModel : qwen ? "local GGUF" : "fixture",
            migrating,
            activeProcesses: new Set(pids).size,
            requestMs: [0, 1].map((i) => requests.get(i).ms),
          }),
        );
      } finally {
        await peer?.close();
        await peerStore?.close();
        await host.close();
        await store.close();
      }
      if (errors.length) throw errors[0];
    }
    console.log(
      "PASS",
      backend,
      "concurrent sessions, reuse, isolated cancel, warm and cold resume",
    );
  } finally {
    await secondary?.close();
    await pool.close();
    server.closeAllConnections();
    server.close();
    await rm(home, { recursive: true, force: true });
  }
}
const inference = await load();
try {
  if (process.argv.includes("--faults")) {
    const { faults } = await import("./support/native-pool-faults.mjs");
    await faults({
      inference,
      binary,
      wireModel,
      codes,
      first,
      codex:
        process.env.KERNEL_CODEX_BIN ??
        join(source, "bridges/codex-cli/node_modules/.bin/codex"),
    });
  } else {
    for (const engine of ["dsh", "claude", "codex"])
      await exercise(engine, inference);
  }
} finally {
  await inference.close();
}
