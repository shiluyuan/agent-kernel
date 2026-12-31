import { cp, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const dist = join(root, "dsh");
await mkdir(dist, { recursive: true });
for (const name of [
  "dsh-endpoint.yml",
  "dsh-host.yml",
  "dsh-policy.yml",
  "dsh-prompt.yml",
  "dsh-questions.yml",
  "dsh-responses.yml",
]) {
  await cp(join(root, name), join(dist, name));
}
