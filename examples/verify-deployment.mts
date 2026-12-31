// Explicit, bounded deployment check. See docs/verify-deployment.md.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, open, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createKernelClient } from "../bindings/node/dist/index.mjs";

function number(value, min, max) {
  if (!/^(0|[1-9]\d*)$/.test(value) || +value < min || +value > max)
    throw Error();
  return +value;
}

async function options() {
  const { values: v } = parseArgs({
    options: {
      live: { type: "boolean" },
      fixture: { type: "boolean" },
      resume: { type: "boolean" },
      backend: { type: "string" },
      rounds: { type: "string" },
      concurrency: { type: "string", default: "1" },
      "duration-ms": { type: "string" },
      "interval-ms": { type: "string", default: "0" },
      report: { type: "string" },
    },
  });
  const rounds = number(v.rounds, 1, 1000);
  const durationMs = number(v["duration-ms"], 1, 86400000);
  const intervalMs = number(v["interval-ms"], 0, durationMs);
  const concurrency = number(v.concurrency, 1, 8);
  const pairSize = v.resume ? 2 : 1;
  const model = process.env.KERNEL_MODEL?.trim();
  const configPath = v.live
    ? process.env.KERNEL_LIVE_CONFIG
    : process.env.KERNEL_FIXTURE_CONFIG;
  if (
    !!v.live === !!v.fixture ||
    !["codex", "dsh", "claude"].includes(v.backend) ||
    !model ||
    !configPath?.trim() ||
    !v.report?.trim() ||
    rounds % pairSize ||
    concurrency > rounds / pairSize ||
    (Math.ceil(rounds / pairSize / concurrency) * pairSize - 1) * intervalMs >=
      durationMs
  )
    throw Error();
  const config = resolve(configPath);
  const binary = resolve(
    process.env.KERNEL_BIN ??
      fileURLToPath(new URL("../bin/agent-kernel", import.meta.url)),
  );
  if (!(await stat(config)).isFile() || !(await stat(binary)).isFile())
    throw Error();
  await access(binary, constants.X_OK);
  await access(config, constants.R_OK);
  // Reserve the destination before incurring any provider cost.
  const file = await open(v.report, "wx", 0o600);
  return {
    binary,
    config,
    model,
    file,
    pairSize,
    plan: {
      mode: v.live ? "live" : "fixture",
      backend: v.backend,
      resume: !!v.resume,
      rounds,
      concurrency,
      durationMs,
      intervalMs,
    },
  };
}

