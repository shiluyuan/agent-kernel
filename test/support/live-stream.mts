// Opt-in paid probe. Both clocks are in the test launcher. Keep only timing
// and counts, never upstream text, reasoning, tool arguments or credentials.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { verified } from "./live-route.mjs";

function clock(start) {
  let last;
  const stats = { count: 0, maxGapMs: 0 };
  return {
    stats,
    tick() {
      const now = performance.now();
      stats.firstMs ??= Math.round(now - start);
      if (last !== undefined)
        stats.maxGapMs = Math.max(stats.maxGapMs, Math.round(now - last));
      last = now;
      stats.lastMs = Math.round(now - start);
      stats.count++;
    },
  };
}

export async function exerciseStream(load, db, report, probe) {
  const app = await load();
  try {
    for (const cancel of [false, true]) {
      report.phase = cancel ? "cancel streaming" : "streaming";
      const session = randomUUID();
      const req = {
        requestId: randomUUID(),
        input:
          "请用中文写十条整理个人书架的实用建议，每条约四十个汉字，逐条编号。不要调用工具。",
      };
      const start = performance.now();
      const wire = clock(start);
      const sdk = clock(start);
      const stats = { cancel, wire: wire.stats, sdk: sdk.stats };
      report.turns.push(stats);
      probe.observe = () => {
        stats.dispatchMs = Math.round(performance.now() - start);
        return wire.tick;
      };
      const run = await app.start(session, req);
      const events = [];
      let requested;
      for await (const event of run.events()) {
        assert.notEqual(event.type, "approval.requested");
        events.push(event);
        if (event.type !== "message.delta" || !event.data.text) continue;
        sdk.tick();
        if (cancel && !requested) {
          requested = performance.now();
          stats.upstreamOpen = report.requests.at(-1)?.completed !== true;
          stats.ack = (await run.cancel()).state;
        }
      }
      const result = await run.result();
      stats.ms = Math.round(performance.now() - start);
      stats.status = result.status;
      stats.terminal = events.filter((e) => e.type === "run.status").length;
      assert.equal(stats.terminal, 1);
      assert.equal(events.at(-1).sequence, result.cursor);
      assert.ok(wire.stats.count && sdk.stats.count);
      if (cancel) {
        assert.equal(stats.ack, "requested");
        assert.equal(result.status, "cancelled");
        assert.equal(stats.upstreamOpen, true);
        stats.cancelMs = Math.round(performance.now() - requested);
      } else {
        assert.equal(result.status, "succeeded");
        const final = events.findLast((e) => e.type === "message.completed");
        const text = events
          .filter(
            (e) =>
              e.type === "message.delta" &&
              e.data.messageId === final.data.messageId,
          )
          .map((e) => e.data.text)
          .join("");
        assert.equal(text, final.data.text);
        stats.characters = Array.from(text).length;
        assert.ok(stats.characters >= 160 && sdk.stats.count > 1);
        assert.ok(verified(report.requests, report.model));
      }
      const replay = await app.start(session, req);
      assert.equal(replay.created, false);
      assert.deepEqual(await replay.result(), result);
      assert.deepEqual(await Array.fromAsync(replay.events(0)), events);
      stats.replay = true;
      assert.equal(report.requests.length, report.turns.length);
      const receipt = report.requests.at(-1);
      assert.equal(receipt.status, 200);
      assert.equal(receipt.stream, true);
      assert.deepEqual(receipt.models, [report.model]);
    }
  } finally {
    await app.close();
  }
  const store = new DatabaseSync(db, { readOnly: true });
  try {
    for (const table of [
      "ak_host_v1_tools",
      "ak_host_v1_sessions WHERE active_lease IS NOT NULL",
    ])
      assert.equal(store.prepare("SELECT COUNT(*) n FROM " + table).get().n, 0);
  } finally {
    store.close();
  }
}
