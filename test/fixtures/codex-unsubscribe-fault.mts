// Forward the actual app-server protocol, replacing only the first successful
// thread/unsubscribe response. The parent test checks that this path ran.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";

const [, , marker, bin, ...args] = process.argv;
const app = spawn(bin, args, { stdio: ["pipe", "pipe", "inherit"] });
let target;
const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (target === undefined && method === "thread/unsubscribe") target = id;
  app.stdin.write(line + "\n");
});
input.on("close", () => app.stdin.end());
for await (const line of createInterface({ input: app.stdout })) {
  const { id, result } = JSON.parse(line);
  if (target !== undefined && id === target && result?.status) {
    writeFileSync(marker, result.status, { flag: "wx" });
    target = null;
    process.stdout.write(
      JSON.stringify({
        id,
        error: { code: -32010, message: "Injected unsubscribe error" },
      }) + "\n",
    );
  } else process.stdout.write(line + "\n");
}
