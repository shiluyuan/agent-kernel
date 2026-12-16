// Real Codex app-server and OS sandbox. Only the model's Responses endpoint is deterministic.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { sendTextResponse } from "./fixtures/responses-stream.mjs";

const codex = process.env.KERNEL_CODEX_BIN;
assert.ok(codex, "Set KERNEL_CODEX_BIN to the pinned Codex CLI executable");
const dir = await mkdtemp(join(tmpdir(), "kernel-native-"));
const model = "kernel-patch-fixture";
const token = randomUUID();
const path = dirname(process.execPath) + ":/usr/bin:/bin";
let requests = 0,
  called = false,
  recollected = false,
  failure;
function patchResponse(res, marker) {
  const input =
    "*** Begin Patch\n*** Update File: note.txt\n@@\n-state=pending\n+state=" +
    marker +
    "\n*** End Patch";
  const item = {
    id: "ctc_patch",
    type: "custom_tool_call",
    call_id: "call_patch",
    name: "apply_patch",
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
    if (
      req.method !== "POST" ||
      req.url !== "/v1/responses" ||
      req.headers.authorization !== "Bearer " + token
    ) {
      res.writeHead(404);
      res.end();
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    assert.equal(body.model, model);
    assert.equal(body.stream, true);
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
      assert.ok(
        body.tools.some((t) => t.type === "custom" && t.name === "apply_patch"),
        "Codex did not offer native apply_patch",
      );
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
        /unsupported custom tool call|operation not permitted|bwrap:|bubblewrap|sandbox helper failed|apply_patch (?:verification )?failed/i.test(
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
  const home = join(dir, "home"),
    codeHome = join(dir, "codex"),
    temp = join(dir, "tmp"),
    repositories = join(dir, "repositories"),
    catalog = join(codeHome, "models.json");
  await Promise.all([home, codeHome, temp, repositories].map((p) => mkdir(p)));
  // Declare a structured model so the fixture requests the native patch
  // directly. Do not rely on a built-in model's code-mode wrapper.
  await writeFile(
    catalog,
    JSON.stringify({
      models: [
        {
          slug: model,
          display_name: model,
          supported_reasoning_levels: [],
          shell_type: "unified_exec",
          visibility: "list",
          supported_in_api: true,
          priority: 1,
          base_instructions: "Use only the native apply_patch tool.",
          support_verbosity: false,
          truncation_policy: { mode: "tokens", limit: 10000 },
          experimental_supported_tools: [],
          apply_patch_tool_type: "freeform",
        },
      ],
    }),
  );
  await writeFile(
    join(codeHome, "config.toml"),
    [
      'model_provider="fixture"',
      "model=" + JSON.stringify(model),
      "model_catalog_json=" + JSON.stringify(catalog),
      // The generated repository contains only note.txt.
      "project_doc_max_bytes=0",
      'web_search="disabled"',
      "features.shell_tool=false",
      "features.plugins=false",
      "check_for_update_on_startup=false",
      "analytics.enabled=false",
      "[model_providers.fixture]",
      'name="fixture"',
      'base_url="http://127.0.0.1:' + server.address().port + '/v1"',
      'wire_api="responses"',
      'env_key="FIXTURE_KEY"',
      "supports_websockets=false",
      "request_max_retries=0",
      "stream_max_retries=0",
    ].join("\n"),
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
            TMPDIR: temp,
            FIXTURE_KEY: token,
            PATH: path,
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
      env: {
        HOME: home,
        // Keep the clean primary outside the CLI's temporary write root.
        TMPDIR: repositories,
        PATH: path,
        KERNEL_BIN: process.env.KERNEL_BIN,
        KERNEL_WORKTREE_PROOF: process.env.KERNEL_WORKTREE_PROOF,
        KERNEL_LIVE_CONFIG: config,
        KERNEL_MODEL: model,
      },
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
