import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createWorkflow } from "../bindings/node/workflow.mjs";

const crashCode = 86;
const checkpoint = db => JSON.parse(db.prepare("SELECT body FROM snapshot").get().body);

async function host(path, phase) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA synchronous=FULL");
  const checked = [];
  const handle = createWorkflow({
    id: "batch-01", version: "v1",
    steps: [{ id: "issue" }, { id: "notify", dependsOn: ["issue"] }],
    resume: checkpoint(db) ?? undefined,
    save(next, expectedRevision) {
      return db.prepare("UPDATE snapshot SET revision=?, body=? WHERE revision=?")
        .run(next.revision, JSON.stringify(next), expectedRevision).changes === 1;
    },
    run({ id, operationId, dependencies }) {
      const resultRef = id === "issue" ? "ticket-17" : dependencies[0].resultRef;
      // Autocommit persists the effect and receipt together. No unique key masks a replay.
      db.prepare("INSERT INTO effects VALUES (?, ?, ?)").run(id, operationId, resultRef);
      if (phase === "crash" && id === "issue") process.exit(crashCode);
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
  assert.equal(result.status, "succeeded");
  console.log(JSON.stringify(checked));
}

if (process.argv[2] === "--workflow-child") {
  await host(process.argv[3], process.argv[4]);
} else {
  test("a fresh Node host reconciles a committed SQLite effect after a crash before snapshot success", t => {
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
