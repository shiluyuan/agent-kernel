// Runs the same Node host used with a real engine, with an isolated local echo bridge.
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const local = (file) => fileURLToPath(new URL(file, import.meta.url));
const dir = await mkdtemp(join(tmpdir(), "agent-kernel-first-run-"));
try {
  const config = join(dir, "kernel.json");
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { project: dir },
      backends: {},
      policies: {
        default: {
          backends: ["bridge-v1"],
          workspaces: ["project"],
          bridgeAgents: ["echo"],
          capabilities: ["stream"],
        },
      },
      bridgeAgents: {
        echo: {
          program: {
            command: process.execPath,
            args: [local("echo-bridge.mjs")],
          },
          capabilities: ["stream"],
        },
      },
    }),
  );
  const child = spawnSync(
    process.execPath,
    [local("run.mjs"), config, "bridge-v1", "Hello from Agent Kernel", "echo"],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        KERNEL_JOURNAL: process.env.KERNEL_JOURNAL
          ? resolve(process.env.KERNEL_JOURNAL)
          : join(dir, "events.sqlite"),
        KERNEL_MODEL: "",
        KERNEL_RESUME: "",
      },
    },
  );
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
} finally {
  await rm(dir, { recursive: true, force: true });
}
