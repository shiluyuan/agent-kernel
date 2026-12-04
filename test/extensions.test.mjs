import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  writeFile,
  readFile,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createKernelClient } from "../bindings/node/index.mjs";
import { endpoint } from "./fixtures/model-endpoint.mjs";
const root = fileURLToPath(new URL("../", import.meta.url)),
  binary = resolve(
    process.env.KERNEL_BIN ?? join(root, "target/debug/agent-kernel"),
  );
const scope = { policyRef: "bot", workspaceRef: "one" };
const schema = {
  type: "object",
  properties: { word: { type: "string" } },
  required: ["word"],
  additionalProperties: false,
};
const tool = {
  kind: "tool",
  id: "lookup",
  description: "Look up a receipt",
  inputSchema: schema,
};
async function setup(t, verdict = "allow") {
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
test("registry revisions survive restarts, isolate workspaces, reject conflicts and block stale launches", async (t) => {
  const x = await setup(t);
  const peer = await x.open();
  await x.apply(0, { op: "put", definition: tool });
  assert.equal((await x.list()).items[0].reason, "disabled");
  const results = await Promise.allSettled(
    [x.client, peer].map((c) =>
      c.applyExtension(scope, 1, {
        op: "setEnabled",
        id: "lookup",
        enabled: true,
      }),
    ),
  );
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.ok(
    ["registry_busy", "revision_conflict"].includes(
      results.find((r) => r.status === "rejected").reason.kind,
    ),
  );
  assert.deepEqual(
    (await x.list("codex", { ...scope, workspaceRef: "two" })).items,
    [],
  );
  assert.equal(
    (await peer.listExtensions({ ...scope, backend: "claude" })).items[0].route,
    "host-mcp",
  );
  await x.apply(2, { op: "setEnabled", id: "lookup", enabled: false });
  await assert.rejects(
    peer.start({ ...x.spec("codex", ["lookup"]), extensionRevision: 2 }),
    { kind: "revision_conflict" },
  );
  await assert.rejects(peer.start(x.spec("codex", ["lookup"])), {
    kind: "extension_disabled",
  });
  await x.apply(3, {
    op: "put",
    definition: { ...tool, description: "Edited" },
  });
  assert.equal((await x.list()).items[0].enabled, false);
  await x.apply(4, { op: "remove", id: "lookup" });
  assert.deepEqual((await x.list()).items, []);
  assert.equal((await stat(join(x.dir, "registry.json"))).mode & 0o777, 0o600);
});
for (const [backend, kind, verdict] of [
  ["codex", "tool", "allow"],
  ["dsh", "tool", "allow"],
  ["dsh", "mcp", "allow"],
  ["claude", "tool", "allow"],
  ["claude", "tool", "deny"],
  ["claude", "mcp", "allow"],
  ["acp-v1", "tool", "allow"],
  ["acp-v1", "tool", "deny-host"],
  ["acp-v1", "mcp", "allow"],
]) {
  test(
    backend + " registered " + kind + " " + verdict + " via the public client",
    async (t) => {
      const x = await setup(t, verdict),
        trace = join(x.dir, "calls");
      const def =
        kind === "tool"
          ? tool
          : {
              kind: "mcp",
              id: "receipts",
              description: "Look up receipts",
              server: {
                type: "stdio",
                command: process.execPath,
                args: [join(root, "test/fixtures/registered-mcp.mjs"), trace],
                env: { EXAMPLE_SECRET: "private-marker" },
              },
              tools: [
                {
                  name: "lookup",
                  description: tool.description,
                  inputSchema: schema,
                },
              ],
            };
      await x.add(def);
      const catalog = await x.list(backend);
      assert.equal(catalog.items[0].available, true);
      assert.ok(!JSON.stringify(catalog).includes("private-marker"));
      await x.client.start({
        ...x.spec(backend, [def.id]),
        extensionRevision: 2,
      });
      const end = await x.client.completion;
      assert.equal(end.data.outcome, "succeeded", JSON.stringify(end.data));
      if (kind === "mcp") {
        assert.deepEqual(JSON.parse((await readFile(trace, "utf8")).trim()), {
          word: "hello",
        });
        assert.equal(x.calls.length, 0);
      } else {
        assert.equal(x.calls.length, verdict === "deny" ? 0 : 1);
        if (x.calls.length) assert.equal(x.calls[0].tool, "lookup");
      }
      if (backend === "claude" || backend === "dsh")
        assert.equal(
          x.api.requests.some((r) => r.receivedOutput),
          verdict === "allow",
        );
      if (backend === "acp-v1")
        assert.ok(
          x.events.some((e) =>
            e.data.text?.includes(
              verdict === "allow" ? "host-result-41" : "Denied",
            ),
          ),
        );
    },
  );
}
test("skills retain native and portable modes and enforce selected dependencies", async (t) => {
  const x = await setup(t),
    base = join(x.dir, "receipt");
  await mkdir(base);
  const path = join(base, "SKILL.md");
  await writeFile(path, "portable-skill-proof");
  await x.add({
    kind: "skill",
    id: "review",
    description: "Review instructions",
    path,
    instructionsOnly: true,
    requiredTools: ["lookup"],
  });
  assert.equal(
    (await x.list("dsh")).items[0].reason,
    "required_tool_unavailable",
  );
  await x.add(tool, 2);
  assert.equal(
    (await x.list("codex")).items.find((i) => i.id === "review").route,
    "native-skill",
  );
  await assert.rejects(
    x.client.start(x.spec("dsh", ["review"])),
    /required_tool_not_selected/,
  );
  await x.client.start(x.spec("dsh", ["review", "lookup"]));
  assert.equal((await x.client.completion).data.outcome, "succeeded");
  assert.ok(x.api.requests.some((r) => r.skillSeen && r.receivedOutput));
  await writeFile(join(base, "helper.sh"), "# asset");
  assert.equal(
    (await x.list("dsh")).items.find((i) => i.id === "review").available,
    false,
  );
});
test("disable can drain or cancel only active runs using the extension, including rapid re-enable", async (t) => {
  const x = await setup(t);
  await x.add(tool);
  const saved = await x.client.getExtension(scope, "lookup");
  assert.deepEqual(saved, { revision: 2, enabled: true, definition: tool });
  const active = await x.open(),
    other = await x.open();
  await active.start({
    ...x.spec("codex", ["lookup"]),
    input: "hold",
    executionId: "selected",
  });
  await other.start({
    ...x.spec("codex", []),
    input: "hold",
    executionId: "unrelated",
  });
  const wait = async (pred) => {
    const deadline = Date.now() + 7000;
    while (!pred()) {
      assert.ok(Date.now() < deadline, "worker did not reach expected state");
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  await wait(
    () => x.events.filter((e) => e.type === "run.input_accepted").length === 2,
  );
  await x.apply(2, { op: "setEnabled", id: "lookup", enabled: false });
  assert.ok(!x.events.some((e) => e.type === "run.closed"));
  await x.apply(3, {
    op: "setEnabled",
    id: "lookup",
    enabled: false,
    stopActive: true,
  });
  await x.apply(4, { op: "setEnabled", id: "lookup", enabled: true });
  const end = await active.completion;
  assert.equal(end.data.outcome, "cancelled");
  assert.equal(end.data.reason, "extension_stopped");
  assert.equal(end.data.cleanup, "confirmed");
  assert.ok(
    !x.events.some(
      (e) => e.type === "run.closed" && e.executionId === "unrelated",
    ),
  );
  await other.cancel();
  await other.completion;
});

test("registered templates are isolated, revisioned and rendered once in user input", async (t) => {
  const x = await setup(t);
  const template = {id: "style", kind: "prompt", description: "Output style",
    parts: ["Template proof:", {parameter:"lang"}, " / ", {parameter:"lang"}]};
  await x.add(template);
  await x.add({id:"tail",kind:"prompt",description:"Footer",parts:["End of instructions"]}, 2);
  const query = {...scope, backend:"codex", includePrompts:true};
  assert.deepEqual((await x.list()).items, []);
  const catalog = await x.client.listExtensions(query);
  const style = catalog.items.find(i => i.id === "style");
  assert.deepEqual(style.parameters, ["lang"]);
  assert.equal(style.route, "user-prompt");
  assert.ok(!JSON.stringify(catalog).includes("Template proof:"));
  assert.equal((await x.client.listExtensions({...query, workspaceRef:"two"})).items.length, 0);
  const spec = {...x.spec("codex", ["style", "tail"]), input:"原问题", systemPrompt:"Host policy",
    extensionRevision:catalog.revision, promptValues:{style:{lang:"中文 {{literal}}"}}};
  await assert.rejects(x.client.start({...spec, promptValues:{}}), /prompt_parameters_mismatch/);
  await assert.rejects(x.client.start({...spec, promptValues:{style:{lang:"ok",unused:"typo"}}}), /prompt_parameters_mismatch/);
  await assert.rejects(x.client.start({...spec, extensions:["tail"]}), /prompt_not_selected/);
  await x.client.start(spec);
  assert.equal((await x.client.completion).data.outcome, "succeeded");
  const answer = x.events.find(e => e.type === "message.completed");
  assert.deepEqual(JSON.parse(answer.data.text), {developerInstructions:"Host policy",
    text:"Template proof:中文 {{literal}} / 中文 {{literal}}\n\nEnd of instructions\n\n原问题"});
  const fresh = await x.open();
  const edited = await fresh.applyExtension(scope, catalog.revision, {op:"put",definition:{...template,parts:["updated"]}});
  await assert.rejects(fresh.start(spec), {kind:"revision_conflict"});
  await assert.rejects(fresh.start({...spec, extensionRevision:edited.revision}), {kind:"extension_disabled"});
});

test("DSH receives a selected prompt and skill alongside callback and stdio MCP tools", async t => {
  const x = await setup(t);
  const directory = join(x.dir, "instructions");
  const path = join(directory, "SKILL.md");
  await mkdir(directory);
  await writeFile(path, "portable-skill-proof");
  const trace = join(x.dir, "combined-mcp-call");
  const definitions = [
    { kind: "prompt", id: "format", description: "Response format", parts: ["Output format = ", { parameter: "format" }] },
    { ...tool, id: "annotate", description: "Annotate a receipt" },
    { kind: "mcp", id: "notes", description: "Notes service",
      server: { type: "stdio", command: process.execPath, args: [join(root, "test/fixtures/registered-mcp.mjs"), trace] },
      tools: [{name:"lookup", description:tool.description, inputSchema:schema}] },
    { kind: "skill", id: "review", description: "Review notes", path, instructionsOnly:true, requiredTools:["lookup","annotate"] },
  ];
  for (const [i, def] of definitions.entries()) await x.add(def, i*2);
  const catalog = await x.client.listExtensions({ ...scope, backend:"dsh", includePrompts:true });
  assert.ok(catalog.items.length === 4 && catalog.items.every(i => i.available));
  await x.client.start({
    ...x.spec("dsh", definitions.map(d => d.id)), extensionRevision:catalog.revision,
    promptValues: {format:{format:"brief-table"}}, systemPrompt:"integration-persona",
  });
  assert.equal((await x.client.completion).data.outcome, "succeeded");
  assert.deepEqual(JSON.parse((await readFile(trace,"utf8")).trim()), {word:"hello"});
  assert.ok(x.api.requests.some(r => r.skillSeen && r.hostInstruction && r.formatSeen && r.receivedOutput &&
    r.tools.some(n => n.endsWith("lookup")) && r.tools.some(n => n.endsWith("annotate"))));
});

test("bot defaults survive workers and resolve only in the selected bot and workspace", async t => {
  const x = await setup(t);
  const botRef = "reviewer";
  const query = { ...scope, backend: "codex", botRef, includePrompts: true };
  const set = (rev, bot, extensions) =>
    x.apply(rev, { op: "setBotDefaults", botRef: bot, extensions });
  await x.add(tool);
  await x.add({ kind: "prompt", id: "format", description: "Output style", parts: ["Template proof: brief"] }, 2);
  await set(4, botRef, ["format", "lookup"]);
  await assert.rejects(set(4, "writer", ["lookup"]), { kind: "revision_conflict" });
  await set(5, "writer", ["lookup"]);
  const peer = await x.open();
  assert.deepEqual((await peer.listExtensions(query)).botDefaults, ["format", "lookup"]);
  assert.deepEqual((await peer.listExtensions({ ...query, workspaceRef: "two" })).botDefaults, []);
  const spec = { ...x.spec("codex"), botRef, input: "Template proof: inspect", systemPrompt: "role" };
  async function textFor(client, overrides) {
    await client.start({ ...spec, ...overrides });
    assert.equal((await client.completion).data.outcome, "succeeded");
    return JSON.parse(x.events.filter(e => e.type === "message.completed").at(-1).data.text).text;
  }
  assert.equal(await textFor(peer, {}), "Template proof: brief\n\nTemplate proof: inspect");
  assert.equal(await textFor(await x.open(), { extensions: [] }), "Template proof: inspect");
  assert.equal(await textFor(await x.open(), { extensions: ["lookup"] }), "Template proof: inspect");
  await x.apply(6, { op: "setEnabled", id: "lookup", enabled: false });
  for (const bot of [botRef, "writer"])
    await assert.rejects(x.client.start({ ...spec, botRef: bot }), { kind: "extension_disabled" });
  assert.equal(await textFor(await x.open(), { extensions: [] }), "Template proof: inspect");
  await x.apply(7, { op: "remove", id: "format" });
  assert.deepEqual((await x.client.listExtensions(query)).botDefaults, ["format", "lookup"]);
  await set(8, botRef, ["lookup"]);
  await set(9, botRef, []);
  assert.deepEqual((await x.client.listExtensions({ ...query, botRef: "writer" })).botDefaults, ["lookup"]);
  await assert.rejects(set(10, botRef, ["lookup"]), { kind: "extension_disabled" });
  await assert.rejects(set(10, botRef, ["missing"]));
  assert.equal(await textFor(x.client, {}), "Template proof: inspect");
});
