// Opt-in native image transport and inference test. Uses an account from the deployment config.
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { resolve } from "node:path";
import { createKernelClient } from "../bindings/node/dist/index.mjs";

const backend = process.argv[2],
  { KERNEL_LIVE_CONFIG: config, KERNEL_MODEL: model } = process.env;
if (
  !["codex", "dsh", "claude", "acp-v1"].includes(backend) ||
  !config ||
  !model
)
  throw Error(
    "Select a supported backend and set KERNEL_LIVE_CONFIG and KERNEL_MODEL.",
  );
const palette = {
  red: [255, 0, 0],
  blue: [0, 0, 255],
  green: [0, 200, 0],
  yellow: [255, 255, 0],
};
const colors = Object.keys(palette);
const left = colors.splice(randomInt(colors.length), 1)[0],
  right = colors[randomInt(colors.length)];
function chunk(name, bytes) {
  const data = Buffer.concat([Buffer.from(name, "ascii"), bytes]);
  const size = Buffer.alloc(4),
    checksum = Buffer.alloc(4);
  size.writeUInt32BE(bytes.length);
  checksum.writeUInt32BE(crc32(data));
  return Buffer.concat([size, data, checksum]);
}
function picture() {
  const width = 128,
    height = 64,
    header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++)
    row.set(palette[x < width / 2 ? left : right], 1 + x * 3);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array(height).fill(row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const events = [];
const worker = await createKernelClient({
  binary: resolve(process.env.KERNEL_BIN ?? "target/release/agent-kernel"),
  config: resolve(config),
  commitEvent: (e) => {
    events.push(e);
  },
});
try {
  const policyRef = process.env.KERNEL_POLICY ?? "default",
    workspaceRef = process.env.KERNEL_WORKSPACE ?? "project",
    agentRef = process.env.KERNEL_AGENT_REF;
  const { backends } = await worker.catalog(policyRef, workspaceRef);
  assert.ok(
    backends.some(
      (b) =>
        b.backend === backend &&
        b.agentRef === agentRef &&
        b.available &&
        b.capabilities.includes("image-input"),
    ),
  );
  await worker.start({
    backend,
    model,
    agentRef,
    workspaceRef,
    policyRef,
    executionId: randomUUID(),
    sessionId: randomUUID(),
    runId: randomUUID(),
    epoch: "1",
    input:
      "What colors are the left and right halves of the image? Reply with only their English names in left-to-right order. Do not use tools.",
    requiredCapabilities: ["image-input"],
    attachments: [
      {
        kind: "image",
        mediaType: "image/png",
        data: picture().toString("base64"),
      },
    ],
  });
  const end = await worker.completion;
  assert.equal(end.data.outcome, "succeeded", JSON.stringify(end.data));
  assert.equal(end.data.cleanup, "confirmed");
  const answer = events.filter((e) => e.type === "message.completed").at(-1)
    ?.data.text;
  assert.deepEqual(answer?.toLowerCase().match(/red|blue|green|yellow/g), [
    left,
    right,
  ]);
  console.log(backend + " image passed; model=" + model);
} finally {
  await worker.close();
}
