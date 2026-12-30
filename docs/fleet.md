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
