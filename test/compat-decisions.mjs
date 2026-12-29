// Run with a local, trusted pre-migration bindings directory, including its
// compiled policies. Both clients receive the same synthetic, offline inputs.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

if (!process.argv[2]) throw Error("Expected previous bindings directory");
async function load(dir) {
  const modules = await Promise.all([
    "node/agent-bundle", "node/runtime-profile", "node/runtime-route",
    "host/workspace-validation", "host/results-tasks", "host/supervisor-checks",
  ].map(name => import(pathToFileURL(resolve(dir, name + ".mjs")))));
  return Object.assign({}, ...modules);
}
const old = await load(process.argv[2]), next = await load("bindings");
const counts = {};
async function run(api, operation) {
  try {
    return { value: await operation(api) };
  } catch (error) {
    return { error: error.code ?? error.name, message: error.message };
  }
}
async function compare(name, operation) {
  counts[name] = (counts[name] ?? 0) + 1;
  const expected = await run(old, operation), actual = await run(next, operation);
  assert.deepEqual(actual, expected, name + " #" + counts[name]);
}

const profile = { backend: "dsh", workspaceRef: "工作区", policyRef: "p", model: "model" };
const bundle = {
  kind: "agent-kernel.agent-bundle", schemaVersion: "agent.bundle/v1",
  id: "review", version: "1", displayName: "复核", profile,
  resources: [{ kind: "dataset", ref: "data", revision: "2" }],
  permissions: { allow: ["read"] }, events: { detail: "full" },
  capabilities: { tools: [{ name: "lookup", transport: "callback" }] },
  triggers: [{ type: "manual", enabled: false }],
};
const inputs = [
  undefined, null, false, true, 0, -1, 1.5, Number.MAX_SAFE_INTEGER, 2 ** 53, NaN, 1n,
  "", " ", "\u0085", "\ufeff", "中文", "high", "🙂".repeat(128), "🙂".repeat(129),
  {}, [], Array(1), ["a"], ["a", "a"], ["a", "b"], [{ name: "x", transport: "mcp" }],
];
for (const value of inputs) {
  for (const field of ["backend", "sessionId", "modelRef", "agentRef", "skills", "extensions",
    "reasoningEffort", "tools", "requiredCapabilities", "extensionRevision"]) {
    await compare("profile", api => JSON.stringify(api.createRuntimeProfile({
      ...profile, sessionId: "s", ownerId: "o", [field]: value,
    })));
  }
  for (const candidate of [
    ...Object.keys(bundle).map(field => ({ ...bundle, [field]: value })),
    { ...bundle, profile: { ...profile, requiredCapabilities: value } },
    { ...bundle, capabilities: { tools: value } },
    { ...bundle, permissions: { allow: value } },
    { ...bundle, triggers: [{ type: "a", enabled: value }] },
    { ...bundle, resources: [{ ...bundle.resources[0], access: value }] },
  ]) {
    await compare("bundle", api => api.exportAgentBundle(candidate));
    await compare("preview", api => api.previewAgentBundle(candidate, { availableTools: [] }));
  }
}

for (const mode of [undefined, "queue", "send", "insert", "other"]) {
  for (let mask = 0; mask < 512; mask++) {
    const input = { clientRequestId: "req", mode, text: mask & 1 ? "" : "你好",
      references: mask & 2 ? [{ resourceId: "f", version: "1" }] : [],
      skills: mask & 4 ? [{ skillId: "s", version: "1" }] : [],
      modelId: mask & 8 ? "m" : undefined, resumeRunId: mask & 16 ? "r" : undefined,
      required: mask & 32 ? ["pinnedConfig"] : [],
      expectedConfigRevision: mask & 64 ? "c" : undefined,
      useMemory: mask & 128 ? false : undefined, revise: mask & 256 ? {} : undefined,
    };
    await compare("turn", api => api.validateTurn(input));
  }
}

// Compare rejection order, reference identity and well-formed UTF-16 limits.
// Explicit undefined in a reference is not a serializable selection.
const edge = [...inputs, "x\0", "\ud800", "🚀".repeat(10000), "🚀".repeat(10001)];
const control = { runId: "r", clientRequestId: "id" };
const ref = { resourceId: "r", version: "1" };
const proposal = { name: "skill", useWhen: "ready", steps: ["s"], outputs: ["o"], acceptance: ["a"] };
for (const value of edge) {
  for (const field of ["text","skills","references","required","modelId","clientRequestId","resumeRunId","useMemory"]) {
    await compare("input", api => api.validateTurn({ text: "ok", clientRequestId: "id", [field]: value }));
  }
  for (const items of [[value], [ref, { ...ref, selectionId: value }], [{ ...ref, extra: value }]]) {
    await compare("references", api => api.validateTurn({ text: "", clientRequestId: "id", references: items }));
  }
  for (const request of [
    { type: value }, { type: "cancel", runId: value }, { type: "cancel", extra: value },
    { type: "approve", optionId: value, requestId: "id" },
    { type: "answer", answers: value, requestId: "id" },
    { type: "steer", text: value, expectedTurnId: "t" },
    { type: "steer", text: "hi", expectedTurnId: value },
  ]) await compare("control", api => api.validateControl({ ...control, ...request }));
}
const skillStore = {
  results: { delivery: () => ({ status: "succeeded", delivery: "complete" }) },
  supervisor: { source: () => ({ runId: "r" }), saveDraft: (_s, _id, data) => data.proposal },
};
for (const value of [...inputs, Array(64).fill("s"), Array(65).fill("s")]) {
  for (const key of [...Object.keys(proposal), "parameters", "requiredTools", "extra"]) {
    await compare("draft", api => api.deliveryChecks({ store: skillStore }, () => {})
      .draftSkill({ ownerId: "o", sessionId: "s" }, { ...control, proposal: { ...proposal, [key]: value } }));
  }
}
for (const size of [1, 2, 64, 65]) {
  for (const unique of [false,true]) {
    const skills = Array.from({ length: size }, (_, i) => ({ skillId: unique ? String(i) : "s", version: String(i) }));
    const references = skills.map(({ version }) => ({ ...ref, selectionId: unique ? version : "s" }));
    for (const list of [{ skills }, { references }])
      await compare("identity", api => api.validateTurn({ text: "hi", clientRequestId: "id", ...list }));
  }
}

