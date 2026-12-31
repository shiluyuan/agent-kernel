# Fleet Scheduler

`crates/agent-kernel-fleet` is a standalone Rust control-plane component. It
does not launch provider CLIs or contain product authentication. A trusted Host
supplies the node registration and executes the admitted run.

The scheduler provides deterministic placement and recovery for multiple Runs.
It tracks tenant, user, Bot, session, Harness, workspace and node quotas,
rotates tenants fairly, fences stale node leases by epoch, and recovers runs
when a heartbeat expires. Parent and child runs carry bounded budgets and join
results are aggregated by Rust. Workspace writers are exclusive while readers
can share capacity.

Run cancellation removes queued work and releases any node capacity. A stale
lease cannot complete a later attempt. Node registration, heartbeat, drain and
lost-node recovery are covered by deterministic unit tests.

## Durable restart handoff

The Host owns the durable store, while the scheduler exposes a versioned
control-plane snapshot. Persist `scheduler.snapshot_json()` together with the
Host event journal and restore it with `FleetScheduler::restore_json()` during
startup. Restore validates Run, idempotency, queue and event-cursor invariants.
Every non-terminal Run that had a node owner is moved back to `Queued`, its
lease epoch and attempt are incremented, and the previous node registrations
are marked draining. This fences late completions from the terminated process.
Re-register healthy nodes before calling `admit_pending()`.
