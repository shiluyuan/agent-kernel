# Agent Kernel

[![CI](https://github.com/shiluyuan/agent-kernel/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/shiluyuan/agent-kernel/actions/workflows/test.yml) [![RC](https://img.shields.io/badge/RC-v0.7.0-rc.4-0969da)](https://github.com/shiluyuan/agent-kernel/releases/tag/v0.7.0-rc.4) [![MIT](https://img.shields.io/badge/license-MIT-18794e)](LICENSE)

[中文](README.md) · [Node Client](bindings/node/README.md) · [Host SDK](bindings/host/README.md) · [React and Vue templates](docs/product-quickstart.md) · [MIT](LICENSE)

[Conversation workspaces, receipts and sharing (source build)](docs/workspace-service.md) · [Context and personal memory](docs/workspace-context.md) · [Answer versions](docs/answer-versions.md) · [Recovery and delivery checks](docs/workspace-supervisor.md)

Run Codex, Claude, DeepSeek Harness or a custom agent behind your own API. Agent Kernel starts one Linux worker per turn. The worker launches the selected engine, binds its native session, streams events over standard I/O and cleans up child processes. Your application controls identity, workspace access, model selection and tool permissions.

Consider a document editor. A writer selects a paragraph and asks for a review. Your server checks access to the document, sends the authorized selection and streams the reply to a sidebar. A second reviewer can work in a separate session. The user can stop one review without interrupting the other.

## Run a local echo

Start in an empty directory on a compatible Linux x86_64 machine with Node.js 24.9+, Bash, GitHub CLI, tar and sha256sum. The [stable distribution](https://github.com/shiluyuan/agent-kernel/releases/tag/v0.6.4) includes the worker, a Node client and a local echo process. No Rust toolchain or model credentials are required.

```bash
set -e
WORKER=agent-kernel-0.6.4-linux-x86_64.tar.gz
gh release download v0.6.4 --repo shiluyuan/agent-kernel \
  --pattern "$WORKER" --pattern "$WORKER.sha256" --dir worker
(cd worker && sha256sum -c "$WORKER.sha256")
tar -xzf "worker/$WORKER" -C worker
export KERNEL_DIR="$PWD/worker/agent-kernel-0.6.4-linux-x86_64"
export KERNEL_BIN="$KERNEL_DIR/bin/agent-kernel"
"$KERNEL_BIN" --version
node "$KERNEL_DIR/examples/quickstart.mjs"
```

```text
agent-kernel 0.6.4
Hello from Agent Kernel
{"outcome":"succeeded","cleanup":"confirmed"}
```

This exercises process startup, event delivery, SQLite storage and cleanup. To try two parallel steps followed by a third step that combines their results, run `node "$KERNEL_DIR/examples/workflow.mjs"`. Look for `"status":"succeeded"` and a cleanup confirmation for each step.

## Try the release candidate

Keep the same shell and working directory. The candidate version refers to the **Node Client**. It reuses the stable Rust worker. Installing the candidate in your application leaves the bundled v0.6.4 examples on their original client.

| Component | Version | Purpose |
| --- | --- | --- |
| Linux worker | 0.6.4 | One process per execution |
| Node Client | 0.7.0-rc.4 | Process control, event handling, workflows and timing |
| Host SDK | 0.5.0-rc.3 | Optional session storage, request deduplication, approvals and SSE replay |
| [UI Kit](https://github.com/shiluyuan/agent-ui-kit) | 0.24.0-rc.3 | Optional React and Vue 3 templates |

Once the [candidate assets](https://github.com/shiluyuan/agent-kernel/releases/tag/v0.7.0-rc.4) are available, download both archives and verify them together. The Host SDK requires the exact client version above. This candidate uses local package files and has no npm registry release. The [client guide](bindings/node/README.md) also explains how to build from source.

```bash
gh release download v0.7.0-rc.4 --repo shiluyuan/agent-kernel \
  --pattern '*.tgz' --pattern SHA256SUMS --dir packages
(cd packages && sha256sum -c SHA256SUMS)
npm init -y >/dev/null
npm install ./packages/shiluyuan-agent-kernel-client-0.7.0-rc.4.tgz \
  ./packages/shiluyuan-agent-host-0.5.0-rc.3.tgz
npm ls @shiluyuan/agent-kernel-client @shiluyuan/agent-host --depth=0
```

### Verify a retry

Run this block twice. The first run creates a local SQLite database. The second simulates a caller that lost its response and submits the same request again.

```bash
node --input-type=module <<'JS'
import { writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { createKernelClient } from "@shiluyuan/agent-kernel-client"
import { createAgentHost, openSqliteStore } from "@shiluyuan/agent-host"

const config = resolve("echo.json")
const program = {
  command: process.execPath,
  args: [resolve(process.env.KERNEL_DIR, "examples/echo-bridge.mjs")]
}
await writeFile(config, JSON.stringify({
  backends: {},
  workspaces: { demo: process.cwd() },
  policies: { demo: {
    workspaces: ["demo"], backends: ["bridge-v1"],
    bridgeAgents: ["echo"], capabilities: ["stream"]
  } },
  bridgeAgents: { echo: { program, capabilities: ["stream"] } }
}), { mode: 0o600 })

const store = await openSqliteStore("./sessions.sqlite")
const host = await createAgentHost({
  store, createClient: createKernelClient,
  configure: () => ({
    clientOptions: { binary: process.env.KERNEL_BIN, config, env: {} },
    execution: {
      backend: "bridge-v1", agentRef: "echo", workspaceRef: "demo",
      policyRef: "demo", requiredCapabilities: ["stream"]
    }
  })
})
const scope = { ownerId: "local", sessionId: "notes" }
const request = { input: "Review this paragraph", clientRequestId: "note-1" }
try {
  const { runId, created } = await host.start(scope, request)
  console.log({ runId, created })
  const signal = AbortSignal.timeout(15000)
  for await (const page of host.pages(scope, { signal })) {
    for (const event of page.events) {
      if (event.runId !== runId) continue
      if (event.data.role === "assistant") console.log(event.data.text)
      if (event.type === "run.status") console.log(event.data.status)
    }
    if (!page.active && !page.hasMore) break
  }
  signal.throwIfAborted()
} finally {
  await host.close()
  await store.close()
}
JS
```

Expect `created: true`, the echoed paragraph and `succeeded`. The second invocation returns the same `runId` with `created: false`. You see the stored reply again because the subscription starts at the beginning. In a UI, resume from the last public sequence you processed. Use a new request ID for a new message.

## Build on the example

- **Bring your own server.** Start with the [Node Client example](bindings/node/README.md#use-your-installed-package) or implement the [stdio protocol](docs/host-protocol.md) in another language. Persist each event and its authorized projection before acknowledging it.
- **Add a UI.** The [product guide](docs/product-quickstart.md) covers chat, sidebar, floating assistant, editor, workspace and multi-agent templates. Separate sessions keep histories independent. Give reviewers separate workspace permissions if they also need file isolation.
- **Connect an engine.** Follow the [configuration guide](docs/first-run.md#配置真实引擎). Keep secrets on the server. Use an approved test account to verify replies, session continuity, cancellation and tool permissions. Live calls may incur charges. The latest candidate check encountered HTTP 429, so external model behavior remains unverified.
- **Handle uncertain writes.** Confirm the downstream [operation receipt](docs/tool-receipts.md) before repeating a write. Cancelling a run cannot undo an external transaction. For upgrades, retain the previous packages, lockfile, configuration and a consistent backup. Drain active runs and reconcile outstanding operations before switching back.

[Release notes](docs/releases/v0.7.0-rc.4.md) · [Source map](docs/modules.md) · [Contributing](docs/contributing.md) · [Documentation index in Chinese](docs/README.md)
