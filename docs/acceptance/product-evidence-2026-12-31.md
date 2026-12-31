# Product acceptance evidence 2026-12-31

This record covers the product-facing checks run against the shared Agent UI Kit and Ark checkouts. Credentials are not stored in this repository. The product checks in this record are deterministic and local. Real-provider evidence is recorded separately in the Kernel acceptance and live-model documents.

## Agent UI Kit

Checkout: `/Users/ss/Documents/github_project/agent-ui-kit`

| Check | Result | Evidence |
| --- | --- | --- |
| `npm run build` | PASS | Production bundle built successfully. |
| Official AG-UI conformance | PASS | `test/ag-ui-official.mjs` fetched the pinned upstream commit `e27855aef5b73d505c9afd5b5854f6e0d242c247`, then passed 497 harness conformance tests, 463 fixture tests, and 69 projection tests. |
| Kernel and product projections | PASS | `test/ag-ui-recovery.test.mjs`, `test/ag-ui-lane.mjs`, `test/ark.test.mjs`, `test/kernel-events.test.mjs`, `test/run-identity.test.mjs`, and `test/product-adapter-recovery.test.mjs` passed 21/21 tests. This includes SSE cut and overlap recovery, authorization fencing, Ark per-bot run projection, persisted artifact identity, receipt scoping, tool and interrupt terminal states, and late-parent restore ordering. |

The combined command also invoked `test/ag-ui-turns.mjs` and `test/product-projections.mjs`. Those two scripts require external checkout paths (`KERNEL_REPO`, `LOOM_REPO`, and `MRI_REPO`) and failed before test execution when those environment paths were not supplied. They are environment-gated checks, not product assertion failures. The same product projection assertions available without those external checkouts passed in the targeted run above.

## Ark AI

Checkout: `/Users/ss/Documents/github_project/ark-ai`

| Check | Result | Evidence |
| --- | --- | --- |
| `npm run typecheck` | PASS | TypeScript typecheck completed without errors. |
| `npm run build` | PASS | Server and Vite production builds completed. |
| Targeted product/kernel matrix | PASS | Vitest ran 15 files, 87 tests passed, and 4 tests were intentionally skipped because they require an external live integration service. |
| Crash and continuation recovery | PASS | `crash-recovery.test.ts` 7/7 and `reply-recovery.test.ts` 6/6 passed, including SIGKILL recovery, approval recovery, duplicate-call prevention, and explicit continuation fencing. |
| Bot assembly and capabilities | PASS | `bot-skills.test.ts` 4/4, `local-tools.test.ts` 1 pass/1 environment skip, `model-settings.test.ts` 6/6, and `temporary-agents.test.ts` 5/5 passed. |
| Chat/session/runtime paths | PASS | `kernel-chat-completions.test.ts` 13/13, `kernel-chat-sessions.test.ts` 18/18, `kernel-chat-port.test.ts` 1/1, `kernel-message-thinking.test.ts` 3/3, `kernel-tool-operations.test.ts` 8/8, `opencode-session.test.ts` 2/2, and `streaming-pace.test.ts` 7/7 passed. |

The skipped Ark tests are live-service or optional integration cases. They were left skipped by the test suite itself and were not converted into passing claims.

## Acceptance interpretation

These product checks demonstrate that the Rust-owned Kernel event and lifecycle contracts can be projected into UI Kit and consumed by Ark for sessions, recovery, tools, skills, model settings, thinking state, and streaming pacing. They do not replace the separate OpenCode Go `deepseek-v4.1-flash` and SmartPaiPai Luna real-model matrix.
