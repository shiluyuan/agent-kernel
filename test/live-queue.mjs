// Opt-in, billable. Pause preparation after the first selection, reorder from
// another request, and prove that only the two remaining prompts reach Codex.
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
assert.ok(config && model, "Set KERNEL_LIVE_CONFIG and KERNEL_MODEL");
const store = await openSqliteStore(":memory:");
const identity = { ownerId: "test", actorId: "user", sessionId: randomUUID() };
const refs = Object.fromEntries(
  ["first", "cancel", "last"].map((k) => [k, randomUUID().slice(0, 12)]),
);
const errors = [],
  replies = [];
const onError = (e) => errors.push(e.code ?? e.name);
let launches = 0,
  pause = false;
const selected = Promise.withResolvers(),
  proceed = Promise.withResolvers();
const host = await createAgentHost({
  store,
  onError,
  configure: () => ({
    clientOptions: {
      config,
      binary: resolve(process.env.KERNEL_BIN ?? "target/release/agent-kernel"),
    },
    execution: {
      backend: "codex",
      workspaceRef: "project",
      policyRef: "default",
      model,
      requiredCapabilities: ["stream"],
    },
  }),
  createClient(options) {
    launches++;
    return createKernelClient({
      ...options,
      async commitEvent(event) {
        await options.commitEvent(event);
        if (event.type === "message.completed" && event.data.phase !== "commentary")
          replies.push(event.data.text.trim());
      },
    });
  },
});
const service = createWorkspaceService({
  host,
  authorize: () => true,
  pollMs: 600_000,
  onError,
  async prepareTurn(_, input, settings) {
    if (pause && input.clientRequestId === "first") {
      selected.resolve();
      await proceed.promise;
    }
    return { settings, input: input.text };
  },
});
const call = (method, params) =>
  service.call(identity, method, { sessionId: identity.sessionId, ...params });
try {
  for (const [clientRequestId, ref] of Object.entries(refs)) {
    const receipt = await call("submitTurn", {
      mode: "queue",
      clientRequestId,
      text: "Reply only with " + ref + ". No tools or formatting.",
    });
    assert.equal(receipt.state, "queued");
  }
  pause = true;
  const pending = service.flush();
  await Promise.race([
    selected.promise,
    pending.then(() => assert.fail("queue was never prepared")),
  ]);
  await call("reorderQueuedTurn", { queueRequestId: "last", beforeRequestId: "first" });
  await call("cancelQueuedTurn", { queueRequestId: "cancel" });
  proceed.resolve();
  await pending;
  assert.equal(launches, 0, "stale queue head was launched");
  const deadline = performance.now() + 180000;
  do {
    assert.ok(performance.now() < deadline, "live queue timeout");
    await service.flush();
    const page = await host.history(identity, { after: 0 });
    assert.deepEqual(errors, []);
    if (!page.active && replies.length === 2) break;
    await sleep(100);
  } while (true);
  assert.deepEqual(replies, [refs.last, refs.first]);
  assert.equal(launches, 2);
  assert.equal((await call("getReceipt", { clientRequestId: "cancel" })).state, "cancelled");
  assert.deepEqual(await store.operations.queued(identity), []);
  console.log(
    JSON.stringify({
      backend: "codex",
      model,
      staleHeadRejected: true,
      reordered: true,
      cancelled: true,
      launches,
    }),
  );
} finally {
  proceed.resolve();
  await service.close();
  await host.close();
  await store.close();
}
