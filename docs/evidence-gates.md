# Evidence Gate

Kernel exposes a harness-neutral evidence contract in `src/evidence.rs`. The
host persists evidence next to its workflow snapshot and uses an
`EvidenceGate` before marking a coding stage delivered.

Evidence has a stable schema version, an identifier, a kind, a status, a short
summary, a source, and an optional digest or structured details. Supported kinds
include `test`, `lint`, `review`, `security`, `diff`, `model`, and `custom`.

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
