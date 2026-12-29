// Paid negative path, no approval grant or business callback is expected.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { verified } from "./live-route.mjs";

export async function exerciseControls(load, db, report) {
  const app = await load();
  const cancel = report.backend === "claude";
  report.phase = cancel ? "cancel pending approval" : "deny tool by hook";
  const state = (report.control = { approvals: 0, terminal: 0 });
  const requestId = randomUUID();
  const session = randomUUID();
  const input =
    "Call lookup exactly once with word violet. If refused do not retry or invent a receipt. Reply briefly.";
  try {
    const run = await app.start(session, { requestId, input });
    let pending;
    for await (const e of run.events()) {
      if (e.type === "approval.requested") {
        assert.ok(cancel && ++state.approvals === 1);
        assert.equal(e.data.title, "mcp__kernel_host__lookup");
        pending = e.data.requestId;
        const ack = await run.cancel();
        assert.equal(ack.state, "requested");
      }
      if (e.type === "run.status") state.terminal++;
    }
    const result = await run.result();
    state.status = result.status;
    assert.equal(state.terminal, 1);
    assert.equal(state.approvals, cancel ? 1 : 0);
    assert.equal(result.status, cancel ? "cancelled" : "succeeded");
    if (pending) {
      // A late response cannot reopen the completed run.
      await assert.rejects(
        run.control({ type: "approval", requestId: pending, optionId: "deny" }),
      );
      state.lateRejected = true;
    }
    const replay = await app.start(session, { requestId, input });
    assert.equal(replay.created, false);
    assert.deepEqual(await replay.result(), result);
    state.replay = true;
    assert.ok(verified(report.requests, report.model));
  } finally {
    await app.close();
  }
  const store = new DatabaseSync(db, { readOnly: true });
  try {
    const statuses = store
      .prepare("SELECT status FROM ak_host_v1_tools")
      .all()
      .map((row) => row.status);
    state.denied = statuses.filter((s) => s === "denied").length;
    assert.deepEqual(statuses, cancel ? [] : ["denied"]);
    assert.equal(
      store
        .prepare(
          "SELECT COUNT(*) n FROM ak_host_v1_sessions WHERE active_lease IS NOT NULL",
        )
        .get().n,
      0,
    );
  } finally {
    store.close();
  }
}
