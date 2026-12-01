// Real Codex app-server and OS sandbox. Only the model's Responses endpoint is deterministic.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { sendTextResponse } from "./fixtures/responses-stream.mjs";

const codex = process.env.KERNEL_CODEX_BIN;
assert.ok(codex, "Set KERNEL_CODEX_BIN to the pinned Codex CLI executable");
const dir = await mkdtemp(join(tmpdir(), "kernel-native-"));
const model = "gpt-5.6-luna";
let requests = 0,
  called = false,
  recollected = false,
  failure;
function patchResponse(res, marker) {
  const patch =
    "*** Begin Patch\n*** Update File: note.txt\n@@\n-state=pending\n+state=" +
    marker +
    "\n*** End Patch";
  const input = "text(await tools.apply_patch(" + JSON.stringify(patch) + "))";
  const item = {
    id: "ctc_patch",
    type: "custom_tool_call",
    call_id: "call_patch",
    name: "exec",
    input,
    status: "completed",
  };
  const response = {
    id: "resp_patch",
    model,
    object: "response",
    status: "in_progress",
    output: [],
  };
  const frames = [
    { type: "response.created", response },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, input: "", status: "in_progress" },
    },
    {
      type: "response.custom_tool_call_input.delta",
      item_id: item.id,
      output_index: 0,
      delta: input,
    },
    {
      type: "response.custom_tool_call_input.done",
      item_id: item.id,
      output_index: 0,
      input,
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        ...response,
        status: "completed",
        output: [item],
        usage: { input_tokens: 8, output_tokens: 3, total_tokens: 11 },
      },
    },
  ];
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const [sequence_number, event] of frames.entries())
    res.write(
      "event: " +
        event.type +
        "\ndata: " +
        JSON.stringify({ ...event, sequence_number }) +
        "\n\n",
    );
  res.end();
}
const server = createServer(async (req, res) => {
  try {
    if (req.method !== "POST" || req.url !== "/v1/responses") {
      res.writeHead(404);
      res.end();
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    assert.equal(body.model, model);
    requests++;
    const user = body.input
      .filter((i) => i.role === "user")
      .map((i) => JSON.stringify(i.content));
    const marker = user.join(" ").match(/state=(review-[a-f0-9-]+)/)?.[1];
    const memory = user.join(" ").match(/thread-[a-f0-9-]+/)?.[0];
    if (
      user.at(-1)?.includes("Return only the separate conversation reference")
    ) {
      assert.ok(memory, "the resumed request must carry the original history");
      recollected = true;
      sendTextResponse(res, model, memory, requests);
    } else if (!called) {
      assert.ok(marker);
      called = true;
      patchResponse(res, marker);
    } else {
      const result = body.input.find(
        (i) =>
          i.call_id === "call_patch" && i.type === "custom_tool_call_output",
      );
      assert.ok(result, "missing tool reply");
      const detail = JSON.stringify(result.output);
      if (
        /unsupported custom tool call|operation not permitted|bwrap:.*failed/i.test(
          detail,
        )
      )
        throw Error(
          "native sandbox/tool rejected patch: " + detail.slice(-700),
        );
      sendTextResponse(res, model, "DONE", requests);
    }
  } catch (err) {
    failure = err;
    res.writeHead(400);
    res.end();
  }
});
try {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const home = join(dir, "home");
  await mkdir(home);
  const codeHome = join(dir, "codex");
  await mkdir(codeHome);
  await writeFile(
    join(codeHome, "config.toml"),
    'model_provider="fixture"\nmodel="' +
      model +
      '"\n[model_providers.fixture]\nname="fixture"\nbase_url="http://127.0.0.1:' +
      server.address().port +
      '/v1"\nwire_api="responses"\nenv_key="FIXTURE_KEY"\n',
  );
  const config = join(dir, "kernel.json");
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { project: dir },
      policies: {
        default: {
          backends: ["codex"],
          workspaces: ["project"],
          capabilities: ["file-diffs", "native-resume"],
          codexSandbox: "workspace-write",
        },
      },
      backends: {
        codex: {
          command: resolve(codex),
          args: ["app-server", "--listen", "stdio://"],
          env: {
            HOME: home,
            CODEX_HOME: codeHome,
            FIXTURE_KEY: "local-fixture",
            PATH: process.env.PATH,
            NO_PROXY: "localhost,127.0.0.1",
          },
        },
      },
      timeoutSeconds: 45,
    }),
  );
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("./live-worktree.mjs", import.meta.url)), "native"],
    {
      stdio: "inherit",
      env: { ...process.env, KERNEL_LIVE_CONFIG: config, KERNEL_MODEL: model },
    },
  );
  const code = await new Promise((r, j) => {
    child.once("error", j);
    child.once("close", r);
  });
  if (failure) throw failure;
  assert.equal(code, 0);
  assert.ok(called && recollected, "expected native patch and session recall");
  console.log(
    "Verified with original Codex CLI and deterministic Responses transport.",
  );
} finally {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await rm(dir, { recursive: true, force: true });
}
