# Agent Kernel P0, P1 and P2 acceptance

This report applies the checks in `Agent-Kernel-P0-P2-Test-Plan.md` to the
kernel implementation at `c642d0a614e00b369443abcbd91592af91ba0d2a` and the
Ark product checks at `d35a8f9`. The documentation update itself is committed
after these implementation checks.
Deterministic evidence, real-process evidence and real-model evidence are
reported separately.

## Evidence collected

| Area | Command or scenario | Result |
| --- | --- | --- |
| Kernel Rust | `cargo fmt --check` | Passed |
| Kernel Rust | `cargo clippy --locked --all-targets --all-features -- -D warnings` | Passed |
| Kernel Rust | `cargo test --workspace --locked --all-targets` | 326 library tests, 4 binary tests and 1 doctest passed |
| Fleet | Fleet format, Clippy and tests | 11 unit, 2 P0 resource, 11 P1 integration and 4 extended P1 tests passed, 28 total |
| Managed Host | Host tests and managed Host Node tests | 85 Host tests passed with 5 expected ignored probes. 30 managed Node integration tests passed with a compiled release Host |
| TypeScript and Python SDK | `AGENT_KERNEL_HOST=<release host> KERNEL_BIN=<release worker> node --test test/*.test.mjs` plus Python unittest suite | 640 Node tests, 638 passed, 2 platform-bound skips and 0 failures on the rerun. Python 6 passed with 1 environment-bound skip |
| Kernel P0/P1 directed suite | Agent Bundle, runtime manager/pool, extensions, MCP, workflows, managed client, queue, registry and recovery scenarios | 103 subtests, 100 passed, 3 expected skips and 0 failures |
| Load | Runtime pool and Codex pool load scripts | 120 sessions, 345 runs, 100 active streams and process cleanup passed |
| Current real mode | Rust Kernel 0.8.0 → Codex app-server 0.178.0 → real model `gpt-6.2-sol` | Read-only probe passed chat and callback tool. Workspace-write probe passed chat, callback tool and native file-diffs. Live scenarios passed real tool, public stream, steer and input checks. Live resume passed same-session marker recall and cleanup |
| OpenCode Go real mode | Rust Kernel → temporary relay → OpenCode Go API → `deepseek-v4.1-flash` | `test/live-engines.mjs dsh` passed new session, native resume and MCP tool. Four upstream requests were HTTP 200, streamed and metered. The DSH bridge received only a temporary relay token and did not use DSH login |
| SmartPaiPai real mode | Rust Kernel → temporary relay → `https://coding.smartpaipai.com/v1` → `gpt-5.6-luna` | Two-step workflow, approval resume and cleanup passed. Both upstream requests were HTTP 200, streamed and metered |
| Ark | `npm test` at `d35a8f9` | 235 files passed, 6 skipped. 1162 tests passed, 24 skipped and 0 failures |
| Ark build | Typecheck, format check and production build | Passed |
| TS rewrite release follow-up | Linux staging, release closure and package consumer checks | Runtime and storage groups are now staged in Linux packaging. The release checker validates exports and relative import closure. Clean consumer check passed 27 public imports with strict TypeScript and JavaScript runtime imports |
| Strict TypeScript gate | `npm run typecheck:strict` | Passed for the staged Node runtime profile plus its connection/policy dependencies, Host storage values and the full SDK Bridge config. Remaining Node and Host modules are explicitly outside this staged gate |

## Reproducibility and current real evidence

The deterministic Node suite was run with Node `v24.24.0`, the release worker
`target/release/agent-kernel`, and the release managed Host
`crates/agent-kernel-host/target/release/agent-kernel-host`. The Host SHA-256 is
`b4f1a24efcf3736fb304e7ed3493424efd74e7432b1536b2a7abb8562dd3f51c` and the
worker SHA-256 is `28fcfdf9fb796ef829c3ec3ef3818a95080d98aa6674bdf63b0d0ded4f3ad63e`.

The directed P0/P1 suite was rerun after the TypeScript module migration. It
covered bundle assembly, custom-agent prompts, skills, callback tools, MCP
allow/deny, all four Harness adapters, multiple sessions, 100 concurrent
sessions, queue and cancellation controls, recovery, managed SDK paths and
runtime-pool cleanup. It finished with 103 subtests, 100 passes, 3 expected
skips and no failures. A prior full-suite process showed one transient failure.
The clean rerun completed with 640 tests, 638 passes, 2 platform-bound skips
and no failures.

