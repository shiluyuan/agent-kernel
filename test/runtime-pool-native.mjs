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
const wireModel = "deepseek-v4.1-flash"; // Protocol alias only. No remote gateway.
const qwen = process.argv.includes("--qwen");
const codes = ["BOX-739", "BOX-284"];
const first = codes.map(
  (code) =>
    "The project receipt is " +
    code +
    ". Reply with the exact project receipt only.",
);
const follow =
  "What is the project receipt from the previous message? Reply with the receipt only.";
const stopPrompt = "Wait until I ask you to continue.";

async function load() {
  if (!qwen)
    return {
      answer: async (prompts) =>
        codes.find((c) => prompts.join(" ").includes(c)),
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
      threads: 3,
    });
    return {
      close: () => llama.dispose(),
      async answer(prompts) {
        const chat = new LlamaChatSession({
          contextSequence: context.getSequence(),
        });
        try {
          const raw = await chat.prompt(prompts.join("\n") + " /no_think", {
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
      const prompts = [];
      let lastUserText;
      for (const u of history)
        if (u.role === "user")
          for (const part of Array.isArray(u.content)
            ? u.content
            : [u.content]) {
            const text = typeof part === "string" ? part : part?.text;
            // Omit agent instructions. The optional model sees only the test's
            // user turns. Each request receives a new, empty inference context.
            if (typeof text === "string") {
              lastUserText = text;
              for (const phrase of [...first, follow, stopPrompt]) {
                if (text.includes(phrase)) prompts.push(phrase);
              }
            }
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
      assert.ok(prompts.includes(first[i]));
      assert.ok(
        lastUserText?.includes(inputs[i].input),
        "Current user turn is missing, stale or misrouted",
      );
      assert.ok(!requests.has(i), "Duplicate model submission");
      requests.set(i, { prompts, res, body, ms: Date.now() - start });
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
  let pool = createRuntimePool({ maxWorkers: 2, idleMs: 90000 }),
    previousPids;
  try {
    const relay = {
      origin: "http://127.0.0.1:" + server.address().port,
      token,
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
        timeoutSeconds: 90,
      }),
      { mode: 0o600 },
    );
    for (round = 1; round <= 5; round++) {
      if (round === 5) {
        await pool.close();
        assert.equal(pool.stats().workers, 0);
        pool = createRuntimePool({ maxWorkers: 2 });
      }
      requests.clear();
      const events = [];
      const store = await openSqliteStore(join(home, "history.sqlite"));
      const host = await createAgentHost({
        store,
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
          clientOptions: { runtimePool: pool, binary, config, env: {} },
          execution: {
            backend,
            model: wireModel,
            workspaceRef: "project",
            policyRef: "main",
            requiredCapabilities: ["stream", "native-resume"],
          },
        }),
      });
      try {
        inputs = first.map((question, i) => {
          const prompt =
            round === 1
              ? question
              : round === 3 && i === 0
                ? stopPrompt
                : follow;
          return {
            clientRequestId: randomUUID(),
            input: `[turn-${round}-${i}] ${prompt}`,
          };
        });
        start = Date.now();
        const runs = await Promise.all(
          scopes.map((s, i) => host.start(s, inputs[i])),
        );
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
        // The endpoint withholds both responses until both sessions are in flight.
        await until(() => requests.size === 2);
        const facts = (i, type) =>
          events.filter((e) => e.runId === runs[i].runId && e.type === type);
        const pids = scopes.map(
          (_, i) => facts(i, "runtime.process_bound")[0].data.pid,
        );
        assert.equal(new Set(pids).size, backend === "claude" ? 2 : 1);
        if (round === 2) assert.deepEqual(pids, previousPids);
        if (round === 5)
          assert.ok(pids.every((pid) => !previousPids.includes(pid)));
        previousPids = pids;
        if (round === 3) {
          await host.cancel(scopes[0], runs[0].runId);
          await until(async () => !(await host.history(scopes[0])).active);
          assert.ok((await host.history(scopes[1])).active);
        }
        for (const i of [0, 1]) {
          const request = requests.get(i),
            cancelled = round === 3 && i === 0;
          if (!cancelled) {
            const answer = await inference.answer(request.prompts);
            assert.equal(
              answer,
              codes[i],
              "Wrong native history or model output",
            );
            reply(request, answer);
          }
          await until(async () => !(await host.history(scopes[i])).active);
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
        console.log(
          JSON.stringify({
            backend,
            round,
            inference: qwen ? "local GGUF" : "fixture",
            activeProcesses: new Set(pids).size,
            requestMs: [0, 1].map((i) => requests.get(i).ms),
          }),
        );
      } finally {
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
    await pool.close();
    server.closeAllConnections();
    server.close();
    await rm(home, { recursive: true, force: true });
  }
}
const inference = await load();
try {
  for (const engine of ["dsh", "claude", "codex"])
    await exercise(engine, inference);
} finally {
  await inference.close();
}
