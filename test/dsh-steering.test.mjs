import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { installSteering } from "../bridges/sdk-node/dsh-host-plugin.mjs";

test("DSH steering reaches the same agent once at tool and stop boundaries", async (t) => {
  const calls = [];
  let queue = [{ id: "one", text: "/literal" }];
  const server = createServer((req, res) => {
    calls.push([req.url, req.headers.authorization]);
    res.end(JSON.stringify(queue));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const listeners = {};
  const ctx = { on: (name, fn) => (listeners[name] = fn) };
  installSteering(ctx, {
    AGENT_KERNEL_DSH_STEER_PORT: server.address().port,
    AGENT_KERNEL_DSH_STEER_TOKEN: "private",
  });
  const inbox = [];
  const agent = { steer: (item) => inbox.push(item) };
  const enter = async () => ({ kind: "enter", messages: inbox.slice() });
  const step = listeners["agent/pre-step"];
  const stop = listeners["agent/turn-stopping"];
  const initial = await step({ agent }, enter);
  assert.deepEqual(initial.messages, [
    {
      id: "one",
      role: "user",
      source: { kind: "user" },
      content: [{ type: "text", text: "/literal" }],
    },
  ]);
  assert.deepEqual(await step({ agent: {} }, enter), await enter());
  await stop({ agent: {} });
  queue = [{ id: "two", text: "correction" }];
  await stop({ agent });
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].id, "two");
  queue.push({ id: "three", text: "late" });
  const tail = await step({ agent }, enter);
  assert.deepEqual(
    tail.messages.map((item) => item.id),
    ["two", "three"],
  );
  assert.deepEqual(calls, [
    ["/v1/steer/step", "Bearer private"],
    ["/v1/steer/stop", "Bearer private"],
    ["/v1/steer/step", "Bearer private"],
  ]);
});
