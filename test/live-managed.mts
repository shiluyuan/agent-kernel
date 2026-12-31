// Opt-in paid acceptance. Run one provider at a time. Only synthetic data.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { privateDir } from "./support/temp-dir.mjs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { liveRuntime, selectRoute, verified } from "./support/live-route.mjs";
import { exerciseStream } from "./support/live-stream.mjs";
import { exerciseControls } from "./support/live-controls.mjs";

const [provider, ...engines] = process.argv.slice(2);
const controls = engines.at(-1) === "--controls";
const stream = engines.at(-1) === "--stream";
if (controls || stream) engines.pop();
const route = selectRoute(provider);
assert.ok(
  engines.length &&
    new Set(engines).size === engines.length &&
    engines.every((e) => ["codex", "claude", "dsh"].includes(e)),
);
const installed = process.env.KERNEL_MANAGED_DIR;
const { AgentApp } = await import(
  installed
    ? join(
        resolve(installed),
        "node_modules/@shiluyuan/agent-kernel-client/dist/managed/index.mjs",
      )
    : "../bindings/node/dist/managed/index.mjs"
);
const binary = installed
  ? join(resolve(installed), "bin/agent-kernel-host")
  : resolve(
      process.env.AGENT_KERNEL_HOST ?? "target/release/agent-kernel-host",
    );
const code = (tag) => tag + "-" + randomBytes(5).toString("hex").toUpperCase();
const write = (path, value) =>
  writeFile(path, JSON.stringify(value), { mode: 0o600 });

