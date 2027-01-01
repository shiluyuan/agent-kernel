# Agent Kernel

[![CI](https://github.com/shiluyuan/agent-kernel/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/shiluyuan/agent-kernel/actions/workflows/test.yml) [![Release](https://img.shields.io/badge/release-v0.8.2-rc.1-0969da)](https://github.com/shiluyuan/agent-kernel/releases/tag/v0.8.2-rc.1) [![MIT](https://img.shields.io/badge/license-MIT-18794e)](LICENSE)

[中文](README.md) · [Node Client](bindings/node/README.md) · [Host SDK](bindings/host/README.md) · [React and Vue templates](docs/product-quickstart.md) · [MIT](LICENSE)

**Optional Rust Host preview** · [Install the offline package](docs/managed-install.md) · [Build an agent](docs/applications/quickstart.md) · [Driver compatibility](docs/drivers/README.md) · [Validation scope](docs/compat/coverage.md). The standalone Host embeds the Rust Worker, persists events in SQLite and serves Rust, TypeScript, Python and authenticated loopback HTTP clients. Existing v1 consumers can continue using the Worker independently.

[Conversation workspaces, receipts and sharing](docs/workspace-service.md) · [Context and personal memory](docs/workspace-context.md) · [Answer versions](docs/answer-versions.md) · [Recovery and delivery checks](docs/workspace-supervisor.md)

**[Release candidate v0.8.2-rc.1](docs/releases/v0.8.2-rc.1.md)** · The Rust Worker, Host Supervisor, Node Client, Host SDK and SDK Bridge use one candidate version. Runtime supervision now owns channel admission, leases, queueing and worker reuse, with the Node entry retaining validation and protocol adaptation. Read [verified native resume](docs/host-native-resume.md) before upgrading.

Run Codex, Claude, DeepSeek Harness or a custom agent behind your own API. By default, Agent Kernel starts one Linux worker per turn. The worker launches the selected engine, binds its native session, streams events over standard I/O and cleans up child processes. Your application controls identity, workspace access, model selection and tool permissions.

Consider a document editor. A writer selects a paragraph and asks for a review. Your server checks access to the document, sends the authorized selection and streams the reply to a sidebar. A second reviewer can work in a separate session. The user can stop one review without interrupting the other.

**Changes in v0.8.2-rc.1** · [Queue admission](docs/workspace-service.md) rechecks order at commit. [Context storage](docs/context.md) supports paged reads, single-turn appends and incremental summaries. Back up the SQLite database and stop older writers before the first v2 write. A fresh checkout can install and verify one engine with `node target/ts-runtime/scripts/install-engines.mjs --engine dsh` and `node target/ts-runtime/scripts/verify-engines.mjs --engine dsh` after building the policy modules. Choose `codex`, `claude` or `all` for other deployments.

**On main** · The [Rust runtime server](docs/kernel-server.md) manages multiple engines, bounded admission, session affinity and idle eviction under one trusted configuration. Build the worker and client from the same checkout. Existing per-turn clients keep their default behavior.

**Modular SDK imports** · [Subpaths and measurements](docs/sdk-entrypoints.md) · [v0.8.2-rc.1 upgrade and rollback](docs/releases/v0.8.2-rc.1.md)

**[Rust model gateway](bindings/gateway/README.md)** · Use Responses, Chat Completions and Messages with one protocol engine for reasoning, streaming, tools and usage. Embed it in Rust, use the in-process Node.js WebAssembly package or connect over [standard I/O](docs/gateway-stdio.md).

**Rust execution APIs** · [Preflight](docs/run-preview.md) · [Session routing and context budgets](docs/context-plan.md) · [Durable event recovery](docs/rust-recovery.md) · [Driver registry and SDK generation](docs/driver-spi.md) · [Live acceptance](docs/luna-acceptance.md)

**Upgrade order** · Rust projects native [DSH](docs/dsh-event-projection.md) and [Claude Code](docs/runtime-events.md) activity. Upgrade the Worker before its SDK bridge. Roll back the bridge first. The public v1 event and ACK protocol is unchanged. Old native bindings that used a model selector in a config file lack proof of the resolved route. Review [native resume migration](docs/host-native-resume.md) before resetting any such session.

## Develop from the current checkout

Use Linux x86_64, Rust 1.92 and Node.js 24.9+. Build the worker and keep the client and host on the same commit.

```bash
cargo build --locked --release
rustup target add wasm32-unknown-unknown
node target/ts-runtime/scripts/build-policy.mjs
npm ci --prefix bridges/sdk-node
export KERNEL_BIN="$PWD/target/release/agent-kernel"
node target/ts-runtime/examples/quickstart.mjs
node --test target/ts-runtime/test/agent-bundle.test.mjs target/ts-runtime/test/dsh-event-projection.test.mjs target/ts-runtime/test/dsh-steering.test.mjs
```

Node uses local Wasm for shared Rust scheduling, context budgets, native resume, event validation, workflow decisions, provider circuits and memory ranking. See [module boundaries and tests](docs/modules.md#rust-策略与宿主边界). The `src/decisions/` modules cover message settlement, model and effort selection, usage, recall, recovery and capability dependencies. Run `node target/ts-runtime/scripts/build-policy.mjs` after editing these modules, `src/policy/` or `src/gateway/`. Rebuild the standalone gateway package with `node target/ts-runtime/scripts/build-gateway.mjs` as well when its sources change. The Linux bundle and npm packages include the compiled modules. A worker-only Rust build needs no Wasm target.

These checks use local fixtures. For application development see [Agent Bundle](docs/agent-bundles.md), [Runtime Manager](docs/runtime-manager-integration.md), [model routing](docs/model-routing.md) and [live prompt injection](docs/host-protocol.md#本轮追加输入). Earlier release tags have a smaller API surface.

## Run a local echo

Start in an empty directory on a compatible Linux x86_64 machine with Node.js 24.9+, Bash, GitHub CLI, tar and sha256sum. The [release candidate distribution](https://github.com/shiluyuan/agent-kernel/releases/tag/v0.8.2-rc.1) includes the worker, Rust Host Supervisor, Node client and a local echo process. No Rust toolchain or model credentials are required.

```bash
set -e
WORKER=agent-kernel-0.8.2-rc.1-linux-x86_64.tar.gz
gh release download v0.8.2-rc.1 --repo shiluyuan/agent-kernel \
  --pattern "$WORKER" --pattern "$WORKER.sha256" --dir worker
(cd worker && sha256sum -c "$WORKER.sha256")
tar -xzf "worker/$WORKER" -C worker
export KERNEL_DIR="$PWD/worker/agent-kernel-0.8.2-rc.1-linux-x86_64"
export KERNEL_BIN="$KERNEL_DIR/bin/agent-kernel"
"$KERNEL_BIN" --version
node "$KERNEL_DIR/target/ts-runtime/examples/quickstart.mjs"
```

```text
agent-kernel 0.8.2-rc.1
Hello from Agent Kernel
{"outcome":"succeeded","cleanup":"confirmed"}
```

This exercises process startup, event delivery, SQLite storage and cleanup. To try two parallel steps followed by a third step that combines their results, run `node "$KERNEL_DIR/target/ts-runtime/examples/workflow.mjs"`. Look for `"status":"succeeded"` and a cleanup confirmation for each step.

## Install the Node packages

Keep the same shell and working directory. This release updates the Rust worker and both server packages together.

| Component | Version | Purpose |
| --- | --- | --- |
| Linux worker | 0.8.2-rc.1 | Rust worker and optional Host Supervisor |
| Node Client | 0.8.2-rc.1 | Process control, event handling, workflows and timing |
| Host SDK | 0.8.2-rc.1 | Optional session storage, request deduplication, approvals and SSE replay |
| [UI Kit](https://github.com/shiluyuan/agent-ui-kit) | 0.24.0 | Optional React and Vue 3 templates |

Download all [release assets](https://github.com/shiluyuan/agent-kernel/releases/tag/v0.8.2-rc.1) into one folder to verify the complete checksum list. The Host SDK requires the exact client version above. See the [client guide](bindings/node/README.md) for a source build.

```bash
gh release download v0.8.2-rc.1 --repo shiluyuan/agent-kernel \
  --dir packages
(cd packages && sha256sum -c SHA256SUMS)
npm init -y >/dev/null
npm install ./packages/shiluyuan-agent-kernel-client-0.8.2-rc.1.tgz \
  ./packages/shiluyuan-agent-host-0.8.2-rc.1.tgz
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
  args: [resolve(process.env.KERNEL_DIR, "target/ts-runtime/examples/echo-bridge.mjs")]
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
- **Connect an engine.** Follow the [configuration guide](docs/first-run.md#配置真实引擎). Keep secrets on the server. Use an approved test account to verify replies, session continuity, cancellation and tool permissions. Live calls may incur charges.
- **Handle uncertain writes.** Confirm the downstream [operation receipt](docs/tool-receipts.md) before repeating a write. Cancelling a run cannot undo an external transaction. For upgrades, retain the previous packages, lockfile, configuration and a consistent backup. Drain active runs and reconcile outstanding operations before switching back.

[Release notes](docs/releases/v0.8.2-rc.1.md) · [Source map](docs/modules.md) · [Contributing](docs/contributing.md) · [Documentation index in Chinese](docs/README.md)
