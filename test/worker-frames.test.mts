import { test } from "node:test";
import assert from "node:assert/strict";
import { FRAME_LIMIT, readWorkerFrames } from "../bindings/node/dist/worker-frames.mjs";

test("stdio reads split UTF-8, adjacent frames and a separately delivered LF", async () => {
  const frame = Buffer.from('{"text":"工具🧭"}\n');
  const next = Buffer.from('{"id":2}\n{"id":3}\n');
  for (let offset = 0; offset <= frame.length; offset++) {
    const events = [];
    await readWorkerFrames(
      [frame.subarray(0, offset), Buffer.concat([frame.subarray(offset), next])],
      (event) => events.push(event),
    );
    assert.deepEqual(events, [{ text: "工具🧭" }, { id: 2 }, { id: 3 }]);
  }
});

test("stdio bounds partial and complete frames in bytes and rejects a truncated tail", async () => {
  const line = Buffer.from(JSON.stringify("问".repeat((FRAME_LIMIT - 2) / 3)));
  assert.equal(line.length, FRAME_LIMIT);
  const seen = [];
  const read = (chunks) => readWorkerFrames(chunks, (value) => seen.push(value.length));
  await read([line, Buffer.from("\n")]);
  assert.deepEqual(seen, [(FRAME_LIMIT - 2) / 3]);
  for (const end of [" ", " \n"])
    await assert.rejects(read([line, Buffer.from(end)]), /frame too large/);
  await assert.rejects(read([Buffer.from("{}")]), /shutdown/);
  assert.equal(seen.length, 1);
});
