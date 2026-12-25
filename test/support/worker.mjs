import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createKernelClient } from "../../bindings/node/index.mjs";
const root = fileURLToPath(new URL("../../", import.meta.url)),
  binary = process.env.KERNEL_BIN ?? join(root, "target/debug/agent-kernel");
export async function setup(t, opts = {}) {
  const dir = await mkdtemp(join(tmpdir(), "ak-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const peer = (name, args = []) => ({
    command: process.execPath,
    args: [join(root, "test/fixtures/" + name + ".mjs"), ...args],
  });
  const config = join(dir, "config.json");
  const skillDir = join(dir, "catalog", "receipt-note");
  if (opts.skills) {
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, "SKILL.md"), "# Receipt");
  }
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { test: dir },
      policies: {
        p: {
          backends: ["codex", "acp-v1", ...(opts.custom ? ["bridge-v1"] : [])],
          bridgeAgents: opts.custom ? ["desk"] : [],
          sessionModes: ["review"],
          toolTimeoutMs: opts.workerToolTimeoutMs,
          steerTimeoutMs: opts.steerTimeoutMs,
          workspaces: ["test"],
          acpAgents: ["second"],
          ...(opts.skills
            ? {
                codexSandbox: "workspace-write",
                skills: { "receipt-note": join(skillDir, "SKILL.md") },
              }
            : {}),
          capabilities: [
            "stream",
            "native-resume",
            "approval",
            "interaction",
            "callback-tools",
            "steer",
            "prompt-injection",
            "skills",
            "file-diffs",
            "terminal-output",
            "session-options",
            "image-input",
          ],
          tools: {
            lookup: {
              description: "lookup",
              inputSchema: {
                type: "object",
                required: ["word"],
                properties: { word: { type: "string" } },
                additionalProperties: false,
              },
            },
          },
          ...(opts.toolDescriptor
            ? { toolDescriptors: { lookup: opts.toolDescriptor } }
            : {}),
        },
      },
      backends: {
        "acp-v1": peer("acp-peer", opts.peerArgs),
        codex: peer("codex-peer"),
      },
      acpAgents: { second: peer("acp-peer") },
      bridgeAgents: opts.custom
        ? {
            desk: {
              program: peer("custom-bridge"),
              capabilities: [
                "stream",
                "terminal-output",
                "callback-tools",
                ...(opts.customApproval ? ["approval"] : []),
              ],
            },
            hidden: {
              program: peer("custom-bridge"),
              capabilities: ["stream"],
            },
          }
        : {},
      timeoutSeconds: opts.timeoutSeconds ?? 12,
    }),
  );
  const events = [];
  const worker = await createKernelClient({
    binary: resolve(binary),
    config,
    closeTimeoutMs: opts.closeTimeoutMs,
    toolTimeoutMs: opts.toolTimeoutMs,
    commitEvent: async (event, signal) => {
      events.push(event);
      await opts.onEvent?.(event, worker, signal);
    },
    invokeTool: opts.invokeTool,
  });
  t.after(() => (opts.afterClose ? opts.afterClose(worker) : worker.close()));
  const run = (input, overrides = {}) =>
    worker.start({
      backend: "acp-v1",
      workspaceRef: "test",
      policyRef: "p",
      executionId: "ex",
      epoch: "epoch",
      sessionId: "s",
      runId: "r",
      input,
      requiredCapabilities: [],
      ...overrides,
    });
  return { events, worker, run, dir };
}

export async function until(predicate) {
  for (let i = 0; i < 700 && !predicate(); i++)
    await new Promise((r) => setTimeout(r, 10));
  assert.ok(predicate(), "timed out waiting for event");
}
