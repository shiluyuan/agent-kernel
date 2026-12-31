# Agent Kernel P0, P1 and P2 acceptance

This report applies the checks in `Agent-Kernel-P0-P2-Test-Plan.md` to the
kernel implementation after the TypeScript packaging, Fleet persistence and
AG-UI projection follow-up. Deterministic evidence, real-process evidence and
real-model evidence are reported separately.

## Evidence collected

| Area | Command or scenario | Result |
| --- | --- | --- |
| Kernel Rust | `cargo fmt --check` | Passed |
| Kernel Rust | `cargo clippy --locked --all-targets --all-features -- -D warnings` | Passed |
| Kernel Rust | `cargo test --workspace --locked --all-targets` | 326 library tests, 4 binary tests and 1 doctest passed |
| Fleet | Fleet format, Clippy and tests | 11 unit, 5 P0 resource, 11 P1 integration and 5 extended P1 tests passed, 32 total |
| Fleet restart handoff | Versioned scheduler snapshot, JSON round trip, corrupt-state rejection, stale-lease fencing and bounded tenant-filtered event pages | 5 P0 resource and 5 extended P1 matrix tests pass. Restored in-flight Runs are requeued, old node registrations drain, old leases return `StaleLease`, and event cursors remain global and ordered |
| Managed Host | Host tests and managed Host Node tests | 85 Host tests passed with 5 expected ignored probes. 30 managed Node integration tests passed with a compiled release Host |
| TypeScript and Python SDK | `AGENT_KERNEL_HOST=<release host> KERNEL_BIN=<release worker> node --test target/ts-runtime/test/*.test.mjs` plus Python unittest suite | 640 Node tests, 638 passed, 2 platform-bound skips and 0 failures on the rerun. Python 6 passed with 1 environment-bound skip |
| Kernel P0/P1 directed suite | Agent Bundle, runtime manager/pool, extensions, MCP, workflows, managed client, queue, registry and recovery scenarios | 103 subtests, 100 passed, 3 expected skips and 0 failures |
| Load | Runtime pool and Codex pool load scripts | 120 sessions, 345 runs, 100 active streams and process cleanup passed |
| Current real mode | Rust Kernel 0.8.0 → Codex app-server 0.178.0 → real model `gpt-6.2-sol` | Read-only probe passed chat and callback tool. Workspace-write probe passed chat, callback tool and native file-diffs. Live scenarios passed real tool, public stream, steer and input checks. Live resume passed same-session marker recall and cleanup |
| OpenCode Go real mode | Rust Kernel → temporary relay → OpenCode Go API → `deepseek-v4.1-flash` | DSH, Claude and Codex all passed new session, native resume, MCP lookup, exact tool arguments, streaming replay, approval where supported and cleanup. Each Harness recorded four HTTP 200 streamed and metered upstream requests |
| SmartPaiPai real mode | Rust Kernel → temporary relay → `https://coding.smartpaipai.com/v1` → `gpt-5.6-luna` | DSH, Claude and Codex all passed full Managed Host conversations with skills, tools, MCP, replay and cleanup. Controls and streaming cancellation suites passed for all three with terminal events, wire/SDK replay and cancellation acknowledgement |
| AG-UI and product projection | Rust Host `ag_ui` projection plus UI Kit and Ark checkouts | Official UI Kit AG-UI checks passed 497 conformance, 463 fixture and 69 projection tests. Targeted Kernel/Ark projection suite passed 21/21. Ark targeted matrix passed 87 tests with 4 intentional skips |
| Ark | `npm test` at `d35a8f9` | 235 files passed, 6 skipped. 1162 tests passed, 24 skipped and 0 failures |
| Ark build | Typecheck, format check and production build | Passed |
| TS rewrite release follow-up | Linux staging, release closure and package consumer checks | Runtime and storage groups are now staged in Linux packaging. The release checker validates exports and relative import closure. Clean consumer check passed 27 public imports with strict TypeScript and JavaScript runtime imports |
| Strict TypeScript gate | `npm run typecheck:strict` | Passed for the staged Node runtime profile plus its connection/policy dependencies, Host storage values and the full SDK Bridge config. Remaining Node and Host modules are explicitly outside this staged gate |

## Reproducibility and current real evidence

