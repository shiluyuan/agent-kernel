import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, "dist");
const dsh = join(dist, "dsh");
await mkdir(dsh, { recursive: true });
for (const name of [
  "dsh-endpoint.yml", "dsh-host.yml", "dsh-policy.yml", "dsh-prompt.yml",
  "dsh-questions.yml", "dsh-responses.yml",
]) await cp(join(root, name), join(dsh, name));

// Source files live one directory below the published dist tree. Rebase the
// sibling Host imports after compilation so the bridge package stays source-
// typed while the published runtime resolves the real Host package directory.
async function rewrite(directory: string, nested = false): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await rewrite(path, nested || entry.name === "dsh");
    else if (entry.name.endsWith(".mjs")) {
      let text = await readFile(path, "utf8");
      const prefix = nested ? "../../../../bindings/host/" : "../../../bindings/host/";
      text = text.replaceAll(
        nested ? "../../../bindings/host/" : "../../bindings/host/",
        prefix,
      );
      await writeFile(path, text);
    }
  }
}
await rewrite(dist);
