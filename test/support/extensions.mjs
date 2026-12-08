import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createKernelClient } from "../../bindings/node/index.mjs";
import { endpoint } from "../fixtures/model-endpoint.mjs";
export const root = fileURLToPath(new URL("../../", import.meta.url));
const binary = resolve(
  process.env.KERNEL_BIN ?? join(root, "target/debug/agent-kernel"),
);
export const scope = { policyRef: "bot", workspaceRef: "one" };
export const schema = {
  type: "object",
  properties: { word: { type: "string" } },
  required: ["word"],
  additionalProperties: false,
};
export const tool = {
  kind: "tool",
  id: "lookup",
  description: "Look up a receipt",
  inputSchema: schema,
};
export async function setup(t, verdict = "allow") {
  const dir = await mkdtemp(join(tmpdir(), "ak-ext-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const api = await endpoint("extensions");
  t.after(api.stop);
  const home = join(dir, "home");
  await mkdir(home);
  const base = {
    command: process.execPath,
    args: [join(root, "bridges/sdk-node/bridge.mjs")],
    env: {
      HOME: home,
      PATH: dirname(process.execPath) + ":/usr/bin:/bin",
      DSH_HOME: join(dir, "dsh"),
      DSH_BASE_URL: api.url,
      DEEPSEEK_API_KEY: "loopback",
      ANTHROPIC_BASE_URL: api.url,
      ANTHROPIC_API_KEY: "loopback",
      ENABLE_TOOL_SEARCH: "false",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      NO_PROXY: "127.0.0.1,localhost",
    },
  };
  const config = join(dir, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { one: dir, two: dir },
      policies: {
        bot: {
          extensionRegistry: join(dir, "registry.json"),
          workspaces: ["one", "two"],
          backends: ["codex", "claude", "dsh", "acp-v1"],
          capabilities: [
            "skills",
            "callback-tools",
            "system-prompt",
            "mcp",
            "stream",
            "approval",
          ],
        },
      },
      backends: {
        claude: base,
        dsh: base,
        codex: {
          command: process.execPath,
          args: [join(root, "test/fixtures/codex-peer.mjs")],
        },
        "acp-v1": {
          command: process.execPath,
          args: [join(root, "test/fixtures/acp-mcp.mjs")],
        },
      },
      timeoutSeconds: 35,
    }),
  );
  const events = [],
    calls = [];
  async function open() {
    const c = await createKernelClient({
      binary,
      config,
      invokeTool(req) {
        calls.push(req);
        return verdict === "deny-host"
          ? { status: "denied", error: "Denied" }
          : { status: "succeeded", output: "host-result-41" };
      },
      async commitEvent(e) {
        events.push(e);
        if (e.type === "approval.requested")
          await c.resolveApproval(
            e.data.requestId,
            verdict === "deny" ? "deny" : "allow",
          );
      },
    });
    t.after(() => c.close());
    return c;
  }
  const client = await open();
  const list = (backend = "codex", s = scope) =>
    client.listExtensions({ ...s, backend });
  const spec = (backend, extensions) => ({
    ...scope,
    backend,
    extensions,
    executionId: "ex",
    epoch: "1",
    runId: "r",
    sessionId: "s",
    input: backend === "codex" ? "callback" : "Use lookup once.",
    requiredCapabilities: [],
    ...(backend === "dsh"
      ? { model: "deepseek-v4-flash" }
      : backend === "claude"
        ? { model: "claude-sonnet-4-6" }
        : {}),
  });
  const apply = (r, change) => client.applyExtension(scope, r, change);
  async function add(definition, r = 0) {
    await apply(r, { op: "put", definition });
    await apply(r + 1, { op: "setEnabled", id: definition.id, enabled: true });
  }
  return { dir, client, api, events, calls, list, spec, apply, add, open };
}