Ark was rerun independently at `d35a8f9`. Its full Vitest suite completed with
235 files passed, 6 skipped, 1162 tests passed, 24 skipped and no failures. The
product checks include Bot bundle assembly, custom temporary agents, skills,
tools and MCP, foreground plus background work, same-Bot concurrent sessions,
task recovery and transfer, artifact versions, memory isolation and UI-facing
regression paths.

The current real-mode checks were run from temporary isolated workspaces and a
sanitized temporary `CODEX_HOME`.

```text
examples/probe-codex.mjs                         chat + callback tool          passed
examples/probe-codex.mjs                         workspace-write + file-diffs  passed
test/live-scenarios.mjs codex                    stream + tool + steer         passed
test/live-codex.mjs                              native resume + recall        passed
```

The model route was the locally configured Codex provider and the observed
model was `gpt-6.2-sol`. No credential value was printed or written to the
repository. The temporary Codex configuration removed an obsolete Pencil MCP
entry that strict Codex config rejects. The host configuration and repository
were not modified.

The OpenCode Go and SmartPaiPai runs also used temporary loopback relays. The
upstream keys stayed in the launcher process and were never passed to a CLI,
written to a runtime configuration, or included in the report.

The TS rewrite follow-up reran the paid Harness matrix on the current release
worker. OpenCode Go `deepseek-v4.1-flash` passed DSH, Claude and Codex with four
HTTP 200 streamed and metered requests per Harness. Each route passed a new
conversation, native resume, MCP lookup, exact tool arguments, stream
concatenation and cleanup. Claude additionally passed one approval request and
resolution, and Codex passed the same approval-bound MCP path.

SmartPaiPai `gpt-5.6-luna` passed the managed Host controls path for DSH,
Claude and Codex. The DSH and Codex paths passed two streamed requests each,
replay and cancellation controls. The Claude path passed the temporary
Responses-to-Messages converter using isolated `litellm 1.82.0`, one streamed
request, approval cancellation, late approval rejection and replay. The
dedicated stream path passed all three Harnesses. Successful runs reported
wire-to-SDK replay, terminal events and cancellation acknowledgement. No model
credential or response body was written to the repository.

Ark product real-model checks were run separately. The SmartPaiPai Luna suite
passed 12 requests with 69 live frames, two concurrent background tasks,
natural-language cancellation and revision, artifact versions, group memory
isolation and metered usage. The OpenCode Go suite passed `decisions`,
`continuity`, `mcp`, `workflow` and `triggers`. Its `questions` case failed
twice because the model
did not issue the requested `request_user_input` call, so the subsequent answer
endpoint correctly returned HTTP 422. This is recorded as a model-behavior
failure and is not counted as a passing product case.

## P0 decision matrix

| Group | Decision | Evidence and boundary |
| --- | --- | --- |
| P0-A Agent Bundle | Pass at L1 and L2 | Bundle validation, `agent.yaml`, `AGENTS.md`, skills, tools and managed Host lifecycle pass. Hot-change snapshot behavior has no full managed product test |
| P0-B Session | Pass for deterministic and real Host paths | Queue, insert, cancel, resume, recovery, idempotency and session fencing pass |
| P0-C Bot Multi-Run | Pass for Ark deterministic product paths | Same-Bot concurrent Sessions, isolated Runs, foreground chat and background tasks pass. SmartPaiPai Luna evidence also covers two concurrent background tasks; a full real-model matrix remains incomplete |
| P0-D Lane and policy | Pass | Serial, queue, insert, interrupt, lane isolation and backpressure pass |
| P0-E Run and events | Pass for Kernel facts and replay | Canonical events, receipts, cursor replay and terminal fencing pass. Ark deterministic task, artifact and UI regression passes; full real AG-UI product projection remains partial |
| P0-F Tools, MCP, Skills and Hooks | Pass for deterministic contracts and Ark regression | Permission, descriptor, callback, MCP, hook, bot-skill and custom-agent tests pass. External provider behavior remains dependent on Harness certification |
| P0-G Context and recovery | Pass for deterministic and Host recovery | Snapshots, branch fencing, worker recovery and Host recovery pass |
| P0-H Workspace and resources | Partial | Workspace leases, concurrency, quotas and cleanup pass. Rust now interrupts and fences a Run on reported CPU, memory, file-byte or file-count overage. OS-level CPU, RSS and file-limit enforcement is still unassessed |
| P0-I SDK and Harness | Partial | TS, Python, HTTP/NDJSON, Rust Host, ACP and Fake Harness paths pass. Real-model evidence is recorded per Harness × Provider route. Codex × operator route, OpenCode Go × DSH bridge and SmartPaiPai × DSH bridge have current evidence. The remaining combinations still need their own route checks |