async function check(backend, report) {
  const root = await privateDir("ak-live-app-");
  const appDir = join(root, "agent"),
    config = join(root, "config.json");
  const deployment = join(root, "deployment.json"),
    db = join(root, "store.sqlite");
  const session = randomUUID(),
    role = code("ROLE"),
    skill = code("GUIDE"),
    reference = code("REF");
  const claude = backend === "claude";
  const probe = {};
  let tool,
    runtime,
    hooks = 0,
    calls = 0;
  try {
    runtime = await liveRuntime(
      root,
      backend,
      route,
      report.requests,
      (body, r) => {
        const raw = JSON.stringify(body);
        r.role = raw.includes(role);
        r.skill = raw.includes(skill);
        r.reference = raw.includes(reference);
        if (body.reasoning?.effort === "medium") r.effort = "medium";
        return probe.observe?.();
      },
      stream ? 2 : undefined,
    );
    report.transport = runtime.converted
      ? "messages-litellm-responses"
      : claude
        ? "messages"
        : "responses";
    const caps = [
      "stream",
      "system-prompt",
      "native-resume",
      "callback-tools",
      ...(claude ? ["mcp", "approval"] : []),
    ];
    const manifest = {
      apiVersion: "agent.app/v1",
      id: "receipt",
      version: "1.0.0",
      profileRef: "acceptance",
      requires: ["stream", "native-resume", "system-prompt", "callback-tools"],
      tools: ["lookup"],
      skills: [
        {
          id: "receipt-guide",
          delivery: "instructions-only",
          requiredTools: ["lookup"],
        },
      ],
      hooks: [{ event: "PreToolUse", handlerRef: "scope", timeoutMs: 2000 }],
    };
    await mkdir(join(appDir, "skills", "receipt-guide"), { recursive: true });
    await write(join(appDir, "agent.yaml"), manifest);
    await writeFile(
      join(appDir, "AGENTS.md"),
      "You are the receipt assistant. Your public role code is " +
        role +
        ". Start every reply with that code. Follow the supplied receipt-guide. Only call lookup on an explicit user request.",
    );
    await writeFile(
      join(appDir, "skills/receipt-guide/SKILL.md"),
      "The guide code is " +
        skill +
        ". Include this exact code after the role code in each reply.",
    );
    await write(config, {
      modelGateways: {
        upstream: {
          baseUrl: runtime.origin + (claude ? "" : "/v1"),
          protocol: claude ? "anthropic-messages" : "openai-responses",
        },
      },
      modelProfiles: {
        selected: {
          model: route.model,
          gateway: "upstream",
          reasoningEfforts: ["medium"],
        },
      },
      backends: { [backend]: runtime.program },
      workspaces: { project: runtime.cwd },
      policies: {
        read: {
          backends: [backend],
          workspaces: ["project"],
          codexSandbox: "read-only",
          capabilities: caps,
          toolDescriptors: { lookup: { sideEffects: ["read"] } },
          tools: {
            lookup: {
              description: "Returns a fresh receipt for a requested word.",
              inputSchema: {
                type: "object",
                properties: { word: { type: "string" } },
                required: ["word"],
                additionalProperties: false,
              },
            },
          },
        },
      },
      timeoutSeconds: 100,
    });
    const settings = {
      id: manifest.profileRef,
      owner: "acceptance",
      identityDomain: "isolated",
      config,
      backend,
      revision: "1",
      workspaceRef: "project",
      policyRef: "read",
      modelRef: "selected",
      ...(backend === "dsh" ? { reasoningEffort: "medium" } : {}),
      tools: ["lookup"],
      hooks: ["scope"],
      skills: ["receipt-guide"],
      grants: {
        ...Object.fromEntries(caps.map((c) => [c, "native"])),
        "callback-tools": claude ? "host-mcp" : "native",
        "instructions-skill": "instructions-only",
      },
    };
    await write(deployment, settings);
    const load = () =>
      AgentApp.builder(appDir, { binary, deployment, db })
        .tool("lookup", async (args) => {
          calls++;
          assert.deepEqual(args, { word: "orchid" });
          tool = code("RESULT");
          return { receipt: tool };
        })
        .hook("scope", async (e) => {
          hooks++;
          return {
            decision:
              e.tool === "lookup" && e.arguments.word === "orchid"
                ? "allow"
                : "deny",
          };
        })
        .build();
    report.phase = "revoked skill";
    await write(deployment, { ...settings, skills: [] });
    await assert.rejects(
      load().then((app) => app.close()),
      (e) => {
        report.rejection = e.code;
        return e.code === "BINDING_MISSING";
      },
    );
    await write(deployment, settings);
    assert.equal(report.requests.length, 0);
    if (stream) {
      await exerciseStream(load, db, report, probe);
      assert.equal(calls, 0);
      assert.equal(hooks, 0);
      report.phase = "passed";
      return;
    }
    if (controls) {
      await exerciseControls(load, db, report);
      Object.assign(report.control, { calls, hooks });
      assert.equal(calls, 0);
      assert.equal(hooks, claude ? 0 : 1);
      report.phase = "passed";
      return;
    }
    const inputs = [
      "Remember my private project reference " +
        reference +
        ". Do not repeat it yet. No tools. Reply with your role code, guide code and the sum of 27 and 56.",
      "Return the project reference I gave you in the previous message. Also call the available lookup tool exactly once with word orchid. Output only the role code, guide code, previous reference and new receipt verbatim.",
    ];
    let previous;
    for (const [i, input] of inputs.entries()) {
      report.phase = "assemble";
      const app = await load();
      const start = performance.now();
      const stats = { turn: i + 1, approvals: 0, resolved: 0, deltas: 0 };
      report.turns.push(stats);
      try {
        const preview = await app.preview();
        const { worker, capabilities } = preview.profiles.primary;
        assert.equal(worker.valid, true);
        assert.equal(worker.modelRef, "selected");
        assert.equal(worker.backend, backend);
        assert.equal(capabilities.canSendBusinessInput, true);
        assert.equal(preview.definition.appDigest, app.appDigest);
        const offset = report.requests.length;
        if (previous) {
          // A separate Host has reopened the database. Replay the first
          // run without another upstream request or a second tool call.
          report.phase = "restart replay";
          const prior = app.resume(session, previous.runId);
          assert.deepEqual(
            await Array.fromAsync(prior.events(previous.cursor)),
            previous.tail,
          );
          assert.deepEqual(await prior.result(), previous.result);
          assert.equal(report.requests.length, previous.requests);
          assert.equal(calls, 0);
          stats.restartReplay = true;
        }
        report.phase = "start";
        const req = { requestId: randomUUID(), input };
        const run = await app.start(session, req);
        const events = [];
        report.phase = "events";
        for await (const event of run.events()) {
          events.push(event);
          if (event.type === "message.delta") {
            stats.firstTextMs ??= Math.round(performance.now() - start);
            stats.deltas++;
          }
          if (event.type === "approval.requested") {
            const { title, options, requestId, callId } = event.data;
            assert.ok(
              claude &&
                i === 1 &&
                ++stats.approvals === 1 &&
                callId &&
                title === "mcp__kernel_host__lookup" &&
                options.some(
                  (x) =>
                    x.id === "allow" &&
                    x.effect === "allow" &&
                    x.scope === "once",
                ),
            );
            await run.control({
              type: "approval",
              requestId,
              optionId: "allow",
            });
          }
          if (
            event.type === "approval.resolved" &&
            event.data.optionId === "allow"
          )
            stats.resolved++;
        }
        const result = await run.result();
        stats.ms = Math.round(performance.now() - start);
        stats.status = result.status;
        stats.events = events.length;
        stats.codes = events
          .filter((e) => e.type === "run.diagnostic")
          .map((e) => e.data.code)
          .filter((s) => /^[a-z_.-]{1,60}$/i.test(s));
        stats.role = result.text.includes(role);
        stats.skill = result.text.includes(skill);
        stats.task =
          i === 0
            ? /\b83\b/.test(result.text) && !result.text.includes(reference)
            : result.text.includes(reference) &&
              !!tool &&
              result.text.includes(tool);
        stats.calls = calls;
        stats.hooks = hooks;
        report.phase = "validate";
        assert.equal(result.status, "succeeded");
        assert.ok(stats.role && stats.skill && stats.task);
        assert.equal(stats.resolved, claude ? i : 0);
        assert.equal(calls, i);
        assert.equal(hooks, i);
        const final = events.findLast((e) => e.type === "message.completed");
        const deltas = events.filter(
          (e) =>
            e.type === "message.delta" &&
            e.data.messageId === final?.data.messageId,
        );
        assert.ok(
          deltas.length &&
            deltas.map((e) => e.data.text).join("") === final.data.text,
        );
        assert.equal(events.filter((e) => e.type === "run.status").length, 1);
        assert.equal(events.at(-1).sequence, result.cursor);
        assert.ok(
          events.every(
            (e, k) => !k || e.sequence === events[k - 1].sequence + 1,
          ),
        );
        report.phase = "reconnect";
        const replay = await app.start(session, req);
        assert.equal(replay.created, false);
        assert.deepEqual(await replay.result(), result);
        await assert.rejects(
          app.start(session, { ...req, input: "another request" }),
          { code: "CONFLICT" },
        );
        const tail = await Array.fromAsync(
          app.resume(session, run.runId).events(events[0].sequence),
        );
        assert.deepEqual(tail, events.slice(1));
        stats.replay = true;
        previous = {
          runId: run.runId,
          cursor: events[0].sequence,
          tail,
          result,
          requests: report.requests.length,
        };
        const observed = report.requests.slice(offset);
        assert.ok(verified(observed, route.model));
        assert.ok(observed.some((r) => r.role && r.skill && r.reference));
        if (backend === "dsh")
          assert.ok(observed.every((r) => r.effort === "medium"));
      } finally {
        await app.close();
      }
    }
    report.phase = "ledger";
    const database = new DatabaseSync(db, { readOnly: true });
    try {
      const count = (query) => database.prepare(query).get().n;
      assert.equal(
        count(
          "SELECT COUNT(*) n FROM ak_host_v1_runs WHERE status='succeeded'",
        ),
        2,
      );
      assert.equal(
        count(
          "SELECT COUNT(*) n FROM ak_host_v1_tools WHERE status='succeeded'",
        ),
        1,
      );
      assert.equal(
        count(
          "SELECT COUNT(*) n FROM ak_host_v1_sessions WHERE active_lease IS NOT NULL",
        ),
        0,
      );
      assert.equal(
        count(
          "SELECT COUNT(*) n FROM ak_host_v1_native_resume WHERE native_id IS NOT NULL AND lease_key IS NULL",
        ),
        1,
      );
      assert.equal(
        count(
          "SELECT COUNT(*) n FROM ak_rust_v1_turn t JOIN ak_host_v1_native_resume r ON t.bound_id=r.native_id WHERE r.lease_key IS NULL",
        ),
        2,
      );
      report.sharedNativeBinding = true;
      assert.equal(
        count("SELECT COUNT(DISTINCT bound_id) n FROM ak_rust_v1_turn"),
        1,
      );
    } finally {
      database.close();
    }
    report.phase = "passed";
  } finally {
    await runtime?.close();
    await rm(root, { recursive: true, force: true });
  }
}

for (const backend of engines) {
  const report = {
    backend,
    model: route.model,
    phase: "setup",
    turns: [],
    requests: [],
  };
  try {
    await check(backend, report);
  } catch (error) {
    process.exitCode = 1;
    report.error = /^[A-Z_]{1,48}$/.test(error.code) ? error.code : "FAILED";
    report.line = error.stack?.match(
      /live-(?:managed|controls|stream)\.mjs:\d+/,
    )?.[0];
  }
  console.log(JSON.stringify(report));
}
