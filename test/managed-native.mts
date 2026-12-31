// Real engines, fresh Host process per turn, local model responses only.
// Uses only a private loopback endpoint, synthetic credentials and fresh workspaces.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AgentApp } from "../bindings/node/dist/managed/index.mjs";
import { replyToEngine, sendTextResponse } from "./fixtures/responses-stream.mjs";
import { goRuntime } from "./support/go-runtime.mjs";

const repo = resolve(process.env.KERNEL_SOURCE_ROOT ?? process.cwd());
const binary = process.env.AGENT_KERNEL_HOST ?? join(repo, "target/debug/agent-kernel-host");
const codex = process.env.KERNEL_CODEX_BIN ?? join(repo, "bridges/codex-cli/node_modules/.bin/codex");

async function check(backend) {
  const home = await mkdtemp(join(tmpdir(), "kernel-managed-engine-"));
  const root = join(home, "app");
  const config = join(home, "worker.json");
  const deployment = join(home, "deployment.json");
  const db = join(home, "history.sqlite");
  const token = randomUUID();
  const inputs = [randomUUID(), randomUUID()];
  const outputs = [randomUUID(), randomUUID()];
  // In a buffered Responses stream the entire turn can arrive in one
  // burst, before the Host has committed its first page of events.
  if (backend === "codex") outputs[0] += "中😀文!".repeat(256);
  const instruction = "Use the test receipt. " + randomUUID();
  const session = randomUUID();
  let expected = 0, calls = 0, failure;
  const server = createServer(async (req, res) => {
    try {
      const auth = req.headers.authorization ?? req.headers["x-api-key"];
      if (auth !== "Bearer " + token && auth !== token) {
        res.writeHead(403).end();
        return;
      }
      let raw = "";
      req.setEncoding("utf8");
      for await (const part of req) raw += part;
      const body = JSON.parse(raw);
      const history = JSON.stringify(body.messages ?? body.input ?? []);
      if (!history.includes(inputs[expected])) {
        res.writeHead(422).end();
        return;
      }
      assert.equal(calls, expected, "unexpected duplicate dispatch");
      if (backend === "dsh") {
        assert.equal(body.model, "deepseek-v4.1-flash");
        assert.equal(body.reasoning?.effort, "medium");
      }
      assert.ok(raw.includes(instruction), "system instructions did not reach the engine");
      if (expected === 1) {
        assert.ok(history.includes(inputs[0]), "lost the original user message");
        assert.ok(history.includes(outputs[0]), "lost the original assistant reply");
      }
      calls++;
      if (backend === "codex" && !expected) {
        const text = outputs[0];
        sendTextResponse(res, body.model, text, randomUUID(), Array.from(text));
      } else {
        replyToEngine({ body, res }, outputs[expected]);
      }
    } catch (err) {
      failure ??= err;
      res.writeHead(500).end();
    }
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const relay = { token, origin: "http://127.0.0.1:" + server.address().port,
      model: "deepseek-v4.1-flash" };
    const { program, cwd } = await goRuntime(backend, home, relay,
      join(repo, "bridges/sdk-node/dist/bridge.mjs"), codex);
    const capabilities = ["stream", "native-resume", "system-prompt"];
    await mkdir(root);
    await writeFile(join(root, "AGENTS.md"), instruction);
    await writeFile(join(root, "agent.yaml"), JSON.stringify({
      apiVersion: "agent.app/v1", id: "native", version: "1.0.0", profileRef: "test",
      requires: capabilities,
    }));
    await writeFile(config, JSON.stringify({
      modelGateways: { local: { baseUrl: relay.origin + "/v1", protocol: "openai-responses" } },
      modelProfiles: { test: { model: relay.model, gateway: "local", reasoningEfforts: ["medium"] } },
      workspaces: { project: cwd }, backends: { [backend]: program },
      policies: { read: { backends: [backend], workspaces: ["project"],
        codexSandbox: "read-only", capabilities } }, timeoutSeconds: 45,
    }), { mode: 0o600 });
    await writeFile(deployment, JSON.stringify({
      id: "test", owner: "offline", config, backend, identityDomain: "fixture",
      revision: "1", workspaceRef: "project", policyRef: "read",
      ...(backend === "dsh" ? { modelRef: "test", reasoningEffort: "medium" } : {}),
      grants: Object.fromEntries(capabilities.map((c) => [c, "native"])),
    }));
    for (; expected < 2; expected++) {
      const app = await AgentApp.load(root, { binary, deployment, db });
      try {
        const request = { requestId: randomUUID(), input: inputs[expected] };
        const run = await app.start(session, request);
        const receipt = await run.result();
        if (failure) throw failure;
        if (receipt.status !== "succeeded") {
          const codes = [];
          for await (const e of run.events(0)) codes.push([e.type, e.data?.code]);
          console.error({ backend, expected, calls, codes });
        }
        assert.equal(receipt.status, "succeeded", backend);
        assert.equal(receipt.text.trim(), outputs[expected]);
        const replay = await app.start(session, request);
        assert.equal(replay.created, false);
        assert.deepEqual(await replay.result(), receipt);
        const events = [];
        for await (const event of replay.events()) events.push(event);
        assert.equal(events.filter((e) => e.type === "run.status").length, 1);
        assert.equal(events.at(-1).sequence, receipt.cursor);
        const pieces = events.filter((e) => e.type === "message.delta");
        assert.equal(pieces.map((e) => e.data.text).join(""), outputs[expected]);
        assert.ok(events.every((e, i) => !i || e.sequence === events[i-1].sequence + 1));
        assert.ok(events.every((e) => e.runId === run.runId));
        assert.equal(calls, expected + 1);
      } finally {
        await app.close();
      }
    }
    console.log(JSON.stringify({ backend, model: "loopback", calls, sessions: 1,
      freshHosts: 2, verified: ["instructions", "native resume", "deduplication", "replay"] }));
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(home, { recursive: true, force: true });
  }
}

for (const backend of ["codex", "dsh", "claude"]) {
  try { await check(backend); }
  catch (err) { console.error(backend, err); process.exitCode = 1; }
}