## P1 decision matrix

| Group | Decision | Evidence and boundary |
| --- | --- | --- |
| P1-A Harness SPI | Partial | Descriptor, negotiation, cancellation, approval and bridge fixture tests pass for Codex, DSH, Claude, ACP v1, ACP v2 and bridge-v1. Codex × operator route, OpenCode Go × DSH bridge and SmartPaiPai × DSH bridge have current real-model evidence. Certification remains per Harness × Provider combination, not per vendor login |
| P1-B Parent and Child | Pass for Rust scheduler decisions | Join strategies, partial failure, cancellation cascade, depth, tenant and root fencing pass |
| P1-C Fleet | Partial | Two-node capability routing, quotas, fairness, lost-node recovery, stale leases, heartbeat rejection, event cursor replay and resource backpressure pass in the deterministic scheduler. Persistent control-plane state, cross-node transport, restart takeover and real multi-node recovery are not implemented or tested |
| P1-D Security | Partial | Rust policy and receipt isolation tests pass. A complete authenticated HTTP and multi-tenant Fleet matrix has not been executed |
| P1-E Canonical events and AG-UI | Partial | Canonical event ordering, replay and multi-Run association pass. Ark UI-facing deterministic regression passes, while a complete Ark and Agent UI Kit AG-UI product projection acceptance is still missing |
| P1-F Load | Partial | Runtime and Codex pool load passes at the current local scale. The 100 to 500 multi-node profile and long soak are not complete |

## P2 status

| Group | Decision | Boundary |
| --- | --- | --- |
| P2-A SDK and release artifacts | Partial | Rust, TypeScript, Python, HTTP/NDJSON and schema contract checks pass. Full clean-environment package publication and previous-version compatibility evidence are not complete |
| P2-B production stability | Partial | Local pool and process-reclamation loads pass. The required 24-hour and 72-hour soak, connection-flood and larger multi-node profiles are not complete |
| P2-C fault injection and disaster recovery | Partial | Worker, Host, SQLite and receipt-recovery tests pass deterministically. Persistent Fleet restart takeover, store failover, disk-full and disaster-restore evidence are not complete |
| P2-D harness and ecosystem | Partial | Codex × operator route, OpenCode Go × DSH bridge and SmartPaiPai × DSH bridge have limited L3 evidence. Other Harness × Provider combinations still need independent route checks. No vendor login for DSH or Claude is required |
| P2-E product E2E | Partial | Ark regression, typecheck, format and production build pass. Complete Ark and Agent UI Kit AG-UI projection acceptance is still missing |
| P2-F security and compliance | Partial | Rust policy, receipt and isolation checks pass. A complete authenticated multi-tenant Fleet matrix and production audit evidence are not complete |

## Acceptance conclusion

P0 and P1 deterministic acceptance is green for the Rust Kernel, Host, Fleet
decision layer, SDK contracts and Ark product regression. A current real-model
Codex path is also green. The overall P0/P1 release gate in the test plan is
not green yet because it explicitly requires real model requests for each
required Harness, persistent
multi-node Fleet recovery, OS resource-limit enforcement and larger load and
soak evidence.

The current real-model runs used the locally configured Codex route,
OpenCode Go and SmartPaiPai through temporary isolated relays. They did not
expose or commit credentials. DSH and Claude are treated as open-source
Harness adapters, not as accounts that must be logged in. The OpenCode Go run
and SmartPaiPai run used the DSH bridge with temporary relay tokens. Evidence
is therefore recorded for those specific Harness × Provider combinations. A
different combination still needs its own route check, while no DSH or Claude
vendor account is required.

The host Codex CLI configuration contained an obsolete Pencil MCP `type` field
that causes strict startup to exit. The real smoke used a temporary config with
that invalid entry removed. User configuration and repository files were not
modified.

The resource changes in this worktree make reported Fleet budget overage a
Rust-owned lifecycle decision. The scheduler emits `run.resource_exceeded`,
interrupts the Run with `RESOURCE_LIMIT_EXCEEDED`, fences the old Lease and
releases node and Workspace capacity.
