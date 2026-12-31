// Exercises the installed vendor SDKs and their actual CLI children against loopback HTTP.
import test from "node:test";
import { assembleReview, reviewBundle } from "../examples/agent-bundle.mjs";
import assert from "node:assert/strict";
import { endpoint } from "./fixtures/model-endpoint.mjs";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createKernelClient } from "../bindings/node/dist/index.mjs";
const root = fileURLToPath(new URL("../", import.meta.url)),
  binary = resolve(
    process.env.KERNEL_BIN ?? join(root, "target/debug/agent-kernel"),
  );
const expected = "Transport checked.";
for (const mode of [
  "dsh",
  "claude",
  "acp-v1",
  "dsh-rejected",
  "dsh-limit",
  "dsh-questions",
  "dsh-responses",
  "dsh-host",
  "dsh-host-denied",
  "dsh-host-cancelled",
  "claude-rejected",
  "dsh-image",
  "claude-image",
]) {
  const hosted = mode.startsWith("dsh-host");
  const disposition = mode.startsWith("dsh-host-") ? mode.slice("dsh-host-".length) : "succeeded";
  const ask = mode === "dsh-questions";
  const responses = mode === "dsh-responses" || mode === "dsh-image";
  const engine = mode.startsWith("dsh")
    ? "dsh"
    : mode.startsWith("claude")
      ? "claude"
      : mode;
  const model = responses
    ? "external-test-model"
    : engine === "dsh"
      ? "deepseek-v4-flash"
      : "claude-sonnet-4-6";
  test(
    mode + " official SDK, real CLI, HTTP model transport and final projection",
    { timeout: 95000 },
    async (t) => {
      const dir = await mkdtemp(join(tmpdir(), "kernel-sdk-"));
      t.after(() => rm(dir, { force: true, recursive: true }));
      const api = await endpoint(mode);
      t.after(api.stop);
      const home = join(dir, "home"),
        dshHome = join(dir, "dsh");
      await mkdir(home);
      await mkdir(dshHome);
      const path = join(dir, "config.json");
      const acp = engine === "acp-v1";
      const program = {
        command: process.execPath,
        args: acp
          ? [
              join(
                root,
                "bridges/sdk-node/node_modules/@deepseek-ai/dsh/lib/bin.js",
              ),
              "--profile",
              "acp",
            ]
          : [join(root, "bridges/sdk-node/dist/bridge.mjs")],
        env: {
          HOME: home,
          DSH_HOME: dshHome,
          PATH: dirname(process.execPath) + ":/usr/bin:/bin",
          ...(responses
            ? {
                DSH_OPENAI_BASE_URL: api.url + "/v1",
                DSH_OPENAI_API_KEY: "loopback-responses",
              }
            : {
                DSH_BASE_URL: api.url,
                DEEPSEEK_BASE_URL: api.url,
                DEEPSEEK_API_KEY: "loopback-fixture",
              }),
          ANTHROPIC_BASE_URL: api.url,
          ANTHROPIC_API_KEY: "loopback-fixture",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          NO_PROXY: "127.0.0.1,localhost",
        },
      };
      await writeFile(
        path,
        JSON.stringify({
          workspaces: { test: dir },
          policies: {
            p: {
              backends: [engine],
              workspaces: ["test"],
              acpAgents: ["harness"],
              ...(hosted
                ? {
                    tools: {
                      lookup: {
                        description: "look up a word",
                        inputSchema: {
                          type: "object",
                          properties: { word: { type: "string" } },
                          required: ["word"],
                          additionalProperties: false,
                        },
                      },
                    },
                  }
                : {}),
              capabilities: hosted
                ? ["native-resume", "system-prompt", "stream", "callback-tools"]
                : ask
                  ? ["native-resume", "interaction"]
                  : [
                      "native-resume",
                      "stream",
                      ...(mode.endsWith("-image") ? ["image-input"] : []),
                    ],
            },
          },
          acpAgents: { harness: program },
          backends: { [engine]: program },
          timeoutSeconds: 65,
        }),
      );
      const events = [],
        calls = [];
      const client = await createKernelClient({
        binary,
        config: path,
        invokeTool(p) {
          calls.push(p);
          return disposition !== "succeeded"
            ? { status: disposition, error: "Private host detail" }
            : { status: "succeeded", output: "host-result-41" };
        },
        commitEvent: async (e) => {
          events.push(e);
          if (e.type === "interaction.requested")
            await client.answer(e.data.requestId, { format: "Short" });
        },
      });
      t.after(() => client.close());
      let review;
      if (hosted) {
        const bundle = {
          ...reviewBundle,
          profile: { ...reviewBundle.profile, workspaceRef: "test", policyRef: "p" },
        };
        const identity = { ownerId: "test", sessionId: "s", revision: "1" };
        review = (await assembleReview(client, identity, bundle)).profile.runtimeSpec;
        await assert.rejects(assembleReview(client, identity, {
          ...bundle,
          profile: { ...bundle.profile, requiredCapabilities: ["stream", "skills"] },
        }), /unsupported_capability/);
      }
      await client.start({
        executionId: "em",
        epoch: "1",
        sessionId: "s",
        runId: "r",
        backend: engine,
        workspaceRef: "test",
        policyRef: "p",
        input: "Say transport checked.",
        ...(mode.endsWith("-image")
          ? {
              attachments: [
                {
                  kind: "image",
                  mediaType: "image/png",
                  data: "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGNkYPjPQApgIkn1qIZRDUNKAwA+MAEfWiW9ygAAAABJRU5ErkJggg==",
                },
              ],
            }
          : {}),
        ...(hosted
          ? {
              systemPrompt: "integration-persona",
              tools: review.tools,
            }
          : {}),
        requiredCapabilities: hosted
          ? [...review.requiredCapabilities, "system-prompt"]
          : [],
        agentRef: acp ? "harness" : undefined,
        model: acp ? undefined : model,
      });
      const end = await client.completion;
      if (mode === "dsh-limit" || mode === "dsh-rejected") {
        const limited = mode === "dsh-limit";
        const status = limited ? "interrupted" : "failed";
        assert.ok(api.requests.length > 0);
        assert.equal(end.data.outcome, status);
        assert.equal(end.data.cleanup, "confirmed");
        const updates = events.filter((e) => e.type === "activity.delta");
        assert.deepEqual(updates.map((e) => e.data.changes.status), [status, status]);
        assert.equal(updates[0].data.changes.steps[0].status, limited ? "cancelled" : status);
        assert.equal(events.filter((e) => e.type === "diagnostic" &&
          e.data.code === "answer.incomplete.length").length, limited ? 1 : 0);
        assert.doesNotMatch(JSON.stringify(events), /Provider detail for operators only/);
        return;
      }
      if (mode === "claude-rejected") {
        assert.ok(api.requests.length > 0);
        assert.equal(end.data.outcome, "failed");
        assert.equal(end.data.cleanup, "confirmed");
        assert.ok(
          events.some(
            (e) =>
              e.type === "diagnostic" &&
              e.data.code === "claude.authentication_failed",
          ),
        );
        assert.ok(
          !events.some(
            (e) => e.type === "message.completed" || e.type === "message.delta",
          ),
        );
        assert.ok(
          !JSON.stringify(events).includes(
            "Provider detail for operators only",
          ),
        );
        return;
      }
      assert.equal(
        end.data.outcome,
        "succeeded",
        JSON.stringify({
          end: end.data,
          requests: api.requests,
          events: events.map((e) => [
            e.type,
            e.type === "message.completed" ? e.data.text.slice(0, 160) : null,
          ]),
        }),
      );
      if (mode.endsWith("-image"))
        assert.ok(
          api.requests.some((q) => q.hasImage),
          "provider received an image block",
        );
      if (hosted) {
        assert.equal(calls.length, 1);
        assert.deepEqual(calls[0].input, { word: "hello" });
        assert.equal(calls[0].callId, "native-call-41");
        assert.deepEqual(JSON.parse(calls[0].operationId), [
          "em",
          "1",
          "native-call-41",
        ]);
        assert.ok(
          api.requests.some(
            (r) => r.hostInstruction && r.tools.includes("lookup"),
          ),
        );
        const results = events.filter((e) => e.type === "tool.completed");
        assert.equal(results.length, 1);
        assert.equal(results[0].data.name, "lookup");
        assert.equal(results[0].data.status, disposition);
        assert.doesNotMatch(JSON.stringify(events), /Private host detail/);
        if (mode === "dsh-host")
          assert.ok(api.requests.some((r) => r.receivedOutput));
      }
      if (hosted || responses || mode === "dsh") {
        const final = events.find((e) => e.type === "message.completed");
        const deltas = events.filter(
          (e) =>
            e.type === "message.delta" &&
            e.data.messageId === final?.data.messageId,
        );
        assert.equal(deltas.map((e) => e.data.text).join(""), expected);
        assert.ok(events.indexOf(deltas[0]) < events.indexOf(final));
      }
      if (ask) assert.ok(events.some((e) => e.type === "interaction.answered"));
      assert.equal(end.data.cleanup, "confirmed");
      assert.ok(api.requests.length > 0);
      assert.ok(
        events.some(
          (e) => e.type === "message.completed" && e.data.text === expected,
        ),
      );
      assert.equal(
        events.filter((e) => e.type === "runtime.session_bound").length,
        1,
      );
      if (engine === "dsh") {
        const selected = hosted ? ["lookup"] : ask ? ["ask_user_question"] : [];
        for (const request of api.requests)
          assert.deepEqual(request.tools, selected);
      }
      if (!acp && !ask) {
        await client.close();
        const resumed = [];
        const priorRequests = api.requests.length;
        const next = await createKernelClient({
          binary,
          config: path,
          invokeTool(p) {
            calls.push(p);
            return mode === "dsh-host-denied"
              ? { status: "denied", error: "Denied" }
              : { status: "succeeded", output: "host-result-41" };
          },
          commitEvent: (e) => resumed.push(e),
        });
        try {
          const id = events.find((e) => e.type === "runtime.session_bound").data
            .nativeSessionId;
          await next.start({
            executionId: "resume",
            epoch: "2",
            sessionId: "s",
            runId: "r2",
            backend: engine,
            workspaceRef: "test",
            policyRef: "p",
            input: "Check transport again.",
            requiredCapabilities: ["native-resume"],
            nativeSessionId: id,
            model,
          });
          const end = await next.completion;
          assert.equal(end.data.outcome, "succeeded", String(end.data.reason));
          // Resuming a DSH session must not re-enable the previous run's tools.
          if (engine === "dsh") {
            assert.ok(api.requests.length > priorRequests);
            for (const request of api.requests.slice(priorRequests))
              assert.deepEqual(request.tools, []);
          }
          assert.equal(
            resumed.find((e) => e.type === "runtime.session_bound").data
              .nativeSessionId,
            id,
          );
          assert.ok(
            resumed.some(
              (e) => e.type === "message.completed" && e.data.text === expected,
            ),
          );
        } finally {
          await next.close();
        }
      }
      if (responses) {
        assert.ok(api.requests.length >= 2);
        assert.ok(
          api.requests.every(
            (r) =>
              r.path === "/v1/responses" &&
              r.model === model &&
              r.usesRouteCredential,
          ),
        );
      }
      if (!acp)
        assert.ok(
          !api.requests.some((r) =>
            r.tools.some((name) =>
              [
                "bash",
                "read",
                "write",
                "edit",
                "powershell",
                "str_replace_editor",
                "Bash",
                "Read",
                "Edit",
                "Write",
              ].includes(name),
            ),
          ),
        );
    },
  );
}