async function verify({ binary, config, model, pairSize, plan }) {
  const started = performance.now();
  const deadline = started + plan.durationMs;
  const report = {
    schemaVersion: 1,
    ...plan,
    startedAt: new Date().toISOString(),
    attempted: 0,
    passed: 0,
    resumed: 0,
    cleanupConfirmed: 0,
    failure: null,
  };
  const timings = [];
  const controller = new AbortController();
  const { signal } = controller;
  function stop(reason) {
    if (!signal.aborted) {
      report.failure = reason;
      controller.abort();
    }
  }
  function expired() {
    if (performance.now() >= deadline) stop("deadline");
    return signal.aborted;
  }
  const timer = setTimeout(() => stop("deadline"), plan.durationMs);
  const interrupt = () => stop("interrupted");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);

  async function turn(sessionId, code, prior) {
    if (expired()) return;
    const runId = randomUUID();
    let client,
      native,
      accepted = 0,
      answers = 0,
      matched = false;
    const begin = performance.now();
    const cancel = () => void client.close().catch(() => {});
    try {
      client = await createKernelClient({
        binary,
        config,
        closeTimeoutMs: 10000,
        requestTimeoutMs: Math.max(
          1,
          Math.min(20000, Math.ceil(deadline - begin)),
        ),
        // Disposable synthetic runs only. Never persist raw event payloads.
        commitEvent({ type, data, runId: current, sessionId: session, scope }) {
          if (session !== sessionId) return stop("identity");
          // Session metadata shares the execution cursor but cannot count as
          // this run's answer, acceptance or session binding.
          if (scope === "session") {
            if (current !== null || (type === "session.state_observed" &&
                data.nativeSessionId !== native)) return stop("identity");
            return;
          }
          if (current !== runId) return stop("identity");
          if (type === "runtime.session_bound") {
            if (
              native ||
              !data.nativeSessionId ||
              (prior && prior !== data.nativeSessionId)
            )
              return stop("identity");
            native = data.nativeSessionId;
          }
          if (type === "run.input_accepted") accepted++;
          if (type === "message.completed" && data.phase !== "commentary") {
            answers++;
            matched =
              accepted === 1 &&
              data.role === "assistant" &&
              typeof data.text === "string" &&
              data.text.trim() === code;
          }
          if (
            /^(tool\.|approval\.requested|interaction\.requested|delegation\.)/.test(
              type,
            )
          )
            stop("unexpected_action");
        },
      });
      if (expired()) return;
      signal.addEventListener("abort", cancel, { once: true });
      report.attempted++;
      await client.start({
        executionId: randomUUID(),
        epoch: prior ? "2" : "1",
        sessionId,
        runId,
        backend: plan.backend,
        model,
        workspaceRef: "project",
        policyRef: "default",
        requiredCapabilities: plan.resume
          ? ["stream", "native-resume"]
          : ["stream"],
        ...(prior ? { nativeSessionId: prior } : {}),
        input: prior
          ? "Repeat only the exact code from my previous turn. Use no tools."
          : "Use no tools. Return only this exact code: " + code,
      });
      const { data } = await client.completion;
      if (data.cleanup !== "confirmed") return stop("cleanup");
      report.cleanupConfirmed++;
      if (expired()) return;
      if (data.outcome !== "succeeded") return stop("outcome");
      if (!native || accepted !== 1) return stop("protocol");
      if (answers !== 1 || !matched) return stop("answer");
    } catch {
      if (!expired()) stop("worker");
      return;
    } finally {
      signal.removeEventListener("abort", cancel);
      try {
        await client?.close();
      } catch {
        stop("shutdown");
      }
    }
    if (expired()) return;
    timings.push(Math.ceil(performance.now() - begin));
    report.passed++;
    if (prior) report.resumed++;
    return native;
  }

  let reserved = 0;
  async function lane() {
    let first = true;
    while (!expired() && reserved < plan.rounds) {
      reserved += pairSize;
      const sessionId = randomUUID();
      const code = "CHECK-" + randomUUID();
      let native;
      for (let i = 0; i < pairSize; i++) {
        if (!first && plan.intervalMs)
          await sleep(plan.intervalMs, undefined, { signal }).catch(() => {});
        first = false;
        if (expired()) return;
        native = await turn(sessionId, code, native);
        if (!native) return;
      }
    }
  }
  try {
    await Promise.all(Array.from({ length: plan.concurrency }, lane));
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
  timings.sort((a, b) => a - b);
  return {
    ...report,
    elapsedMs: Math.ceil(performance.now() - started),
    p95PassedMs: timings[Math.ceil(timings.length * 0.95) - 1] ?? null,
    status:
      !report.failure && report.passed === plan.rounds ? "passed" : "failed",
  };
}

async function main() {
  let opts;
  try {
    opts = await options();
  } catch {
    console.error(
      '{"status":"not_tested","reason":"invalid_options_or_paths"}',
    );
    return 2;
  }
  try {
    const report = await verify(opts);
    const line = JSON.stringify(report);
    await opts.file.writeFile(line + "\n");
    await opts.file.sync();
    await opts.file.close();
    console.log(line);
    return report.status === "passed" ? 0 : 1;
  } catch {
    await opts.file.close().catch(() => {});
    console.error(
      '{"status":"failed","reason":"verification_or_report_error"}',
    );
    return 1;
  }
}

process.exitCode = await main();
