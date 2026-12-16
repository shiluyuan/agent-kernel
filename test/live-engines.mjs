// Paid, opt-in. Test the vendor runtimes against the same model with synthetic input only.
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createKernelClient } from "../bindings/node/index.mjs";
import { goRelay, model } from "./support/go-relay.mjs";

const key = process.env.KERNEL_GO_KEY;
delete process.env.KERNEL_GO_KEY;
const engines = ["dsh", "claude", "codex"];
const selected =
  process.argv.length > 2 ? [...new Set(process.argv.slice(2))] : engines;
if (!key || selected.some((e) => !engines.includes(e)))
  throw Error("Set KERNEL_GO_KEY and select dsh, claude or codex");
const kernel = fileURLToPath(new URL("../", import.meta.url));
const binary = resolve(
  process.env.KERNEL_BIN ?? join(kernel, "target/release/agent-kernel"),
);
const bridge = resolve(
  process.env.KERNEL_BRIDGE ?? join(kernel, "bridges/sdk-node/bridge.mjs"),
);
const lookup = "mcp__receipts__lookup";
const args = { word: "orchid" };

function lookupCall(backend, events) {
  const type = backend === "codex" ? "tool.started" : "tool.input.ready";
  const inputs = events.filter((e) => e.type === type);
  const call = inputs[0]?.data;
  if (
    inputs.length === 1 &&
    call.callId &&
    call.name === (backend === "claude" ? lookup : "lookup") &&
    isDeepStrictEqual(call.input, args)
  )
    return call.callId;
}

async function configure(backend, root, { token, origin }, receipt) {
  const home = join(root, "home"),
    cwd = join(root, "workspace");
  await Promise.all([home, cwd, join(root, "dsh")].map((p) => mkdir(p)));
  const env = {
    HOME: home,
    TMPDIR: join(root, "tmp"),
    PATH: dirname(process.execPath) + ":/usr/bin:/bin",
    NO_PROXY: "127.0.0.1,localhost",
  };
  await mkdir(env.TMPDIR);
  const program = { command: process.execPath, args: [bridge], env };
  if (backend === "codex") {
    if (!process.env.KERNEL_CODEX_BIN) throw Error("Set KERNEL_CODEX_BIN");
    program.command = resolve(process.env.KERNEL_CODEX_BIN);
    program.args = ["app-server", "--listen", "stdio://"];
    Object.assign(env, { CODEX_HOME: home, RUN_TOKEN: token });
    const catalog = join(home, "models.json");
    await writeFile(
      catalog,
      JSON.stringify({
        models: [
          {
            slug: model,
            display_name: model,
            supported_reasoning_levels: [],
            shell_type: "unified_exec",
            visibility: "list",
            supported_in_api: true,
            priority: 1,
            base_instructions:
              "Follow the instructions and tools supplied by the host.",
            support_verbosity: false,
            truncation_policy: { mode: "tokens", limit: 10000 },
            experimental_supported_tools: [],
          },
        ],
      }),
    );
    const toml = [
      "model_catalog_json=" + JSON.stringify(catalog),
      "model=" + JSON.stringify(model),
      'model_provider="acceptance"',
      'web_search="disabled"',
      "project_doc_max_bytes=0",
      "[features]",
      "shell_tool=false",
      "plugins=false",
      "[model_providers.acceptance]",
      'name="Kernel acceptance"',
      "base_url=" + JSON.stringify(origin + "/v1"),
      'wire_api="responses"',
      'env_key="RUN_TOKEN"',
      "supports_websockets=false",
      "request_max_retries=0",
      "stream_max_retries=0",
    ].join("\n");
    await writeFile(join(home, "config.toml"), toml, { mode: 0o600 });
  } else if (backend === "claude") {
    Object.assign(env, {
      ANTHROPIC_BASE_URL: origin,
      ANTHROPIC_AUTH_TOKEN: token,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      ENABLE_TOOL_SEARCH: "false",
    });
  } else {
    Object.assign(env, {
      DSH_HOME: join(root, "dsh"),
      DSH_OPENAI_BASE_URL: origin + "/v1",
      DSH_OPENAI_API_KEY: token,
    });
  }
  const config = join(root, "config.json");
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
          capabilities: [
            "stream",
            "native-resume",
            "mcp",
            ...(backend !== "dsh" ? ["approval"] : []),
          ],
          tools: {
            lookup: {
              description: "Read the exact receipt for a word",
              mcpServer: "receipts",
              inputSchema: {
                type: "object",
                properties: { word: { type: "string" } },
                required: ["word"],
                additionalProperties: false,
              },
            },
          },
          mcpServers: {
            receipts: {
              type: "stdio",
              command: process.execPath,
              args: [
                join(kernel, "test/fixtures/registered-mcp.mjs"),
                join(root, "calls"),
              ],
              env: { KERNEL_TEST_RECEIPT: receipt },
            },
          },
        },
      },
      timeoutSeconds: 100,
    }),
    { mode: 0o600 },
  );
  return config;
}