The latest deterministic Node suite was rerun locally with Node `v22.18.0`.
The package declares Node `>=24.9.0`, so the clean consumer check emitted the
expected engine warning on this workstation. CI is pinned to Node 24. The
suite used the release worker `target/release/agent-kernel` and the release managed Host
`crates/agent-kernel-host/target/release/agent-kernel-host`. The latest rebuilt
Host SHA-256 is
`a7dd2f6df3abfbd7e9d1ba8e55e005b1dde5a7d6afcfdbbfc688ca7272cd1021` and the
worker SHA-256 is `73e41c7d1e88de2ab46640f6083119f04703b2a708ed9fb24fa666b4e135de11`.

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
examples/probe-codex.mts                         chat + callback tool          passed
examples/probe-codex.mts                         workspace-write + file-diffs  passed
test/live-scenarios.mts codex                    stream + tool + steer         passed
test/live-codex.mts                              native resume + recall        passed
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
| P0-H Workspace and resources | Partial | Workspace leases, concurrency, quotas and cleanup pass. Rust interrupts and fences a Run on reported CPU, memory, file-byte or file-count overage. OS-level CPU, RSS and file-limit enforcement is still unassessed |
| P0-I SDK and Harness | Pass for the required OpenCode Go and SmartPaiPai routes | TS, Python, HTTP/NDJSON, Rust Host, ACP and Fake Harness paths pass. OpenCode Go `deepseek-v4.1-flash` and SmartPaiPai `gpt-5.6-luna` both passed DSH, Claude and Codex. ACP real-agent certification remains separate |

## P1 decision matrix

| Group | Decision | Evidence and boundary |
| --- | --- | --- |
| P1-A Harness SPI | Pass for the tested routes | Descriptor, negotiation, cancellation, approval and bridge fixture tests pass for Codex, DSH, Claude, ACP v1, ACP v2 and bridge-v1. OpenCode Go and SmartPaiPai real-model checks pass for DSH, Claude and Codex. ACP still needs a named real Agent route |
| P1-B Parent and Child | Pass for Rust scheduler decisions | Join strategies, partial failure, cancellation cascade, depth, tenant and root fencing pass |
| P1-C Fleet | Partial | Two-node capability routing, quotas, fairness, lost-node recovery, stale leases, heartbeat rejection, event cursor replay, resource backpressure and versioned JSON snapshot restore pass. Restart restore fences old leases, drains old registrations and requeues in-flight Runs. Cross-node event transport and real multi-node recovery remain to be integrated with a production transport |
| P1-D Security | Partial | Rust policy and receipt isolation tests pass. A complete authenticated HTTP and multi-tenant Fleet matrix has not been executed |
| P1-E Canonical events and AG-UI | Pass for deterministic and product projection checks | Canonical event ordering, replay and multi-Run association pass. Rust Host now exposes a lossless AG-UI projection with sequence, run, message and tool fencing. Official UI Kit conformance and targeted Ark projection checks pass. Real-provider UI projection remains a product deployment check |
| P1-F Load | Partial | Runtime and Codex pool load passes at the current local scale. The 100 to 500 multi-node profile and long soak are not complete |

## P2 status

| Group | Decision | Boundary |
| --- | --- | --- |
| P2-A SDK and release artifacts | Partial | Rust, TypeScript, Python, HTTP/NDJSON and schema contract checks pass. Full clean-environment package publication and previous-version compatibility evidence are not complete |
| P2-B production stability | Partial | Local pool and process-reclamation loads pass. The required 24-hour and 72-hour soak, connection-flood and larger multi-node profiles are not complete |
| P2-C fault injection and disaster recovery | Partial | Worker, Host, SQLite and receipt-recovery tests pass deterministically. Persistent Fleet restart takeover, store failover, disk-full and disaster-restore evidence are not complete |
| P2-D harness and ecosystem | Partial | OpenCode Go and SmartPaiPai real-model routes have L3 evidence for DSH, Claude and Codex. Named ACP Agent routes and other external provider combinations still need independent certification. No vendor login for DSH or Claude is required |
| P2-E product E2E | Partial | Ark regression, typecheck, production build and targeted UI Kit/Ark AG-UI projection checks pass. Full deployment-level product E2E is still separate |
| P2-F security and compliance | Partial | Rust policy, receipt and isolation checks pass. A complete authenticated multi-tenant Fleet matrix and production audit evidence are not complete |

## Acceptance conclusion

P0 and P1 deterministic acceptance is green for the Rust Kernel, Host, Fleet
decision layer, SDK contracts, AG-UI projection and Ark product regression.
The required real-model routes are green for OpenCode Go and SmartPaiPai across
DSH, Claude and Codex. The overall production gate remains conditional on
cross-node transport integration, OS resource-limit enforcement and the larger
load and soak profiles listed in P2.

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
