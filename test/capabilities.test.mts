import assert from "node:assert/strict";
import test from "node:test";
import {
  extensionCapabilities,
  requireCapabilities,
  resolveCapabilities,
} from "../bindings/host/dist/index.mjs";

const scope = { botId: "bot:测试/一", conversationId: "room/1", mode: "chat" };
const version = "private-policy-" + "v".repeat(512);
const ref = (kind, id) => ({ kind, id });
const runtime = { ...ref("runtime", "go:本机/一"), label: "本机 Worker" };
const model = {
  ...ref("model", runtime.id),
  label: "模型 Model",
  active: true,
  description: "仅测试",
  requires: [runtime],
};
const issue = (state, code = "LIMIT") => ({
  state,
  code,
  message: "本轮不可用",
});
const resolve = (items, overrides = {}) =>
  resolveCapabilities({ scope, version, items, ...overrides });
const request = (report, selected, overrides = {}) => ({
  scope,
  revision: report.revision,
  selected,
  ...overrides,
});
const invalid = (fn) => assert.throws(fn, { code: "INVALID_CAPABILITIES" });

test("projects public fields at every level without leaking version, paths or credentials", () => {
  const secret = "secret-never-copy";
  const extra = { credential: secret, headers: { Authorization: secret } };
  const inputs = [
    { ...runtime, ...extra, issues: [{ ...issue("disabled"), ...extra }] },
    { ...model, requires: [{ ...runtime, ...extra }], ...extra },
  ];
  const report = resolve(inputs, { scope: { ...scope, ...extra } });
  assert.deepEqual(report.scope, scope);
  assert.deepEqual(Object.keys(report).sort(), ["items", "revision", "scope"]);
  assert.deepEqual(report.items[0].issues, [issue("disabled")]);
  assert.deepEqual(report.items[1].requires, [ref(runtime.kind, runtime.id)]);
  assert.equal(report.items[1].label, model.label);
  assert.equal(report.items[1].description, model.description);
  assert.equal(report.items[1].active, true);
  assert.equal(report.items[1].state, "blocked");
  assert.match(report.revision, /^[a-f0-9]{64}$/);
  assert(!JSON.stringify(report).includes(secret));
  assert(!JSON.stringify(report).includes(version));
  inputs[1].requires[0].id = "changed";
  assert.equal(report.items[1].requires[0].id, runtime.id);
  assert.equal(inputs[0].state, undefined);
});

test("revision is stable for unordered sets and binds all public decisions, scope and private version", () => {
  const a = issue("disabled"),
    b = issue("unavailable");
  const third = { kind: "tool", id: "__proto__", label: "回执" };
  const first = { ...runtime, issues: [a, b] };
  const second = { ...model, requires: [runtime, third] };
  const report = resolve([first, second, third]);
  const reordered = resolve([
    third,
    { ...second, requires: [third, runtime, third] },
    { ...first, issues: [b, a, a] },
  ]);
  assert.equal(reordered.revision, report.revision);
  assert.equal(reordered.items[0].id, "__proto__");
  assert.equal(report.items[0].state, "disabled");
  assert.equal(report.items[1].state, "blocked");
  const data = [first, second, third];
  for (const overrides of [
    { version: "different-policy" },
    { scope: { ...scope, mode: "task" } },
    { scope: { ...scope, botId: "other" } },
    { scope: { ...scope, conversationId: "other" } },
  ])
    assert.notEqual(resolve(data, overrides).revision, report.revision);
  for (const change of [
    { active: false },
    { label: "other" },
    { description: "other" },
    { requires: [runtime] },
    { id: "other" },
    { kind: "skill" },
    { issues: [issue("blocked")] },
  ])
    assert.notEqual(
      resolve([first, { ...second, ...change }, third]).revision,
      report.revision,
    );
  assert.notEqual(
    resolve([
      { ...first, issues: [a, { ...b, message: "新原因" }] },
      second,
      third,
    ]).revision,
    report.revision,
  );
  assert.equal(
    resolve([{ ...first, path: "/private" }, second, third]).revision,
    report.revision,
  );
});

