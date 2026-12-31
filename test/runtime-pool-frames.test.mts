import assert from "node:assert/strict";
import test from "node:test";
import { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { FRAME_LIMIT, frameTransport } from "../bindings/node/dist/worker-frames.mjs";

test("object and tool writes count envelope bytes and exclude the LF", async () => {
  for (const channel of [undefined, "test-channel"]) {
    let written = 0;
    const input = {
      write(line, done) {
        assert.equal(Buffer.byteLength(line), FRAME_LIMIT + 1);
        written++;
        done();
      },
    };
    const frames = frameTransport({ input, channel });
    const frame = { result: "" };
    const wire = channel ? { channel, frame } : frame;
    const left = FRAME_LIMIT - Buffer.byteLength(JSON.stringify(wire));
    frame.result = "字".repeat(Math.floor(left / 3)) + "x".repeat(left % 3);
    await frames.write(frame);
    await frames.writeLine(JSON.stringify(frame));
    frame.result += "x";
    await assert.rejects(frames.write(frame), /too large/);
    await assert.rejects(frames.writeLine(JSON.stringify(frame)), /too large/);
    assert.equal(written, 2);
  }
});

test("queued writes keep immutable values and wait for stream callbacks", async () => {
  const writes = [];
  const input = new Writable({
    decodeStrings: false,
    highWaterMark: 1,
    write(line, enc, done) {
      writes.push({ line, done });
    },
  });
  const frames = frameTransport({ input, channel: "a" });
  const request = { params: { text: "before" } };
  let flushed = false;
  const first = frames.write({ id: 1 }).then(() => { flushed = true; });
  const second = frames.write(request);
  request.params.text = "after";
  frames.end();
  await Promise.resolve();
  assert.equal(input.writableEnded, true);
  assert.equal(input.writableFinished, false);
  assert.equal(flushed, false);
  assert.equal(writes.length, 1);
  writes[0].done();
  await first;
  assert.equal(JSON.parse(writes[1].line).frame.params.text, "before");
  writes[1].done();
  await Promise.all([second, finished(input)]);
});
