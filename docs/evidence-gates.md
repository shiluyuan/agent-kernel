# Evidence Gate

Kernel exposes a harness-neutral evidence contract in `src/evidence.rs`. The
host persists evidence next to its workflow snapshot and uses an
`EvidenceGate` before marking a coding stage delivered.

Evidence has a stable schema version, an identifier, a kind, a status, a short
summary, a source, and an optional digest or structured details. Supported kinds
include `test`, `lint`, `review`, `security`, `diff`, `model`, and `custom`.

Every supplied map key must match the embedded evidence ID, including records outside the current gate. Both implementations reject control characters and count text in UTF-8 bytes. IDs, sources and digests allow 256 bytes, summaries allow 4,096 bytes, serialized details allow 64 KiB, and a gate accepts 1–64 distinct requirements. Rust and Node share the same policy for text limits, record sizes and gate evaluation. The SDK sends only sizes, validation flags and status codes to the local Wasm module. Both reject unknown fields, an explicit null digest and a `recordedAtMs` outside the JavaScript safe non-negative integer range. Omit the digest if unavailable.

An evidence gate lists the evidence identifiers that must pass. Evaluation is
deterministic and returns separate `missing`, `pending`, and `failed` lists. A
gate passes only when every required record exists and has status `passed`.
Unknown and pending records remain visible as pending, so a host can resume a
waiting stage without treating incomplete work as a failure.

The contract is deliberately independent from Codex, DSH, Claude, or a model
provider. A test runner, reviewer, security scanner, or harness adapter can
produce evidence using the same shape. The host should persist the result with
the workflow revision and refuse delivery when the gate is not passed.

The Rust unit tests cover missing, pending, failed, and passing gates, bounded
details, and JSON round trips.
