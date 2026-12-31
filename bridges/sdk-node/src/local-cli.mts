// Only an operator-created installation may bind a local program. Never accept
// path overrides from the model, a workspace, the browser or a parent login.
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";

function readBindings(): Record<string, string> {
  try {
    return JSON.parse(
      readFileSync(new URL("./local-cli.json", import.meta.url), "utf8"),
    );
  } catch (error) {
    if (!(error instanceof Error) || !((error as NodeJS.ErrnoException).code === "ENOENT")) throw error;
    return {};
  }
}
const bindings = readBindings();
export function localCli(name: string): string | undefined {
  if (process.env.AGENT_KERNEL_CLI_SOURCE === "bundled") return undefined;
  const file = bindings[name];
  if (file === undefined && process.env.AGENT_KERNEL_CLI_SOURCE === "host") {
    throw Error("No compatible local CLI is bound to this installation.");
  }
  if (file === undefined) return undefined;
  if (!isAbsolute(file) || realpathSync(file) !== file) {
    throw Error("Local CLI binding changed. Prepare a fresh installation.");
  }
  return file;
}