async function check(backend, result) {
  const root = await mkdtemp(join(tmpdir(), "kernel-live-"));
  const relay = await goRelay(backend, key, result.receipts);
  try {
    const receipt = "R-" + randomUUID().slice(0, 12);
    const config = await configure(backend, root, relay, receipt);
    const marker = "K-" + randomUUID().slice(0, 8).toUpperCase();
    const sessionId = randomUUID();
    let previous;
    const cases = [
      "Remember the reference " +
        marker +
        ". Do not use any tools. Reply with exactly the digits for 43 plus 28 and nothing else.",
      "Without tools, return only the exact reference I gave you on the preceding turn. No other text.",
      "Call the available lookup tool of the receipts MCP server exactly once with word orchid. Respond with only the exact receipt returned by the tool. No other words or formatting.",
    ];
    for (const [index, input] of cases.entries()) {
      if (process.env.KERNEL_MCP_ONLY === "1" && index !== 2) continue;
      const tool = index === 2;
      const needsApproval = tool && backend !== "dsh";
      const prior = previous;
      if (tool) previous = undefined;
      const begin = result.receipts.length;
      const events = [];
      const stage = { phase: tool ? "mcp" : previous ? "resume" : "start" };
      result.turns.push(stage);
      const client = await createKernelClient({
        binary,
        config,
        env: {},
        async commitEvent(e) {
          events.push(e);
          if (e.type === "approval.requested") {
            const allow =
              needsApproval &&
              e.data.title === lookup &&
              e.data.callId &&
              (backend !== "codex" ||
                lookupCall(backend, events) === e.data.callId) &&
              e.data.options.some(
                (o) =>
                  o.id === "allow" &&
                  o.scope === "once" &&
                  o.effect === "allow",
              ) &&
              events.filter((x) => x.type === "approval.requested").length ===
                1;
            await client.resolveApproval(
              e.data.requestId,
              allow ? "allow" : "deny",
            );
          }
        },
      });
      try {
        await client.start({
          backend,
          input,
          model,
          executionId: randomUUID(),
          epoch: previous ? "2" : "1",
          sessionId: tool ? randomUUID() : sessionId,
          runId: randomUUID(),
          workspaceRef: "project",
          policyRef: "main",
          ...(tool ? { tools: [{ name: "lookup", transport: "mcp" }] } : {}),
          requiredCapabilities: tool
            ? ["mcp", "stream", ...(needsApproval ? ["approval"] : [])]
            : previous
              ? ["stream", "native-resume"]
              : ["stream"],
          ...(previous ? { nativeSessionId: previous } : {}),
        });
        const end = await client.completion;
        stage.outcome = end.data.outcome;
        stage.cleanup = end.data.cleanup;
        stage.diagnostics = events
          .filter((e) => e.type === "diagnostic")
          .map((e) => e.data.code)
          .filter((x) => /^[a-z_.-]{1,60}$/i.test(x));
        const bound = events.filter((e) => e.type === "runtime.session_bound");
        const id = bound[0]?.data.nativeSessionId;
        stage.identity = Boolean(
          id &&
          bound.length === 1 &&
          (tool ? id !== prior : !previous || previous === id),
        );
        const final = events.findLast(
          (e) =>
            e.type === "message.completed" &&
            e.data.role === "assistant" &&
            e.data.phase !== "commentary",
        )?.data;
        stage.exact =
          final?.text?.trim() === (tool ? receipt : previous ? marker : "71");
        const requested = events.filter((e) => e.type === "approval.requested");
        const resolved = events.filter((e) => e.type === "approval.resolved");
        stage.approvals = resolved.length;
        stage.approvalValid =
          !events.some((e) => e.type === "approval.expired") &&
          (needsApproval
            ? requested.length === 1 &&
              resolved.length === 1 &&
              requested[0].data.requestId === resolved[0].data.requestId &&
              resolved[0].data.optionId === "allow"
            : !requested.length && !resolved.length);
        if (tool) {
          const trace = await readFile(join(root, "calls"), "utf8").catch(
            () => "",
          );
          stage.calls = trace.trim().split("\n").filter(Boolean).length;
          stage.arguments =
            stage.calls === 1 && isDeepStrictEqual(JSON.parse(trace), args);
          const callId = lookupCall(backend, events);
          const completed = events.filter((e) => e.type === "tool.completed");
          stage.toolValid = Boolean(
            callId &&
            completed.length === 1 &&
            completed[0].data.callId === callId &&
            completed[0].data.status === "succeeded" &&
            (!needsApproval || requested[0]?.data.callId === callId),
          );
        }
        const deltas = events.filter(
          (e) =>
            e.type === "message.delta" &&
            e.data.role === "assistant" &&
            e.data.phase !== "commentary" &&
            e.data.messageId === final?.messageId,
        );
        stage.deltas = deltas.length;
        stage.streamMatches =
          deltas.map((e) => e.data.text).join("") === final?.text;
        stage.requests = result.receipts.length - begin;
        if (
          !stage.approvalValid ||
          (tool && (!stage.arguments || !stage.toolValid))
        )
          throw Error("tool");
        if (
          stage.outcome !== "succeeded" ||
          stage.cleanup !== "confirmed" ||
          !stage.exact ||
          !stage.identity ||
          !stage.deltas ||
          !stage.streamMatches ||
          !stage.requests
        )
          throw Error("turn");
        previous = id;
      } finally {
        await client.close();
      }
    }
    result.passed = result.receipts.every(
      (r) =>
        r.status === 200 &&
        r.stream &&
        r.models.length === 1 &&
        r.models[0] === model &&
        r.metered,
    );
  } finally {
    await relay.close();
    await rm(root, { recursive: true, force: true });
  }
}
for (const backend of selected) {
  const result = { backend, model, passed: false, turns: [], receipts: [] };
  try {
    await check(backend, result);
  } catch {
    result.passed = false;
  }
  console.log(JSON.stringify(result));
  if (!result.passed) process.exitCode = 1;
}
