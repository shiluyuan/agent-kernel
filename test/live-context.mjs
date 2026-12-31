// Explicit opt-in, billable. Host provides an isolated "project" workspace,
// "default" policy, two models, and an Anthropic Messages route to a harness.
import { verifyJournalRestart } from "./support/journal-restart.mjs";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { createKernelServer, createCanonicalEventLog } from "../bindings/node/dist/index.mjs";

const {
  KERNEL_LIVE_CONFIG: config,
  KERNEL_MODEL: primary,
  KERNEL_SECOND_MODEL: alternate,
  KERNEL_MESSAGES_MODEL: messages,
} = process.env;
assert.ok(config && primary && alternate && primary !== alternate && messages);
const service = createKernelServer({
  config,
  binary: resolve(process.env.KERNEL_BIN ?? "target/release/agent-kernel"),
  maxWorkers: 3,
  maxIdleWorkers: 1,
  idleMs: 180000,
});
const sessionId = randomUUID();
const marker = "M-" + randomUUID().slice(0, 12);
const turns = [];
let previous;
async function turn(backend, model, reasoningEffort, action, reason) {
  const round = turns.length + 1;
  const plan = {
    actorId: "live-synthetic",
    bindingRevision: "v1",
    historyRevision: String(round - 1),
    budget: { maxTokens: 65000, reserveTokens: 2000 },
    turns,
    previous,
  };
  const spec = {
    executionId: randomUUID(),
    runId: randomUUID(),
    epoch: String(round),
    sessionId,
    backend,
    model,
    reasoningEffort,
    policyRef: "default",
    workspaceRef: "project",
    input:
      round === 1
        ? "Remember my project reference " + marker + ". Reply only ACK. Do not use tools."
        : "What was my project reference in my first message? Return just the exact reference. Do not use tools.",
    requiredCapabilities: ["stream"],
    contextPlan: plan,
  };
  const log = createCanonicalEventLog(spec);
  const events = [];
  const c = await service.createClient({
    commitEvent(event) {
      if (log.record(event).accepted) events.push(event);
    },
  });
  try {
    const preview = await c.preview(spec);
    assert.equal(preview.valid, true, preview.reason);
    assert.equal(preview.contextReport.action, action, preview.contextReport.reason);
    if (reason) assert.equal(preview.contextReport.reason, reason);
    assert.ok(!JSON.stringify(preview).includes(marker));
    assert.equal(events.length, 0);
    const accepted = await c.start(spec);
    assert.deepEqual(preview.contextReport, accepted.contextReport);
    const end = await c.completion;
    assert.equal(end.data.outcome, "succeeded", end.data.reason);
    assert.equal(end.data.cleanup, "confirmed");
    assert.equal(log.snapshot().state, "closed");
    if (process.env.KERNEL_DURABLE_BIN) {
      await verifyJournalRestart(process.env.KERNEL_DURABLE_BIN, spec, events);
    }
    const answer = events
      .filter((e) => e.type === "message.completed")
      .map((e) => e.data.text)
      .join("\n");
    assert.ok(
      round === 1 ? /ACK/i.test(answer) : answer.includes(marker),
      "Missing live project reference",
    );
    const id = events.find((e) => e.type === "runtime.session_bound")?.data.nativeSessionId;
    assert.ok(id, "missing native binding");
    if (action === "resume") assert.equal(id, previous.nativeSessionId);
    turns.push({ id: spec.runId, user: spec.input, assistant: answer });
    previous = {
      sessionId,
      workspaceRef: spec.workspaceRef,
      policyRef: spec.policyRef,
      backend,
      model,
      reasoningEffort,
      actorId: plan.actorId,
      bindingRevision: plan.bindingRevision,
      nativeSessionId: id,
      historyRevision: String(round),
      throughTurnId: spec.runId,
      contextTokens: 32000,
    };
    console.log(
      JSON.stringify({
        round,
        backend,
        model,
        reasoningEffort,
        action,
        reason: preview.contextReport.reason,
        events: events.length,
        verified: true,
        durableReplay: !!process.env.KERNEL_DURABLE_BIN,
      }),
    );
  } finally {
    await c.close();
  }
}
try {
  await turn("codex", primary, "low", "fresh");
  await turn("codex", primary, "low", "resume");
  await turn("codex", primary, "medium", "replay", "route_changed");
  await turn("codex", alternate, "medium", "replay", "route_changed");
  await turn("dsh", alternate, undefined, "replay", "route_changed");
  await turn("claude", messages, undefined, "replay", "route_changed");
  await turn("codex", primary, "low", "replay", "route_changed");
} finally {
  await service.close();
}
