import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createKernelClient } from "../bindings/node/dist/index.mjs";
import { root, setup, tool } from "./support/extensions.mjs";

for (const mode of ["cancel", "disconnect"]) {
  test(`MCP ${mode} aborts only its callback and never replays the write`, async (t) => {
    const x = await setup(t);
    await x.add(tool);
    const started = join(x.dir, "started");
    const config = JSON.parse(await readFile(join(x.dir, "config.json"), "utf8"));
    config.timeoutSeconds = 15;
    config.backends["acp-v1"].args = [
      join(root, "test/fixtures/acp-cancel-mcp.mjs"),
      mode,
      started,
    ];
    const path = join(x.dir, "relay.json");
    await writeFile(path, JSON.stringify(config));
    const events = [];
    const calls = [];
    const late = Promise.withResolvers();
    let firstSignal;
    const client = await createKernelClient({
      binary: resolve(process.env.KERNEL_BIN ?? join(root, "target/debug/agent-kernel")),
      config: path,
      commitEvent: (event) => events.push(event),
      async invokeTool(req, signal) {
        calls.push(req);
        if (req.input.word === "first") {
          firstSignal = signal;
          await writeFile(started, "");
          return late.promise;
        }
        for (let i = 0; i < 500 && !firstSignal?.aborted; i++) await wait(10);
        late.resolve({ status: "succeeded", output: "stale" });
        if (!firstSignal?.aborted || signal.aborted) return { status: "failed" };
        return { status: "succeeded", output: "current" };
      },
    });
    t.after(() => client.close());
    await client.start(x.spec("acp-v1", [tool.id]));
    const end = await client.completion;
    assert.equal(end.data.outcome, "succeeded", JSON.stringify(end.data));
    assert.equal(end.data.cleanup, "confirmed");
    assert.deepEqual(calls.map((r) => r.input.word), ["first", "second"]);
    assert.notEqual(calls[0].operationId, calls[1].operationId);
    assert.deepEqual(
      events.filter((e) => e.type === "message.completed").map((e) => e.data.text),
      ["current"],
    );
  });
}
