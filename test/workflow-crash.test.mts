import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createWorkflow } from "../bindings/node/dist/workflow.mjs";

const crashCode = 86;
const checkpoint = db => JSON.parse(db.prepare("SELECT body FROM snapshot").get().body);

async function host(path, phase) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA synchronous=FULL");
  const checked = [];
  const resume = checkpoint(db) ?? undefined;
  const gated = phase.startsWith("gate-");
  const handle = createWorkflow({
    id: "batch-01", version: "v1",
    resume,
    ...(gated ? {
      planVersion: 2, maxSteps: 6,
      steps: [
        { id: "read-a" }, { id: "read-b" },
        { id: "issue", dependsOn: ["read-a", "read-b"], approval: "manual" },
        { id: "check", dependsOn: ["issue"], when: { stepId: "issue", outcome: "succeeded" }, repeat: 2 },
        { id: "report", dependsOn: ["issue"], when: { stepId: "issue", outcome: "failed" } },
        { id: "notify", dependsOn: ["check"] },
      ],
      approvalDecision: phase === "gate-effect" ? {
        operationId: resume.steps[2].operationId, revision: resume.revision, decision: "approve",
      } : undefined,
    } : { steps: [{ id: "issue" }, { id: "notify", dependsOn: ["issue"] }] }),
    save(next, expectedRevision) {
      if (phase === "gate-before-save" && next.status === "succeeded") process.exit(crashCode);
      const saved = db.prepare("UPDATE snapshot SET revision=?, body=? WHERE revision=?")
        .run(next.revision, JSON.stringify(next), expectedRevision).changes === 1;
      if (saved && phase === "gate-wait" && next.steps[2].approval === "pending") process.exit(crashCode);
      return saved;
    },
    run({ id, operationId, dependencies }) {
      const resultRef = id === "issue" ? "ticket-17" : dependencies[0]?.resultRef ?? id;
      // Autocommit persists the effect and receipt together. No unique key masks a replay.
      db.prepare("INSERT INTO effects VALUES (?, ?, ?)").run(id, operationId, resultRef);
      if (["crash", "gate-effect"].includes(phase) && id === "issue") process.exit(crashCode);
      return { status: "succeeded", resultRef };
    },
    reconcile({ operationId }) {
      checked.push(operationId);
      const row = db.prepare("SELECT ref FROM effects WHERE operation=?").get(operationId);
      return row ? { status: "succeeded", resultRef: row.ref } : { status: "unconfirmed" };
    },
  });
  const result = await handle.completion;
  db.close();
  assert.equal(result.status, phase === "gate-reopen" ? "running" : "succeeded");
  console.log(JSON.stringify(checked));
}

if (process.argv[2] === "--workflow-child") {
  await host(process.argv[3], process.argv[4]);
} else {
  function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), "ak-crash-"));
    const path = join(dir, "host.sqlite");
    const db = new DatabaseSync(path);
    t.after(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE snapshot (revision INTEGER, body TEXT);
      INSERT INTO snapshot VALUES (0, NULL);
      CREATE TABLE effects (step TEXT, operation TEXT, ref TEXT NOT NULL);
    `);
    const effects = () => db.prepare("SELECT * FROM effects ORDER BY rowid")
      .all().map(row => [row.step, row.operation, row.ref]);
    function start(phase, expectedCode = 0) {
      const child = spawnSync(process.execPath, [
        fileURLToPath(import.meta.url), "--workflow-child", path, phase,
      ], { encoding: "utf8", timeout: 5000 });
      assert.ifError(child.error);
      assert.equal(child.status, expectedCode, child.stderr);
      return child.stdout;
    }

    return { start, effects, db };
  }

  test("gate, approved effect and final write recover across three separate process crashes", t => {
    const { start, effects, db } = fixture(t);
    const calls = () => effects().map(row => row[0]);
    start("gate-wait", crashCode);
    const waiting = checkpoint(db);
    assert.deepEqual(calls(), ["read-a", "read-b"]);
    assert.deepEqual(JSON.parse(start("gate-reopen")), []);
    assert.deepEqual(checkpoint(db), waiting);
    start("gate-effect", crashCode);
    const admitted = checkpoint(db).steps[2];
    assert.equal(admitted.approval, "approved");
    assert.equal(admitted.decisionRevision, waiting.revision);
    assert.equal(admitted.status, "running");
    assert.deepEqual(calls(), ["read-a", "read-b", "issue"]);

    start("gate-before-save", crashCode);
    const before = checkpoint(db);
    assert.equal(before.steps[2].status, "succeeded");
    assert.equal(before.steps[5].status, "skipped");
    assert.equal(before.steps[6].status, "running");
    assert.deepEqual(JSON.parse(start("gate-recover")), [before.steps[6].operationId]);
    assert.deepEqual(JSON.parse(start("gate-finish")), []);
    assert.equal(checkpoint(db).status, "succeeded");
    assert.deepEqual(calls(), ["read-a", "read-b", "issue", "check#1", "check", "notify"]);
    assert.equal(new Set(effects().map(row => row[1])).size, 6);
  });

  test("a fresh Node host reconciles a committed SQLite effect after a crash before snapshot success", t => {
    const { start, effects, db } = fixture(t);
    start("crash", crashCode);
    const before = checkpoint(db);
    const [issue, notify] = before.steps;
    assert.deepEqual([issue.status, notify.status], ["running", "pending"]);
    assert.deepEqual(effects(), [["issue", issue.operationId, "ticket-17"]]);

    assert.deepEqual(JSON.parse(start("recover")), [issue.operationId]);
    const after = checkpoint(db);
    assert.ok(after.revision > before.revision);
    assert.equal(after.status, "succeeded");
    assert.deepEqual(after.steps.map(step => step.status), ["succeeded", "succeeded"]);
    assert.deepEqual(JSON.parse(start("reopen")), []);
    assert.deepEqual(checkpoint(db), after);
    assert.deepEqual(effects(), [
      ["issue", issue.operationId, "ticket-17"],
      ["notify", notify.operationId, "ticket-17"],
    ]);
  });
}
