import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";

test("single-turn SDK and Host core do not evaluate optional subsystems", async () => {
  const loaded = [];
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      if (url.startsWith("file:") && url.endsWith(".mjs")) loaded.push(url);
      return nextLoad(url, context);
    },
  });
  try {
    const client = await import("../bindings/node/dist/client.mjs");
    assert.equal(typeof client.createKernelClient, "function");
    assert.ok(loaded.length <= 8, loaded.join("\n"));
    loaded.length = 0;
    const host = await import("../bindings/host/dist/core.mjs");
    assert.equal(typeof host.createAgentHost, "function");
    assert.ok(loaded.length <= 11, loaded.join("\n"));
    assert.ok(!loaded.some(path => /workspace-service|store-sql|memory-bank/.test(path)));
  } finally {
    hooks.deregister();
  }
});

test("subpath imports and root exports share function identities", async () => {
  for (const binding of ["node", "host"]) {
    const dir = new URL("../bindings/" + binding + "/", import.meta.url);
    const pkg = JSON.parse(readFileSync(new URL("package.json", dir)));
    const root = await import(new URL("dist/index.mjs", dir));
    for (const [key, entry] of Object.entries(pkg.exports)) {
      if (key === ".") continue;
      const mod = await import(new URL(entry.import, dir));
      for (const [name, value] of Object.entries(mod)) {
        assert.equal(value, root[name], key + " " + name);
      }
    }
  }
});

test("the publisher and the runtime agree on every required Wasm export", async () => {
  const { policyLayout } = await import("../scripts/policy-layout.mjs");
  for (const [binding, variants] of Object.entries(policyLayout)) {
    const manifest = new URL("../bindings/" + binding + "/package.json", import.meta.url);
    const { files } = JSON.parse(readFileSync(manifest, "utf8"));
    const runtimeFiles = readdirSync(new URL("dist/", manifest));
    assert.deepEqual(
      runtimeFiles.filter(file => file.endsWith("-policy.wasm")).sort(),
      Object.keys(variants).map(name => name + "-policy.wasm").sort(),
      binding + " must ship exactly the active policies, even in a dirty build directory",
    );
    assert.ok(files.includes("dist"), binding + " must publish its dist runtime");
    for (const [name, { required }] of Object.entries(variants)) {
      const path = new URL("../bindings/" + binding + "/dist/" + name + "-policy.wasm", import.meta.url);
      const module = new WebAssembly.Module(readFileSync(path));
      assert.deepEqual(WebAssembly.Module.imports(module), []);
      const api = new WebAssembly.Instance(module).exports;
      for (const symbol of required) assert.equal(typeof api[symbol], "function", symbol);
    }
  }
});

test("the Host policy owns runtime admission without a Node adapter", async () => {
  const { createDecider } = await import("../bindings/host/dist/rust-policy.mjs");
  const manager = createDecider("manager");
  assert.equal(manager("init", 1), null);
  const lease = manager("open", [
    { scope: "owner/session", actor: "actor", profile: "profile" }, false,
  ]);
  assert.equal(manager("ready", [lease, false]), null);
  assert.deepEqual(manager("stats", null), {
    sessions: 1, opening: 0, active: 1, closed: false,
  });
  manager("release", lease);
  assert.equal(manager("stats", null).sessions, 0);
});

test("paired Wasm profiles reject mismatches, duplicated roles and stale bodies", async () => {
  const { checkPolicy, pairedPolicies } = await import("../scripts/policy-layout.mjs");
  const load = role => readFileSync(new URL("../bindings/" + role + "/dist/kernel-policy.wasm", import.meta.url));
  const node = load("node"), host = load("host");
  assert.ok(pairedPolicies(node, host));
  assert.ok(!pairedPolicies(host, node));
  assert.ok(!pairedPolicies(host, host));
  assert.ok(!pairedPolicies(node, host.subarray(0, -1)));
  for (const [name, bytes] of Object.entries({ node, host })) {
    const module = new WebAssembly.Module(bytes);
    const api = new WebAssembly.Instance(module).exports;
    const [stamp] = WebAssembly.Module.customSections(module, "agent-kernel.pair.v1");
    assert.equal(stamp.byteLength, 32);
    checkPolicy(name, "kernel", api);
    assert.throws(() => checkPolicy(name === "node" ? "host" : "node", "kernel", api), /profile|missing Rust policy export/);
  }
  node[100] ^= 1;
  assert.ok(!pairedPolicies(node, host));
});

test("SDK preflight rejects a same-version Host without the selected adapter policy", async () => {
  const { verifySdkPolicy } = await import("../scripts/component-versions.mjs");
  const current = await import("../bindings/host/dist/rust-policy.mjs");
  verifySdkPolicy(current, { claude: true, dsh: true });
  const old = {
    ...current,
    createDecider: name => name === "routing"
      ? () => ({ activity: { tool_progress: true }, patches: ["policy"] })
      : current.createDecider(name),
  };
  assert.throws(() => verifySdkPolicy(old, { claude: true }), /Claude/);
  assert.throws(() => verifySdkPolicy(old, { dsh: true }), /DSH/);
});
