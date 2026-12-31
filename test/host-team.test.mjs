import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createAgentHost, openSqliteStore } from "../bindings/host/dist/index.mjs";
import { createKernelClient } from "../bindings/node/dist/index.mjs";

test("three members of one room isolate retries, approvals and cancellation even with the same clientRequestId", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "host-team-"));
  const config = join(dir, "kernel.json");
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { project: dir },
      policies: {
        default: {
          workspaces: ["project"],
          backends: ["acp-v1"],
          capabilities: ["approval", "stream"],
        },
      },
      backends: {
        "acp-v1": {
          command: process.execPath,
          args: [resolve(import.meta.dirname, "fixtures/acp-peer.mjs")],
        },
      },
      timeoutSeconds: 30,
    }),
  );
  const store = await openSqliteStore(join(dir, "team.sqlite"));
  const errors = [];
  let workers = 0;
  const host = await createAgentHost({
    store,
    createClient(options) {
      workers++;
      return createKernelClient(options);
    },
    configure: () => ({
      clientOptions: {
        binary:
          process.env.KERNEL_BIN ||
          resolve(import.meta.dirname, "../target/debug/agent-kernel"),
        config,
      },
      execution: {
        backend: "acp-v1",
        workspaceRef: "project",
        policyRef: "default",
        requiredCapabilities: ["approval"],
      },
    }),
    project: (fact) =>
      ["approval.requested", "message.completed"].includes(fact.type)
        ? [fact]
        : [],
    onError: (err) => errors.push(err),
  });
  t.after(async () => {
    await host.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });

  const scopes = ["plan", "build", "review"].map((role) => ({
    ownerId: "local-team",
    sessionId: "team_00000000-0000-4000-8000-000000000001_" + role,
  }));
  const request = { clientRequestId: "shared-key", input: "permissions" };
  const start = (scope) => host.start(scope, request);
  const runs = await Promise.all(scopes.map(start));
  assert.equal(new Set(runs.map((run) => run.runId)).size, 3);
  assert.ok(runs.every((run) => run.created));

  // Wait for actual approval events so cancellation cannot race worker startup.
  const signal = AbortSignal.timeout(20000);
  async function until(scope, check) {
    const events = [];
    for await (const page of host.pages(scope, { signal, interval: 25 })) {
      events.push(...page.events);
      if (check(events, page)) return events;
    }
    assert.fail("timed out: " + scope.sessionId);
  }
  const offers = (events) =>
    events.filter((e) => e.type === "approval.requested");
  const pending = await Promise.all(
    scopes.map((scope) =>
      until(scope, (events) => offers(events).length === 2),
    ),
  );
  const retries = await Promise.all(scopes.map(start));
  for (const [i, retry] of retries.entries())
    assert.deepEqual(retry, { ...runs[i], created: false });
  await assert.rejects(
    host.start(scopes[1], { ...request, input: "changed" }),
    { code: "CONFLICT" },
  );
  await assert.rejects(
    host.start(scopes[1], { ...request, clientRequestId: "next" }),
    { code: "BUSY" },
  );
  await assert.rejects(host.cancel(scopes[0], runs[1].runId), {
    code: "STALE_LEASE",
  });
  await host.cancel(scopes[1], runs[1].runId);
  const settled = (scope) =>
    until(scope, (_, page) => !page.active && !page.hasMore);
  assert.equal((await settled(scopes[1])).at(-1).data.status, "cancelled");
  await Promise.all(
    [0, 2].map(async (i) => {
      assert.equal((await host.history(scopes[i])).active.runId, runs[i].runId);
      const optionId = i === 0 ? "yes" : "no";
      for (const [j, offer] of offers(pending[i]).entries()) {
        await host.resolve(scopes[i], {
          runId: runs[i].runId,
          requestId: offer.data.requestId,
          optionId,
          clientRequestId: "decision-" + j,
        });
      }
      const events = await settled(scopes[i]);
      assert.deepEqual(
        events
          .filter((e) => e.data.role === "assistant")
          .map((e) => e.data.text),
        ["a=" + optionId + ",b=" + optionId],
      );
    }),
  );

  for (const [i, scope] of scopes.entries()) {
    const status = i === 1 ? "cancelled" : "succeeded";
    assert.deepEqual(await start(scope), {
      runId: runs[i].runId,
      created: false,
      status,
    });
    const { events } = await host.history(scope);
    assert.ok(
      events.every(
        (e) => e.sessionId === scope.sessionId && e.runId === runs[i].runId,
      ),
    );
    assert.equal(events.filter((e) => e.data.role === "user").length, 1);
    assert.deepEqual(
      events.filter((e) => e.type === "run.status").map((e) => e.data.status),
      [status],
    );
  }
  assert.equal(workers, 3);
});
