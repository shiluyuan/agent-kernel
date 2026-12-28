import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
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
    const client = await import("../bindings/node/client.mjs");
    assert.equal(typeof client.createKernelClient, "function");
    assert.ok(loaded.length <= 8, loaded.join("\n"));
    loaded.length = 0;
    const host = await import("../bindings/host/core.mjs");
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
    const root = await import(new URL("index.mjs", dir));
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
    for (const [name, { required }] of Object.entries(variants)) {
      const path = new URL("../bindings/" + binding + "/" + name + "-policy.wasm", import.meta.url);
      const module = new WebAssembly.Module(readFileSync(path));
      assert.deepEqual(WebAssembly.Module.imports(module), []);
      const api = new WebAssembly.Instance(module).exports;
      for (const symbol of required) assert.equal(typeof api[symbol], "function", symbol);
    }
  }
});
