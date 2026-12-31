# Pi RPC adapter for bridge-v1

Experimental text-only adapter, independent of the Worker package. The candidate dialect follows Pi 1.12.0 [RPC](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md), [commands](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc-commands.md) and [events](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/json.md). The executable must print exactly `1.12.0` for `--version`. This is an interface pin. Live Pi and model behavior are unassessed.

```sh
export CARGO_TARGET_DIR="$PWD/target"
cargo build --locked --manifest-path crates/agent-kernel-pi/Cargo.toml
cargo test --locked --manifest-path crates/agent-kernel-pi/Cargo.toml
cargo build --locked --bin agent-kernel
KERNEL_PI_BIN="$PWD/target/debug/agent-kernel-pi" node --test target/ts-runtime/test/driver-conformance.test.mjs
```

The last test uses a synthetic local peer. No external CLI is downloaded. The actual CLI has its own runtime dependencies. For a separately authorized isolated test, register a named Worker bridge and separately allow that name and `stream` under policy.

```json
{
  "bridgeAgents": {
    "pi-test": {
      "program": {
        "command": "/absolute/agent-kernel-pi",
        "args": ["/absolute/pi"]
      },
      "capabilities": ["stream"]
    }
  }
}
```

Use a dedicated account, fixed model route, controlled environment and read-only test workspace. Verify both executables before launch. The adapter disables tools, MCP, extensions, skills, prompt templates, context files and persistent sessions. It rejects per-run model overrides, approval, attachments, system prompts, callbacks and native resume. It does not expose steering, prompt injection or follow-up commands over v1. Its follow-up regression simulates automatic continuation of one accepted prompt.

The Worker launches a dedicated process group. The adapter obtains an idle, empty Pi session via `get_state`, checks the bridge workspace, and reports the real native session ID. Only a matched `started` reply confirms input. A handled prompt returns a diagnostic without waiting for a nonexistent run. An unexpected queued prompt, mismatched command ID, timeout or EOF cannot produce success. Session events without command IDs are scoped to a single process and one prompt. Only text blocks are projected. Completion requires a clean `agent_settled`, no tool activity, a final assistant answer, the same idle session with stored messages, a clean EOF and confirmed child exit. The adapter sends at most one bridge outcome. Worker cleanup and product delivery remain separate.

Each LF-delimited frame is bounded at 2 MiB. CRLF and split UTF-8 are accepted. Before acceptance, at most 64 events totaling at most 2 MiB are buffered. Initialization and version checks have 10-second limits. A prompt has a 300-second limit, subject to the Worker's earlier deadline. SIGTERM requests cancellation and the adapter waits briefly for orderly shutdown before killing its child. The Worker remains responsible for group retirement.
