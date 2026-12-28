// Both commands use the same direct dependencies. npm resolves the transitive
// closure and platform variants from the committed lockfile.
const sdk = {
  claude: ["@anthropic-ai/claude-agent-sdk"],
  dsh: [
    "@deepseek-ai/dsh-sdk-client",
    "@deepseek-ai/node-addon-system",
    "@modelcontextprotocol/client",
  ],
};

export function selectEngines(args) {
  let engine;
  if (!args.length) engine = "all";
  else if (args.length === 1 && args[0] === "--sdk-only") engine = "sdk";
  else if (
    args.length === 2 &&
    args[0] === "--engine" &&
    ["all", "codex", "claude", "dsh"].includes(args[1])
  )
    engine = args[1];
  else throw Error("Expected --sdk-only or --engine codex|claude|dsh|all");
  const has = (name) =>
    engine === "all" ||
    engine === name ||
    (engine === "sdk" && name !== "codex");
  return {
    codex: has("codex"),
    claude: has("claude"),
    dsh: has("dsh"),
    packages: Object.keys(sdk)
      .filter(has)
      .flatMap((key) => sdk[key]),
  };
}