test("propagates missing, cyclic and unavailable dependencies without blocking unrelated items", () => {
  const item = (id, ...requirements) => ({
    kind: "skill",
    id,
    label: id,
    requires: requirements.map((id) => ref("skill", id)),
  });
  const report = resolve([
    item("outer", "cycle-a"),
    item("cycle-a", "cycle-b"),
    item("cycle-b", "cycle-a"),
    item("self", "self"),
    item("missing", "absent"),
    item("indirect", "missing"),
    item("ok"),
    item("uses-ok", "ok"),
    { ...item("off"), issues: [issue("unavailable")] },
    { ...item("blocked", "off"), issues: [issue("disabled")] },
  ]);
  const byId = new Map(report.items.map((item) => [item.id, item]));
  for (const id of ["outer", "cycle-a", "cycle-b", "self"]) {
    assert.equal(byId.get(id).state, "blocked");
    assert.equal(byId.get(id).issues[0].code, "DEPENDENCY_CYCLE");
  }
  assert.equal(byId.get("missing").issues[0].code, "DEPENDENCY_MISSING");
  assert.equal(byId.get("indirect").issues[0].code, "DEPENDENCY_NOT_READY");
  assert.equal(byId.get("off").state, "unavailable");
  assert.equal(byId.get("blocked").state, "blocked");
  assert.equal(byId.get("uses-ok").state, "ready");
  for (const item of report.items.filter((item) => item.state !== "ready")) {
    assert.throws(() => requireCapabilities(report, request(report, [item])), {
      code: "CAPABILITY_NOT_READY",
    });
  }
});

test("handles a 20,000-node dependency chain iteratively in both evaluation and admission", () => {
  const rows = Array.from({ length: 20_000 }, (_, i) => ({
    kind: "model",
    id: String(i),
    label: "模型",
    requires: i ? [ref("model", String(i - 1))] : [],
  }));
  const first = rows[0],
    last = rows.at(-1);
  rows.reverse();
  const ok = resolve(rows);
  requireCapabilities(ok, request(ok, [last]));
  first.requires.push(ref("model", last.id));
  assert.equal(resolve(rows).items[0].issues[0].code, "DEPENDENCY_CYCLE");
});

test("guards the entire explicit selection against the freshly resolved server report", () => {
  const disabled = {
    kind: "skill",
    id: "held",
    label: "已停用",
    active: true,
    issues: [issue("disabled")],
  };
  const report = resolve([runtime, { ...model, active: false }, disabled]);
  const check = (selected, overrides) =>
    requireCapabilities(report, request(report, selected, overrides));
  check([model]);
  check([]);
  for (const change of [
    { botId: "other" },
    { conversationId: "other" },
    { mode: "task" },
  ])
    assert.throws(() => check([model], { scope: { ...scope, ...change } }), {
      code: "CAPABILITY_SCOPE_MISMATCH",
    });
  assert.throws(() => check([model], { revision: "stale" }), {
    code: "CAPABILITY_REVISION_MISMATCH",
  });
  assert.throws(() => check([model, ref("tool", runtime.id)]), {
    code: "CAPABILITY_NOT_FOUND",
  });
  assert.throws(() => check([model, { ...disabled, state: "ready" }]), {
    code: "CAPABILITY_NOT_READY",
  });
  invalid(() => check([model, model]));
  invalid(() => check(undefined));
  invalid(() => check([null]));
  const corrupted = structuredClone(report);
  corrupted.items[2].state = "ready";
  invalid(() => requireCapabilities(corrupted, request(corrupted, [disabled])));
});

test("rejects duplicate identities and malformed decisions without exposing input in errors", () => {
  for (const change of [
    { kind: "prompt" },
    { id: " " },
    { label: 42 },
    { active: "true" },
    { description: {} },
    { issues: [{ ...issue("ready") }] },
    { issues: null },
    { issues: [{ ...issue("blocked"), code: "" }] },
    { requires: [null] },
    { requires: [{ kind: "tool", id: 42 }] },
    { requires: new Array(1) },
  ])
    invalid(() => resolve([{ ...runtime, ...change }]));
  invalid(() => resolve([runtime, { ...runtime, label: "duplicate" }]));
  invalid(() => resolve([{ kind: "runtime", id: "invalid" }]));
  invalid(() => resolve(null));
  invalid(() => resolve([], { version: " " }));
  invalid(() => resolve([], { scope: { ...scope, mode: "unknown" } }));
  invalid(() => resolve([], { scope: { ...scope, botId: "" } }));
});

const ext = (kind, id, extra = {}) => ({
  kind,
  id,
  enabled: true,
  available: true,
  tools: kind === "tool" ? [id] : [],
  requiredTools: [],
  description: "secret description",
  reason: "secret failure",
  definition: { token: "secret token" },
  ...extra,
});

