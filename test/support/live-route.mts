// Billable test fixtures. Only this process holds the upstream secret.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { goRuntime } from "./go-runtime.mjs";
import { liveRelay, model as flash } from "./go-relay.mjs";
import { nativeCodex } from "../../scripts/local-cli.mjs";

// The acceptance files are compiled into target/ts-runtime before execution.
// Resolving from import.meta.dirname would therefore point at the staged
// runtime instead of the repository and make the default Codex launcher
// unavailable. The test is always launched from the repository root, while
// KERNEL_SOURCE_ROOT lets packaged runners provide an explicit checkout.
const repo = resolve(process.env.KERNEL_SOURCE_ROOT ?? process.cwd());

export function selectRoutes(...providers) {
  const keys = new Map([
    ["deepseek", process.env.KERNEL_GO_KEY],
    ["luna", process.env.KERNEL_LUNA_KEY],
  ]);
  const baseUrl = process.env.KERNEL_LUNA_BASE_URL;
  delete process.env.KERNEL_LUNA_BASE_URL;
  delete process.env.KERNEL_GO_KEY;
  delete process.env.KERNEL_LUNA_KEY;
  return providers.map((provider) => {
    const key = keys.get(provider);
    if (!key) throw Error("Explicit DeepSeek Go or Luna credentials required");
    return provider === "deepseek" ? { key, model: flash } : { key, model: "gpt-5.6-luna", baseUrl };
  });
}

export function selectRoute(provider) {
  return selectRoutes(provider)[0];
}

export function verified(receipts, model) {
  return (
    receipts.length > 0 &&
    receipts.every(
      (r) =>
        r.status === 200 &&
        r.completed &&
        r.stream &&
        r.metered &&
        r.models.length === 1 &&
        r.models[0] === model,
    )
  );
}

export async function liveRuntime(
  root,
  backend,
  route,
  receipts,
  inspect,
  limit,
) {
  const { model } = route;
  const relay = await liveRelay({
    backend,
    ...route,
    receipts,
    inspect,
    limit,
  });
  const converted = backend === "claude" && model !== flash;
  let adapter, closed;
  async function close() {
    if (adapter && adapter.exitCode === null && !adapter.signalCode) {
      const timer = setTimeout(() => adapter.kill("SIGKILL"), 4000);
      adapter.stdin.end();
      await closed;
      clearTimeout(timer);
    }
    await relay.close();
  }
  try {
    let origin = relay.origin;
    if (converted) {
      const script = fileURLToPath(
        new URL("./live-messages.py", import.meta.url),
      );
      adapter = spawn(
        process.env.KERNEL_LITELLM_PYTHON ?? "python3",
        ["-I", script],
        {
          cwd: root,
          env: {
            HOME: root,
            PATH: "/usr/bin:/bin",
            LITELLM_LOCAL_MODEL_COST_MAP: "True",
            LITELLM_TELEMETRY: "False",
            NO_PROXY: "127.0.0.1,localhost",
          },
          stdio: ["pipe", "pipe", "ignore"],
        },
      );
      closed = new Promise((resolve) => adapter.once("close", resolve));
      const lines = createInterface({ input: adapter.stdout });
      const ready = Promise.race([
        once(lines, "line").then(([line]) => Number(line)),
        once(adapter, "close").then(() => {
          throw Error("adapter");
        }),
      ]);
      adapter.stdin.on("error", () => {});
      adapter.stdin.write(
        JSON.stringify({ model, origin, token: relay.token }) + "\n",
      );
      const timer = setTimeout(() => adapter.kill(), 20000);
      const port = await ready.finally(() => clearTimeout(timer));
      if (!Number.isInteger(port) || port <= 0 || port > 65535)
        throw Error("adapter");
      origin = "http://127.0.0.1:" + port;
    }
    const cli =
      backend === "codex"
        ? await nativeCodex(
            process.env.KERNEL_CODEX_BIN ??
              join(repo, "bridges/codex-cli/node_modules/.bin/codex"),
          )
        : undefined;
    const { program, cwd } = await goRuntime(
      backend,
      root,
      { token: relay.token, origin, model },
      join(repo, "bridges/sdk-node/dist/bridge.mjs"),
      cli,
    );
    return { program, cwd, origin, converted, close };
  } catch (error) {
    await close();
    throw error;
  }
}
