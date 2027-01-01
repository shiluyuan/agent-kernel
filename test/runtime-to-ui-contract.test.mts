import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

async function readJson(path) {
  return JSON.parse(await readFile(join(root, path), "utf8"));
}

test("runtime-to-ui v1 maps every Kernel event explicitly", async () => {
  const runtime = await readJson("docs/contracts/runtime-event.schema.json");
  const mapping = await readJson("docs/contracts/runtime-to-ui.v1.json");
  assert.equal(mapping.version, 1);
  assert.equal(mapping.source, runtime.$id);
  assert.equal(mapping.target, "urn:shiluyuan:agent-ui-kit:event:1");
  const sourceTypes = runtime.properties.type.enum;
  for (const type of sourceTypes) {
    const projection = mapping.mapping[type];
    assert.ok(projection, `missing runtime-to-ui mapping for ${type}`);
    assert.ok(["project", "host-only", "drop"].includes(projection.mode));
    assert.ok(Array.isArray(projection.targetTypes));
    if (projection.mode === "project") assert.ok(projection.targetTypes.length > 0);
  }
  assert.deepEqual(
    Object.keys(mapping.mapping).sort(),
    [...sourceTypes].sort(),
    "mapping must not silently add an event outside runtime-event.v1",
  );
});

const publicDiagnostic = (code, severity) =>
  typeof code === "string" &&
  ((severity === "error" && code.startsWith("claude.")) ||
    ((severity === "warning" || severity === "error") &&
      code.startsWith("answer.incomplete.")));

function replayMapping(mapping, facts) {
  const projected = [];
  const hostOnly = [];
  for (const fact of facts) {
    const rule = mapping.mapping[fact.type];
    assert.ok(rule, `missing mapping for ${fact.type}`);
    if (rule.mode === "host-only") {
      hostOnly.push(fact.type);
      continue;
    }
    if (fact.type === "diagnostic" &&
        !publicDiagnostic(fact.data?.code, fact.data?.severity)) continue;
    for (const type of rule.targetTypes) projected.push({ type, data: fact.data });
  }
  return { projected, hostOnly };
}

test("runtime-to-ui replay keeps native acceptance host-only and filters diagnostics", async () => {
  const mapping = await readJson("docs/contracts/runtime-to-ui.v1.json");
  assert.deepEqual(mapping.mapping["run.input_accepted"], {
    mode: "host-only",
    targetTypes: [],
    notes: mapping.mapping["run.input_accepted"].notes,
  });
  assert.match(mapping.mapping.diagnostic.notes, /allowlisted public diagnostic/);

  const replay = replayMapping(mapping, [
    { type: "message.delta", data: { messageId: "m", text: "hi" } },
    { type: "run.input_accepted", data: { nativeTurnId: "turn" } },
    { type: "diagnostic", data: { code: "answer.incomplete.length", severity: "warning" } },
    { type: "diagnostic", data: { code: "claude.authentication_failed", severity: "error" } },
    { type: "diagnostic", data: { code: "provider.private", severity: "error" } },
    { type: "run.closed", data: { outcome: "succeeded" } },
  ]);
  assert.deepEqual(replay.projected.map((event) => event.type), [
    "message.delta", "run.diagnostic", "run.diagnostic",
  ]);
  assert.deepEqual(replay.hostOnly, ["run.input_accepted", "run.closed"]);
  assert.equal(replay.projected[1].data.code, "answer.incomplete.length");
  assert.equal(replay.projected[2].data.code, "claude.authentication_failed");
});
