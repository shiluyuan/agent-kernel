// Only for isolated acceptance runs with a loopback relay and a fresh root.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { model as defaultModel } from "./go-relay.mjs";

export async function goRuntime(
  backend,
  root,
  { token, origin, model = defaultModel },
  bridge,
  codex,
) {
  if (!["codex", "claude", "dsh"].includes(backend))
    throw Error("Unknown backend");
  const home = join(root, "home"),
    cwd = join(root, "workspace");
  await Promise.all([home, cwd, join(root, "dsh")].map((p) => mkdir(p)));
  const env = {
    HOME: home,
    TMPDIR: join(root, "tmp"),
    PATH: dirname(process.execPath) + ":/usr/bin:/bin",
    NO_PROXY: "127.0.0.1,localhost",
  };
  await mkdir(env.TMPDIR);
  const program = { command: process.execPath, args: [bridge], env };
  if (backend === "codex") {
    if (!codex) throw Error("Missing Codex executable");
    program.command = resolve(codex);
    program.args = ["app-server", "--listen", "stdio://"];
    Object.assign(env, { CODEX_HOME: home, RUN_TOKEN: token });
    const catalog = join(home, "models.json");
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
            base_instructions:
              "Follow the instructions and tools supplied by the host.",
            support_verbosity: false,
            truncation_policy: { mode: "tokens", limit: 10000 },
            experimental_supported_tools: [],
          },
        ],
      }),
    );
    const toml = [
      "model_catalog_json=" + JSON.stringify(catalog),
      "model=" + JSON.stringify(model),
      'model_provider="acceptance"',
      'web_search="disabled"',
      "project_doc_max_bytes=0",
      "[features]",
      "shell_tool=false",
      "plugins=false",
      "multi_agent=false",
      "multi_agent_v2=false",
      "[model_providers.acceptance]",
      'name="Kernel acceptance"',
      "base_url=" + JSON.stringify(origin + "/v1"),
      'wire_api="responses"',
      'env_key="RUN_TOKEN"',
      "supports_websockets=false",
      "request_max_retries=0",
      "stream_max_retries=0",
    ].join("\n");
    await writeFile(join(home, "config.toml"), toml, { mode: 0o600 });
  } else if (backend === "claude") {
    Object.assign(env, {
      ANTHROPIC_BASE_URL: origin,
      ANTHROPIC_AUTH_TOKEN: token,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      ENABLE_TOOL_SEARCH: "false",
    });
  } else {
    Object.assign(env, {
      // Load the packaged addon directly when the installation is read-only.
      NARB_DISABLE_NATIVE_CACHE: "1",
      DSH_HOME: join(root, "dsh"),
      DSH_OPENAI_BASE_URL: origin + "/v1",
      DSH_OPENAI_API_KEY: token,
    });
  }
  return { program, cwd };
}
