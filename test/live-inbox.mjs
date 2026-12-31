// Opt-in, billable. A new random marker enters through the durable inbox
// while the model waits on a real host tool. The tool reply carries a different marker.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createAgentHost,
  createWorkspaceService,
  openSqliteStore,
} from "../bindings/host/dist/index.mjs";
import { createKernelClient } from "../bindings/node/dist/index.mjs";

const { KERNEL_LIVE_CONFIG: config, KERNEL_MODEL: model } = process.env;
const backend = process.argv[2] ?? "dsh";
// For --deferred use a policy with prompt-injection disabled. Merely
// omitting a required capability does not turn off a negotiated feature.
const native = !process.argv.includes("--deferred");
assert.ok(config && model && ["dsh", "codex"].includes(backend));
const scope = { ownerId: "test", actorId: "actor", sessionId: randomUUID() };
const reference = randomUUID().slice(0, 12),
  update = randomUUID().slice(0, 12);
const store = await openSqliteStore(":memory:");
const errors = [];
let service,
  calls = 0,
  launches = 0;
const signal = AbortSignal.timeout(180000);
const request = { sessionId: scope.sessionId, clientRequestId: randomUUID() };
const receipt = () => service.call(scope, "getReceipt", request);
const host = await createAgentHost({
  store,
  configure: () => ({
    clientOptions: {
      config,
      binary: resolve(process.env.KERNEL_BIN ?? "target/release/agent-kernel"),
    },
    execution: {
      backend,
      model,
      workspaceRef: "project",
      policyRef: "default",
      tools: [{ name: "lookup", transport: "callback" }],
      requiredCapabilities: [
        "stream",
        "callback-tools",
        ...(native ? ["prompt-injection"] : []),
      ],
    },
  }),
  createClient(options) {
    launches++;
    return createKernelClient(options);
  },
  onError: (e) => errors.push(e.code ?? e.name),
  async invokeTool(call) {
    assert.equal(++calls, 1);
    assert.equal(call.tool, "lookup");
    const insert = {
      ...request,
      mode: "insert",
      text: "Also include this exact reference in the same final answer: " + update,
    };
    const accepted = await service.call(scope, "submitTurn", insert);
    assert.equal(accepted.state, "submitted");
    const duplicate = await service.call(scope, "submitTurn", insert);
    assert.equal(duplicate.clientRequestId, accepted.clientRequestId);
    assert.equal(duplicate.runId, accepted.runId);
    await service.flush();
    if (native) {
      for (let i = 0; i < 100 && (await receipt()).state === "submitted"; i++)
        await sleep(20, undefined, { signal });
    }
    return { status: "succeeded", output: reference };
  },
});
service = createWorkspaceService({
  host,
  authorize: () => true,
  pollMs: 600_000,
  onError: (e) => errors.push(e.code ?? e.name),
});
try {
  const { runId } = await host.start(scope, {
    input:
      "Call lookup exactly once with word orchid. Reply with the exact receipt and any additional reference I send you in this turn.",
    clientRequestId: randomUUID(),
  });
  const events = [];
  let after = 0;
  for (;;) {
    const page = await host.history(scope, { after });
    events.push(...page.events.filter((e) => e.runId === runId));
    after = page.cursor;
    if (!page.hasMore && !page.active) break;
    if (!page.hasMore) await sleep(50, undefined, { signal });
  }
  assert.deepEqual(errors, []);
  assert.equal(launches, 1);
  assert.equal(calls, 1);
  const end = await receipt();
  assert.equal(end?.state, native ? "applied" : "expired");
  assert.equal(events.at(-1)?.data.status, "succeeded");
  const reply = events
    .filter((e) => e.type === "message.completed" && e.data.role === "assistant")
    .at(-1)?.data.text;
  assert.ok(reply?.includes(reference), "missing tool receipt");
  assert.equal(reply.includes(update), native, "inbox receipt disagrees with reply");
  assert.deepEqual(await store.operations.queued(scope), []);
  console.log(
    JSON.stringify({ backend, model, calls, launches, delivery: end.state, verified: true }),
  );
} finally {
  await service.close();
  await host.close();
  await store.close();
}
