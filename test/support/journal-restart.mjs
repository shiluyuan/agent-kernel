// Test-only crash probe. No transport credentials or working directories are
// passed to the journal. Replays recorded events, never model/tool requests.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";

export async function verifyJournalRestart(binary, spec, events) {
  const { sessionId, runId, executionId, epoch } = spec;
  const binding = { sessionId, runId, executionId, epoch };
  const dir = await mkdtemp(join(tmpdir(), "ak-journal-"));
  const args = [join(dir, "events.jsonl")];
  const executable = resolve(binary);
  const halfway = Math.max(1, Math.floor(events.length / 2));
  const encode = (values) => values.map((v) => JSON.stringify(v) + "\n").join("");
  let proc;
  try {
    proc = spawn(executable, args, { env: {}, stdio: ["pipe", "pipe", "inherit"] });
    const exit = once(proc, "exit");
    const reader = createInterface({ input: proc.stdout });
    const lines = reader[Symbol.asyncIterator]();
    proc.stdin.write(encode([binding, ...events.slice(0, halfway)]));
    for (let n = 0; n <= halfway; n++) {
      const line = await lines.next();
      assert.ok(!line.done);
      assert.equal(JSON.parse(line.value).through, String(n));
    }
    proc.kill("SIGKILL");
    assert.equal((await exit)[1], "SIGKILL");
    const second = spawnSync(executable, args, {
      env: {},
      encoding: "utf8",
      timeout: 15000,
      input: encode([binding, ...events.slice(halfway - 1)]),
    });
    assert.equal(second.status, 0, second.stderr);
    const checks = second.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(checks[0].through, String(halfway));
    assert.deepEqual(checks[0], checks[1]);
    assert.deepEqual(checks.at(-1), { through: String(events.length), phase: "closed" });
  } finally {
    if (proc && proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
}