test("projects listExtensions summaries, drops prompts, resolves business tool names and preserves bot defaults", () => {
  const inputs = extensionCapabilities({
    botDefaults: ["review", "notes", "removed", "prompt"],
    items: [
      ext("skill", "review", { requiredTools: ["read", "write", "lookup"] }),
      ext("mcp", "notes", { tools: ["read", "write"] }),
      ext("tool", "lookup"),
      ext("prompt", "prompt"),
      ext("skill", "unavailable", { available: false }),
    ],
  });
  assert.equal(inputs.length, 4);
  assert(!JSON.stringify(inputs).includes("secret"));
  assert.deepEqual(inputs[0].requires, [
    ref("mcp", "notes"),
    ref("tool", "lookup"),
  ]);
  assert.deepEqual(
    inputs.map((x) => x.active),
    [true, true, false, false],
  );
  assert.deepEqual(
    resolve(inputs).items.map((x) => x.state),
    ["ready", "ready", "ready", "unavailable"],
  );
});

test("missing, ambiguous or disabled tool providers fail closed", () => {
  const skill = ext("skill", "review", { requiredTools: ["lookup"] });
  const lookup = ext("tool", "lookup");
  const duplicate = ext("mcp", "tools", { tools: ["lookup"] });
  for (const [providers, code] of [
    [[], "TOOL_PROVIDER_MISSING"],
    [[lookup, duplicate], "TOOL_PROVIDER_AMBIGUOUS"],
    [[{ ...lookup, enabled: false }], "DEPENDENCY_NOT_READY"],
  ]) {
    const [item] = resolve(
      extensionCapabilities({ items: [skill, ...providers] }),
    ).items;
    assert.equal(item.state, "blocked");
    assert.equal(item.issues[0].code, code);
  }
  invalid(() => extensionCapabilities({ items: [lookup, lookup] }));
  invalid(() =>
    extensionCapabilities({ items: [{ ...skill, requiredTools: null }] }),
  );
  invalid(() => extensionCapabilities({ items: [{ ...lookup, enabled: 1 }] }));
});

test(
  "a live Kernel registry revision change invalidates an earlier bot selection",
  { skip: !process.env.KERNEL_BIN },
  async (t) => {
    const {
      setup,
      scope: registry,
      tool,
    } = await import("./support/extensions.mjs");
    const x = await setup(t);
    const query = { ...registry, backend: "codex", botRef: "reviewer" };
    await x.add(tool);
    await x.apply(2, {
      op: "setBotDefaults",
      botRef: query.botRef,
      extensions: [tool.id],
    });
    async function current() {
      const catalog = await x.client.listExtensions(query);
      return resolve(extensionCapabilities(catalog), {
        version: String(catalog.revision),
      });
    }
    const first = await current();
    assert.equal(first.items[0].active, true);
    requireCapabilities(first, request(first, [tool]));
    await x.apply(3, { op: "setEnabled", id: tool.id, enabled: false });
    const fresh = await current();
    assert.equal(fresh.items[0].state, "disabled");
    assert.throws(() => requireCapabilities(fresh, request(first, [tool])), {
      code: "CAPABILITY_REVISION_MISMATCH",
    });
    assert.throws(() => requireCapabilities(fresh, request(fresh, [tool])), {
      code: "CAPABILITY_NOT_READY",
    });
  },
);

test("managed selection authorizes the complete dependency set in catalog order", async () => {
  const { managedRegistry } = await import("../bindings/host/dist/supervisor-capabilities.mjs");
  const approved = [];
  const items = [
    ext("skill", "compose", { requiredTools: ["lookup", "lookup"] }),
    ext("mcp", "server", { tools: ["lookup", "lookup"] }),
  ];
  for (const item of items) item.toJSON = () => { throw Error("raw catalog entry"); };
  const registry = managedRegistry(
    () => ({
      client: { listExtensions: () => ({ revision: 7, items }) },
      query: { workspaceRef: "w", policyRef: "p", backend: "dsh" },
      botId: "writer", policyVersion: "1",
    }),
    (_s, action, p) => {
      if (action === "useCapability") approved.push(p.id);
    },
    () => true,
  );
  const session = { sessionId: "s", actorId: "a", ownerId: "o" };
  const { revision, items: result } = await registry.listCapabilities(session);
  const tool = ref("mcp", "server");
  const skill = ref("skill", "compose");
  assert.deepEqual(result[0].requires, [tool]);
  await assert.rejects(
    registry.bindCapabilities(session, { revision, selected: [skill] }),
    { code: "CONFLICT" },
  );
  assert.deepEqual(approved, []);
  const binding = await registry.bindCapabilities(session, { revision, selected: [tool, skill] });
  assert.deepEqual(approved, ["compose", "server"]);
  assert.deepEqual(binding.extensions, ["server", "compose"]);
  assert.equal(binding.extensionRevision, 7);
});
