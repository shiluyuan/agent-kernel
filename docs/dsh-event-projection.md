# DSH canonical event projection

The DSH SDK adapter unpacks notifications for the active native session. Rust assigns activity IDs, revisions and statuses, suppresses duplicates and maps native finish reasons for each execution. Ark and Agent UI Kit consume the resulting [runtime events](runtime-events.md).

## Compatibility and isolation

Deploy the Worker before the bridge, or ship them together. New Workers still accept legacy bridges sending canonical `event` packets and string outcomes. The current DSH adapter requires both `dshProjection: 1` and `toolProjection: 1` in the Worker's private `prepare` packet. If either marker is absent, initialization fails before the harness starts. Roll back the bridge first when downgrading.

Only the built-in DSH route accepts private `dsh.notice` packets. The adapter filters by session or parent session and sends only selected scalar fields. Rust checks the bound native session again and rejects malformed fields. Raw notification objects, nested reason details and subagent results stay out of these packets and public runtime events. The public event schema and host ACK protocol are unchanged.

IDs and titles are limited to 512 UTF-16 code units, status and reason fields to 64. The adapter drops unusable IDs and tries the next title alias for an invalid title. Rust tracks up to 2,048 distinct activities and child sessions combined per execution. At capacity, it still processes ends for tracked IDs and ignores new identities. A new execution gets fresh tracking state even on the same warm process.

## Mapping

| DSH native event | Kernel event | Projection rule |
| --- | --- | --- |
| `turn/start` | `activity.snapshot` | A plan uses the native turn ID. The first usable title, name or label wins, with a technical ID as fallback. |
| `step/start` | `activity.snapshot` | A step uses both turn and step IDs when available. Percent signs and colons in step key components are escaped. |
| `step/end` | `activity.delta` | An explicit disposition closes the matching step immediately. A bare end waits for the next step or terminal evidence from its turn. |
| `turn/end` | `activity.delta` | Rust reads status, reason or outcome in order. It closes the waiting step before the plan. The SDK adapter extracts the kind from a structured reason. |
| `session.status` | `session.state_observed` | Consecutive equal states collapse. This metadata has session scope and a null run ID. Idle never closes a turn. |
| `subagent.started`, `subagent.finished` | `delegation.observed` | One start and one terminal observation per child. A finish without a start can be recorded. A late start cannot reopen that child. |
| `tool/call` | `tool.input.ready` | Complete arguments indicate a prepared call. |
| host `/call` dispatch | `tool.started` | Emitted immediately before the callback or MCP invocation. |
| `tool/result` | `tool.completed` | Rust pairs the private `tool.result` with the first observed name for this call ID and suppresses duplicate completions. |

A start creates revision 1. A terminal update creates revision 2 with base revision 1. Replayed notifications produce no duplicate activity. The SDK writes a bare `step/end` in a `finally` block, including after an error. When another step starts in that turn, Rust marks the prior ended step successful before reporting the new start. Otherwise the turn reason determines the waiting step's status. An explicit step disposition takes precedence. If the SDK omits the reason entirely, the run result settles waiting ends.

Errors and blocked steps fail, aborted steps are cancelled, and unfamiliar activity reasons are interrupted. An interrupted activity keeps its outer status and its nested step becomes cancelled. Other turns and idle notifications never advance an outstanding step.

The bridge records the host disposition before returning from the tool callback. It sends that disposition and the SDK error flag separately. Rust preserves `cancelled`, `denied`, `unknown` and `failed` even when the SDK reports a generic error. When the callback succeeded or no callback ran, the SDK error flag selects `failed` or `succeeded`. A terminal observation closes only its own call.

The loopback handler claims each call ID before invoking a host callback or a registered MCP tool. Matching requests share the pending operation. A later replay receives the same serialized reply if it was retained. The transport, tool name and JSON arguments must match. Object key order is ignored and array order is significant. A conflicting request fails before dispatch.

Each active route holds up to 8,192 call identities and 8 MiB of serialized replies in total. At the identity limit new calls fail. Lost or oversized replies leave a marker that prevents another invocation. An MCP transport exception is recorded as `unknown`. Cancellation stops admission and releases cached replies while preserving dispositions for late SDK results. A new execution gets a fresh route, even for a reused session. Writes that need protection across executions or crashes still require durable business keys and reconciliation.

The SDK result determines the run outcome separately. A completed run still needs an accepted input and successful host verification. An aborted run is cancelled. A length or maximum-token stop (`max-tokens`, `max_tokens` or `length`) emits the fixed diagnostic `answer.incomplete.length` and interrupts the run. Other unknown finish reasons fail closed. Wait for `run.closed` to determine the final outcome and cleanup status.

A pooled handoff interrupted while waiting for ownership reports the phase privately to the Worker. Rust allows reuse after that interruption only when it occurred during preparation and cleanup succeeded. A later or invalid phase cannot authorize reuse. The interrupted request never dispatches a prompt.

## Verification

```sh
cargo test --locked bridge::
cargo build --locked
export KERNEL_BIN="$PWD/target/debug/agent-kernel"
node --test target/ts-runtime/test/dsh-event-projection.test.mjs target/ts-runtime/test/engine-isolation.test.mjs
# For a fresh deployment of DSH alone
node target/ts-runtime/scripts/install-engines.mjs --engine dsh
node target/ts-runtime/scripts/verify-engines.mjs --engine dsh
node --test target/ts-runtime/test/dsh-host.test.mjs target/ts-runtime/test/dsh-steering.test.mjs target/ts-runtime/test/dsh-handoff.test.mjs
node --test --test-name-pattern='^[Dd][Ss][Hh]' target/ts-runtime/test/sdk.test.mjs target/ts-runtime/test/sdk-pool.test.mjs
```

The projection tests preload a synthetic SDK in the actual bridge process and connect it to the Rust Worker. The steering and SDK tests use the installed harness with local HTTP fixtures. The `dsh-limit` and `dsh-rejected` cases exercise the actual SDK's step and turn statuses, run outcome and diagnostic count. No external model account is required.
