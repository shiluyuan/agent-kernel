# Agent Kernel Fleet

`agent-kernel-fleet` contains the Rust-only scheduling facts for a Bot fleet.
It is independent of product databases, credentials and Harness SDKs.

The scheduler provides deterministic node placement, idempotent Run creation,
lease-epoch fencing, tenant/user/Bot/session/Harness/workspace quotas,
Parent/Child Run joins, resource-budget reservation, node heartbeat recovery
and replayable Fleet events.

Resource usage reports include CPU time, memory, process count, file bytes,
file count, network bytes and tool slots. An over-budget report emits a
`run.resource_exceeded` event, fences the current lease, interrupts the Run
with `RESOURCE_LIMIT_EXCEEDED` and releases its node and Workspace capacity.

Hosts own persistence and authorization. They submit an immutable `RunSpec`,
keep the returned `RunLease` private to the assigned worker, and forward the
result or receipt after validating the lease revision. A late worker receives
`StaleLease` and cannot mutate a newer attempt.

```rust
use agent_kernel_fleet::{FleetQuotas, FleetScheduler};
let scheduler = FleetScheduler::new(FleetQuotas::default());
```

The crate does not launch Harness processes. The Rust Host Supervisor remains
the process and channel owner, while this crate decides which Run can use a
node and records the resulting lifecycle facts.
