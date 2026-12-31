// Run explicitly on the deployment host. stdout is a single shareable JSON report.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createKernelClient } from "../bindings/node/dist/index.mjs";
import { verifyWorktree } from "./codex-worktree.mjs";

const binary = resolve(
  process.env.KERNEL_BIN ??
    fileURLToPath(new URL("../bin/agent-kernel", import.meta.url)),
);
const model = process.env.KERNEL_MODEL;
const report = {
  schemaVersion: 1,
  backend: "codex",
  model,
  checkedAt: new Date().toISOString(),
  kernelVersion: null,
  runtimeVersion: null,
  checks: {},
};

function version(command, pattern, env) {
  try {
    const result = execFileSync(command, ["--version"], {
      encoding: "utf8",
      timeout: 5000,
      env,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return result.trim().match(pattern)?.[1] ?? null;
  } catch {
    return null;
  }
}
async function check(name, allowed, verify) {
  if (!allowed) {
    report.checks[name] = {
      status: "not_tested",
      reason: "policy_prerequisite_missing",
    };
    return;
  }
  try {
    await verify();
    report.checks[name] = { status: "passed" };
  } catch (error) {
    // Never serialize engine stderr, assertion values, config paths or credentials.
    const reason =
      error instanceof ProbeFailure
        ? error.message
        : error.code === "ERR_ASSERTION"
          ? "worktree_evidence_missing"
          : "execution_failed";
    report.checks[name] = { status: "failed", reason };
  }
}
class ProbeFailure extends Error {}
async function turn(path, callback) {
  const marker = randomUUID();
  let calls = 0,
    text = "";
  const client = await createKernelClient({
    binary,
    config: path,
    commitEvent(event) {
      if (event.type === "message.completed") text = event.data.text;
    },
    invokeTool(req) {
      if (
        !callback ||
        req.tool !== "lookup" ||
        req.input?.word !== "peach" ||
        ++calls !== 1
      )
        return { status: "denied", error: "Unexpected probe call" };
      return { status: "succeeded", output: marker };
    },
  });
  try {
    await client.start({
      executionId: randomUUID(),
      epoch: "1",
      runId: randomUUID(),
      sessionId: randomUUID(),
      model,
      backend: "codex",
      policyRef: "default",
      workspaceRef: "project",
      input: callback
        ? "Call lookup once with word=peach. Return the token from the result verbatim."
        : "Return this exact token. Use no tools. " + marker,
      requiredCapabilities: callback ? ["callback-tools"] : [],
      tools: callback ? [{ name: "lookup", transport: "callback" }] : [],
    });
    const end = await client.completion;
    if (end.data.cleanup !== "confirmed")
      throw new ProbeFailure("cleanup_unconfirmed");
    if (end.data.outcome !== "succeeded") throw new ProbeFailure("run_failed");
    if (callback && calls !== 1)
      throw new ProbeFailure("callback_not_confirmed");
    if (!text?.includes(marker))
      throw new ProbeFailure("response_marker_missing");
  } finally {
    await client.close();
  }
}
async function probe() {
  if (!model || !process.env.KERNEL_LIVE_CONFIG) throw new Error();
  const config = JSON.parse(
    await readFile(process.env.KERNEL_LIVE_CONFIG, "utf8"),
  );
  const policy = config.policies?.default;
  if (
    !policy?.workspaces.includes("project") ||
    !policy.backends.includes("codex")
  )
    throw new Error();
  const mount = config.workspaces.project;
  report.kernelVersion = version(binary, /^agent-kernel\s+([\w.+-]+)$/);
  const program = config.backends.codex;
  const env = Object.fromEntries(
    (program.inheritEnv ?? [])
      .filter((k) => k in process.env)
      .map((k) => [k, process.env[k]]),
  );
  report.runtimeVersion = version(
    program.command,
    /^codex(?:-cli)?\s+([\w.+-]+)$/,
    { ...env, ...program.env },
  );
  const temp = await mkdtemp(join(tmpdir(), "kernel-probe-config-"));
  try {
    const workspace = await mkdtemp(join(mount, ".kernel-probe-"));
    try {
      const path = join(temp, "config.json");
      await writeFile(
        path,
        JSON.stringify({
          ...config,
          workspaces: { ...config.workspaces, project: workspace },
          policies: {
            ...config.policies,
            default: { ...policy, codexSandbox: "read-only" },
          },
        }),
        { mode: 0o600 },
      );
      await check("chat", true, () => turn(path, false));
      await check(
        "hostTool",
        policy.capabilities?.includes("callback-tools") &&
          policy.tools?.lookup &&
          !policy.tools.lookup.mcpServer,
        () => turn(path, true),
      );
      await check(
        "nativeEdit",
        policy.codexSandbox === "workspace-write" &&
          policy.capabilities?.includes("file-diffs"),
        () =>
          verifyWorktree({
            config,
            model,
            binary,
            mode: "native",
            parent: workspace,
            configDir: temp,
            resume: false,
          }),
      );
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
try {
  await probe();
  if (Object.values(report.checks).some((c) => c.status === "failed"))
    process.exitCode = 1;
} catch {
  report.error = "probe_setup_or_cleanup_failed";
  process.exitCode = 2;
}
console.log(JSON.stringify(report));
