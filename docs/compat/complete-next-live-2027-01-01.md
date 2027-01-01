# Complete-next live verification

This report records the live checks run against the current working tree. It
contains no credentials, request headers, native session identifiers, or model
output.

## Static and deterministic gates

- Rust `cargo fmt --all -- --check` passed.
- Rust workspace tests passed with 326 library tests, 4 binary tests and 1
  documentation test.
- `npm run build` passed with the rustup toolchain selected for the wasm build.
- `npm run check:generated` passed with 31 required generated runtime files.
- `npm run typecheck:strict` passed for Node, Host and SDK Bridge.
- Node regression passed with 668 tests, 6 intentional skips and 0 failures
  across 674 subtests (including nested contract cases).
- Gateway, managed SDK, entrypoint and public-export checks passed with 24
  passing tests and 4 intentional skips.
- New Context, archive and memory tests passed with 27 tests and 0 failures.

### Repository and outbox rerun

The Rust storage planner now handles nested SQL expressions while batching
trusted `VALUES` rows and keeps the `ON CONFLICT` suffix outside the repeated
rows. The Host persists each journal event and its durable outbox projection in
the same transaction. Outbox claims are fenced by worker identity, retries are
delayed, acknowledgements are idempotent, and pending rows are ordered by the
owner, session and journal sequence.

- Rust storage planner regression passed.
- SQLite Repository contract passed 2/2, including a 251-event batch split into
  250 plus 1, duplicate commit idempotency, claim fencing, retry and ACK.
- A temporary PostgreSQL 16 instance passed the outbox enqueue, ordered pending
  read, claim fencing and idempotent acknowledgement smoke contract.
- The generated Host policy was rebuilt after the SQL change and the full Node
  regression passed with the counts above.

## Real model checks

The live engine matrix used the existing loopback relay. Credentials stayed in
the process environment and were removed by the test launcher before spawning
Harness processes.

### OpenCode Go DeepSeek Flash

| Harness | Multi-turn stream and native resume | MCP/approval attempt |
| --- | --- | --- |
| DSH | Passed, 2 turns, 2 upstream streams | The model did not request the MCP tool, so the scenario stopped before a tool request |
| Claude | Passed, 2 turns, 2 upstream streams | The run completed, but the model returned text instead of requesting the MCP tool |
| Codex | Passed, 2 turns, 2 upstream streams | The Harness made retrying upstream calls, but no valid tool/approval pair was produced |

### SmartPaiPai Luna

| Harness | Multi-turn stream and native resume | Route result |
| --- | --- | --- |
| DSH | Passed, 2 turns, 2 upstream streams | Passed |
| Codex | Passed, 2 turns, 2 upstream streams | Passed |
| Claude | No model call was accepted | Upstream authentication failed on the Anthropic-compatible route |

The tool rows are recorded as observed failures. They are not counted as tool
support certification. The successful rows verify real model streaming,
multi-turn history, native session identity and cleanup through the Rust
Kernel boundary.

### Current working-tree live rerun

The same isolated relay tests were rerun after the archive, memory and context
changes with the configured OpenCode Go DeepSeek Flash route and the configured
SmartPaiPai Luna route. Credentials remained process-local and are not recorded
here.

| Provider and model | Harness | Observation |
| --- | --- | --- |
| OpenCode Go / `deepseek-v4.1-flash` | DSH | Two real streaming turns and native resume succeeded. The model did not request the MCP tool, so the tool case was not certified. |
| OpenCode Go / `deepseek-v4.1-flash` | Claude | Two real streaming turns and native resume succeeded. The MCP turn returned text without an approval or tool call. |
| OpenCode Go / `deepseek-v4.1-flash` | Codex | No turn was admitted by the local Codex runtime in this environment, so this rerun is unassessed. |
| SmartPaiPai / `gpt-5.6-luna` | DSH | Two real streaming turns and native resume succeeded. The model did not request the MCP tool, so the tool case was not certified. |
| SmartPaiPai / `gpt-5.6-luna` | Claude | The Anthropic-compatible upstream route rejected authentication before a model turn. |
| SmartPaiPai / `gpt-5.6-luna` | Codex | No turn was admitted by the local Codex runtime in this environment, so this rerun is unassessed. |

These observations are kept separate from the earlier successful rows. They do
not turn an unexecuted tool call, an upstream authentication failure or a local
Harness startup failure into a passing certification.

## Scope decision

The new P2 modules are production-shaped and covered by deterministic contract
tests. SQLite outbox integration and a PostgreSQL outbox smoke contract are
covered. A single full contract matrix across PostgreSQL and PGlite, object
storage delivery, Pi/ACP production certification and long-duration soak remain
separate release gates. Cross-process archive locking, stale-writer fencing and
incomplete-compression recovery are covered by the archive tests in this
revision. They are not represented as proof of the remaining release gates.