const scope = { ownerId: "o", sessionId: "s" };
for (const status of ["running", "succeeded", "interrupted", "cancelled", "failed"]) {
  for (const task of ["succeeded", "pending", "cancelled", "failed"]) {
    for (let mask = 0; mask < 128; mask++) {
      const query = async sql => sql.includes("AS answered")
        ? [{ status, run_id: "r", lease_key: "l", answered: mask & 1, unknown_tool: mask & 2, unavailable: mask & 4 }]
        : [{ task_id: "t", lease_key: "l", status: task, required: mask & 8, current_ms: 2,
          deadline_at: mask & 16 ? 1 : 3, input_id: mask & 32 ? "i" : null, answer_ref: mask & 64 ? "{}" : null }];
      await compare("delivery", api => api.checkDelivery(query, scope, "r", "clock"));
    }
  }
}

for (let mask = 0; mask < 64; mask++) {
  const ref = { resourceId: "a", version: "1" };
  const store = { results: {
    delivery: () => ({ status: mask & 1 ? "running" : "succeeded", delivery: mask & 2 ? "complete" : "partial" }),
    listVersions: () => mask & 4 ? [{ ...ref, bytes: mask & 8 ? 1 : 0, mediaType: "text" }] : [],
  } };
  const requirements = () => ({
    revision: "v", files: [{ ...ref, id: "artifact", mediaType: mask & 16 ? "text" : "pdf" }],
    criteria: [{ id: "quality", state: mask & 32 ? "passed" : "waiting" }],
  });
  await compare("report", api => api.deliveryChecks({ store, requirements }, () => {}).checkDelivery(scope, "r"));
}

for (const limit of [1, 2, 3]) {
  await compare("routes", async api => {
    const route = revision => api.createRuntimeProfile({ ...profile, ...scope, revision });
    const mux = api.createRouteMultiplexer({
      profile: route("a"), maxLanes: 3, maxPerSession: limit,
      createRoute: ({ lease }) => ({ request: () => lease.revision }),
    });
    const log = [], lanes = [];
    for (let i = 0; i < 50; i++) {
      if (i % 11 === 0) await mux.rotate(route("r" + i));
      if (i % 3 === 0) await lanes.shift()?.cancel();
      try {
        const lane = await mux.open({ sessionId: "s" + (i % 2), executionId: "e" + (i % 3) });
        lanes.push(lane);
        log.push(await lane.request({}));
      } catch (error) {
        log.push(error.code);
      }
      log.push(mux.stats().lanes.map(({ executionId }) => executionId));
    }
    await mux.close();
    return log;
  });
}
console.log("matched", counts);

if (process.argv.includes("--bench")) {
  const clients = [old, next].map(api => {
    const input = { ...profile, ...scope, reasoningEffort: "high" };
    const saved = api.createRuntimeProfile(input);
    const mux = api.createRouteMultiplexer({ profile: saved, createRoute: () => ({ request: v => v }) });
    return {
      bundle: () => api.validateAgentBundle(bundle),
      profile: () => api.createRuntimeProfile(input),
      reuse: () => api.runtimeProfileOptions(saved),
      async cycle() {
        const lane = await mux.open({ executionId: "x" });
        assert.equal(await lane.request("x"), "x");
        await lane.close();
      },
      close: mux.close,
    };
  });
  for (const key of ["bundle", "profile", "reuse", "cycle"]) {
    const count = key === "cycle" ? 500 : 2000;
    const samples = [[], []];
    for (let round = 0; round < 8; round++) {
      for (const side of [round % 2, 1 - round % 2]) {
        const invoke = clients[side][key];
        const start = performance.now();
        for (let i = 0; i < count; i++) {
          if (key === "cycle") await invoke();
          else invoke();
        }
        if (round > 0) samples[side].push((performance.now() - start) * 1000 / count);
      }
    }
    console.log(key, samples.map(a => a.sort((a, b) => a - b)[3].toFixed(2)), "μs/op");
  }
  await Promise.all(clients.map(api => api.close()));
}
