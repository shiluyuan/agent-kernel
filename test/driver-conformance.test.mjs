// The same assertions run against every compiled backend. This tests the
// real Worker and synthetic peers, not any vendor's model or credentials.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { builtinDrivers, createKernelClient } from "../bindings/node/dist/index.mjs";
import { until } from "./support/worker.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const binary = resolve(process.env.KERNEL_BIN ?? join(root, "target/debug/agent-kernel"));

async function check(t, backend, scenario, adapter) {
  const dir = await mkdtemp(join(tmpdir(), "driver-contract-"));
  const file = join(dir, "worker.json");
  const agentRef = backend === "bridge-v1" || backend.startsWith("acp-") ? "peer" : undefined;
  const program = adapter ?? {
    command: process.execPath,
    args: [join(root, "test/fixtures/driver-conformance.mjs"), backend, scenario],
  };
  const config = {
    timeoutSeconds: 8,
    workspaces: { ws: dir },
    policies: { p: {
      workspaces: ["ws"], backends: [backend], capabilities: ["stream"],
      bridgeAgents: ["peer"], acpAgents: ["peer"],
    } },
    acpAgents: { peer: program },
    bridgeAgents: { peer: {program, capabilities:["stream"]} },
    backends: agentRef ? {} : { [backend]: program },
  };
  await writeFile(file, JSON.stringify(config));
  const events = [];
  let worker;
  try {
    worker = await createKernelClient({binary, config: file, commitEvent: async (event) => { events.push(event); }});
    const request = { executionId:"e", epoch:"epoch", sessionId:"s", runId:"r", backend, agentRef,
      workspaceRef:"ws", policyRef:"p", input:"hello", requiredCapabilities:["stream"] };
    const catalog = await worker.catalog("p", "ws");
    const ack = await worker.preview(request);
    if (backend === "acp-v2" && !catalog.backends.length) {
      assert.equal(ack.valid, false);
      assert.ok(!process.env.REQUIRE_ACP_V2, "expected a Worker compiled with acp-v2");
      return;
    }
    assert.equal(ack.valid,true, JSON.stringify(ack));
    assert.equal((await worker.preview({...request, requiredCapabilities:["approval"]})).valid,false);
    assert.ok(!existsSync(join(dir, "received")));
    await worker.start(request);
    if (scenario === "cancel") {
      await until(() => events.some((e) => e.type === "run.input_accepted"));
      if (backend === "acp-v2") {
        await assert.rejects(worker.cancel("turn"), {kind: "unsupported_capability"});
        await worker.cancel("session");
      } else {
        await worker.cancel();
      }
    }
    const end = await worker.completion;
    const expected = {normal:"succeeded",cancel:"cancelled","bad-handshake":"failed"}[scenario];
    assert.equal(end.data.outcome, expected, JSON.stringify(end));
    assert.equal(end.data.cleanup, "confirmed");
    assert.equal(events.filter((e) => e.type === "run.closed").length, 1);
    assert.equal(events.filter((e) => e.type === "run.input_accepted").length, scenario === "bad-handshake" ? 0 : 1);
    if (scenario === "bad-handshake") assert.ok(!existsSync(join(dir, "received")));
    else if (!adapter) assert.equal(await readFile(join(dir, "received"),"utf8"),"1");
    if (scenario === "normal") {
      const types = events.map((e) => e.type);
      assert.ok(types.indexOf("runtime.session_bound") < types.indexOf("run.input_accepted"));
      assert.deepEqual(types.slice(-2), ["run.native_ended","run.closed"]);
      assert.deepEqual(events.filter((e) => e.type === "message.completed").map((e) => e.data.text),
                       [adapter ? "好的" : "观测 OK"]);
    }
  } finally {
    await worker?.close();
    await rm(dir, {recursive:true, force:true});
  }
}

for (const {backend} of builtinDrivers) {
  test(backend + " observes binding, rejection, execution, cancellation, and retirement", async (t) => {
    for (const scenario of ["normal","bad-handshake","cancel"]) await check(t,backend,scenario);
  });
}

if (process.env.KERNEL_PI_BIN) {
  test("Pi bridge-v1 talks to a synthetic native RPC process", async (t) => {
    await check(t,"bridge-v1","normal",{
      command: resolve(process.env.KERNEL_PI_BIN),
      args: [join(root,"crates/agent-kernel-pi/tests/peer.sh")], env:{CASE:"normal", PATH:"/usr/bin:/bin"},
    });
  });
}
