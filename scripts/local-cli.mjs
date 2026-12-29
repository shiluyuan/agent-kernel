// Installation-time discovery only. SDK protocols are coupled to CLI versions.
// Do not use interactive login checks, the user's HOME or the project's cwd.
import { execFileSync } from "node:child_process";
import {
  access,
  constants,
  mkdtemp,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { tmpdir } from "node:os";

// Resolve the native program behind the npm launcher. A script cannot be
// mounted by itself into an isolated Codex workspace.
export async function nativeCodex(launcher) {
  const path = await realpath(launcher);
  if (!path.endsWith("/bin/codex.js")) return path;
  const platform = process.platform;
  const arch = process.arch;
  const triple =
    (arch === "arm64" ? "aarch64" : "x86_64") +
    (platform === "darwin" ? "-apple-darwin" : "-unknown-linux-musl");
  const pkg = "codex-" + platform + "-" + arch;
  for (const dir of ["../node_modules/@openai", "../.."]) {
    try {
      return await realpath(
        join(dirname(path), dir, pkg, "vendor", triple, "bin/codex"),
      );
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }
  throw Error("Missing native Codex dependency");
}

export async function chooseCli(name, expected, env = process.env) {
  const specific = env["KERNEL_" + name.toUpperCase() + "_BIN"];
  if (specific && !isAbsolute(specific))
    throw Error("Expected absolute CLI path: " + name);
  const locations = specific
    ? [specific]
    : (env.PATH ?? "")
        .split(delimiter)
        .filter(
          (p) =>
            isAbsolute(p) &&
            !p.includes("node_modules") &&
            resolve(p) !== process.cwd() &&
            !resolve(p).startsWith(process.cwd() + "/"),
        )
        .map((dir) => join(dir, name));
  const home = await mkdtemp(join(tmpdir(), "kernel-cli-"));
  try {
    for (const item of locations) {
      try {
        const path =
          name === "codex" ? await nativeCodex(item) : await realpath(item);
        if (!(await stat(path)).isFile()) continue;
        // The DSH SDK passes a JS module to Node. A desktop shell launcher
        // cannot be used here. Codex's isolated mount requires a native binary.
        if (name === "dsh" && !/\.[cm]?js$/.test(path)) continue;
        if (name === "codex" && /\.[cm]?js$/.test(path)) continue;
        await access(path, constants.X_OK);
        const result = execFileSync(path, ["--version"], {
          encoding: "utf8",
          cwd: home,
          timeout: 10000,
          maxBuffer: 4096,
          stdio: ["ignore", "pipe", "ignore"],
          env: {
            HOME: home,
            TMPDIR: home,
            CLAUDE_CONFIG_DIR: home,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            PATH: dirname(process.execPath) + ":/usr/bin:/bin",
          },
        }).trim();
        if (result === expected) return path;
      } catch {
        // An incompatible optional host tool does not invalidate the SDK.
      }
    }
    if (specific)
      throw Error(
        "Unavailable or incompatible KERNEL_" + name.toUpperCase() + "_BIN",
      );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
