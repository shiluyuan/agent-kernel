// Opt-in acceptance. Only creates and edits files inside a freshly allocated repository.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createKernelClient } from "../bindings/node/dist/index.mjs";

// The caller supplies an operator-owned configuration and a directory on the target mount.
export async function verifyWorktree({
  config,
  model,
  binary,
  mode,
  parent,
  configDir,
  resume,
  proofPath,
}) {
  const policy = config.policies?.default;
  assert.ok(
    policy?.workspaces.includes("project") && policy.backends.includes("codex"),
  );
  assert.equal(
    policy.codexSandbox ?? "read-only",
    mode === "native" ? "workspace-write" : "read-only",
  );
  const dir = await mkdtemp(join(parent, "kernel-worktree-"));
  const primary = join(dir, "primary"),
    work = join(dir, "task"),
    cfg = join(configDir ?? dir, "worktree.json");
  const git = (cwd, ...args) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  const marker = "review-" + randomUUID(),
    memory = "thread-" + randomUUID();
  const before = "state=pending\n",
    after = "state=" + marker + "\n";
  const sessionId = randomUUID(),
    editRun = randomUUID();
  let calls = 0;

  async function turn(runId, input, nativeSessionId) {
    const facts = [];
    const c = await createKernelClient({
      binary,
      config: cfg,
      commitEvent: (fact) => facts.push(fact),
      async invokeTool(req) {
        assert.equal(mode, "host-tool");
        assert.equal(runId, editRun);
        assert.equal(req.tool, "set_review_state");
        assert.deepEqual(req.input, { state: marker });
        assert.equal(await readFile(join(work, "note.txt"), "utf8"), before);
        await writeFile(
          join(work, "note.txt"),
          "state=" + req.input.state + "\n",
        );
        calls++;
        return { status: "succeeded", output: "Saved note.txt" };
      },
    });
    try {
      await c.start({
        executionId: randomUUID(),
        epoch: "1",
        sessionId,
        runId,
        backend: "codex",
        workspaceRef: "project",
        policyRef: "default",
        model,
        input,
        requiredCapabilities: nativeSessionId
          ? ["native-resume"]
          : mode === "native"
            ? ["file-diffs"]
            : ["callback-tools"],
        ...(nativeSessionId ? { nativeSessionId } : {}),
        ...(mode === "host-tool" && !nativeSessionId
          ? { tools: [{ name: "set_review_state", transport: "callback" }] }
          : {}),
      });
      const end = await c.completion;
      assert.equal(end.data.outcome, "succeeded", String(end.data.reason));
      assert.equal(end.data.cleanup, "confirmed");
      return {
        facts,
        thread: facts.find((f) => f.type === "runtime.session_bound")?.data
          .nativeSessionId,
        answer: facts
          .filter((f) => f.type === "message.completed")
          .map((f) => f.data.text)
          .join("\n"),
      };
    } finally {
      await c.close();
    }
  }
  try {
    await mkdir(primary);
    git(primary, "init", "-q");
    await writeFile(join(primary, "note.txt"), before);
    git(primary, "add", "note.txt");
    git(
      primary,
      "-c",
      "user.name=Acceptance",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "base",
    );
    git(primary, "worktree", "add", "--quiet", "--detach", work, "HEAD");
    config = { ...config, workspaces: { ...config.workspaces, project: work } };
    await writeFile(cfg, JSON.stringify(config), { mode: 0o600 });
    const method =
      mode === "native"
        ? "Use the native apply_patch tool, no shell, to change only note.txt"
        : "Call the provided set_review_state tool exactly once";
    const first = await turn(
      editRun,
      method +
        ". Replace state=pending with state=" +
        marker +
        ". Remember the separate conversation reference " +
        memory +
        ". Reply DONE when saved.",
    );
    assert.equal(
      await readFile(join(work, "note.txt"), "utf8"),
      after,
      "verified file bytes after edit",
    );
    assert.equal(git(work, "status", "--porcelain"), " M note.txt\n");
    assert.equal(git(primary, "status", "--porcelain"), "");
    assert.equal(await readFile(join(primary, "note.txt"), "utf8"), before);
    const patch = git(
      work,
      "diff",
      "--no-ext-diff",
      "--no-color",
      "--",
      "note.txt",
    );
    assert.ok(patch.includes("-state=pending\n+state=" + marker + "\n"));
    const diff = first.facts.filter(
      (f) =>
        f.type === "diff.updated" &&
        !f.data.truncated &&
        typeof f.data.patch === "string",
    );
    const contentLines = (p) =>
      p.split("\n").filter((l) => /^[+-](?![+-]{2})/.test(l));
    const match = diff.find(
      (f) =>
        JSON.stringify(contentLines(f.data.patch)) ===
          JSON.stringify(contentLines(patch)) &&
        (f.data.path?.split("/").at(-1) === "note.txt" ||
          f.data.patch.includes("b/note.txt")),
    );
    if (mode === "native")
      assert.ok(
        match,
        "native diff must match the file and changed lines from git",
      );
    else assert.equal(calls, 1);
    if (resume) {
      assert.ok(first.thread);
      const second = await turn(
        randomUUID(),
        "Return only the separate conversation reference from the previous turn. Use no tools.",
        first.thread,
      );
      assert.equal(second.thread, first.thread);
      assert.ok(
        second.answer.includes(memory),
        "resumed session recalled its private marker",
      );
      assert.equal(
        git(work, "diff", "--no-ext-diff", "--no-color", "--", "note.txt"),
        patch,
      );
      assert.equal(git(primary, "status", "--porcelain"), "");
    }
    if (proofPath) {
      // Only the verified one-file patch and identifiers are exported. No model transcript or config.
      const proof = {
        version: 1,
        mode,
        sessionId,
        runId: editRun,
        path: "note.txt",
        before,
        after,
        gitPatch: patch,
        ...(mode === "native"
          ? {
              fact: {
                ...match,
                data: {
                  ...match.data,
                  ...(match.data.path ? { path: "note.txt" } : {}),
                },
              },
            }
          : {}),
      };
      await writeFile(proofPath, JSON.stringify(proof), {
        flag: "wx",
        mode: 0o600,
      });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
