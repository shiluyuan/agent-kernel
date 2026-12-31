// Explicit, billable, isolated Worker acceptance for the two extension transports.
import { liveRuntime, selectRoute, verified } from "./support/live-route.mjs";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { privateDir } from "./support/temp-dir.mjs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { once } from "node:events";
const [provider, ...backends] = process.argv.slice(2);
const route = selectRoute(provider);
assert.ok(
  backends.length &&
    new Set(backends).size === backends.length &&
    backends.every((x) => ["dsh", "codex", "claude"].includes(x)),
);
for (const backend of backends) {
  const root = await privateDir("ak-ext-"),
    receipts = [];
  let relay;
  try {
    relay = await liveRuntime(root, backend, route, receipts);
    const f = join(root, "base.json");
    await writeFile(
      f,
      JSON.stringify({
        backends: { [backend]: relay.program },
        timeoutSeconds: 100,
      }),
      { mode: 0o600 },
    );
    for (const kind of ["mcp", "tool"]) {
      const offset = receipts.length;
      const c = spawn(
        process.execPath,
        [fileURLToPath(new URL("./live-extensions.mjs", import.meta.url)), backend, kind],
        {
          env: {
            PATH: process.env.PATH,
            HOME: root,
            TMPDIR: tmpdir(),
            KERNEL_BIN: process.env.KERNEL_BIN,
            KERNEL_LIVE_CONFIG: f,
            KERNEL_MODEL: route.model,
          },
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 135000,
        },
      );
      let out = "",
        err = "";
      c.stdout.on("data", (d) => (out += d));
      c.stderr.on("data", (d) => (err += d));
      const [code] = await once(c, "close");
      const detail =
        code === 0
          ? JSON.parse(out)
          : err
              .split("\n")
              .filter((s) => s.includes("live-extensions.mjs:"))
              .map((s) => s.match(/mjs:\d+/)?.[0]);
      console.log(
        JSON.stringify({
          provider,
          backend,
          kind,
          code,
          detail,
          receipts: receipts.slice(offset),
        }),
      );
      if (code !== 0 || !verified(receipts.slice(offset), route.model)) {
        process.exitCode = 1;
        break;
      }
    }
  } finally {
    await relay?.close();
    await rm(root, { recursive: true, force: true });
  }
}
