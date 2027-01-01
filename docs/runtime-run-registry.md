# Rust Run Registry

The Host owns the durable execution facts for a Bot run. Products submit
strict lifecycle commands and keep business data, credentials, prompts and
artifact storage outside the Kernel.

The `agent-kernel-host runtime --stdio` endpoint exposes the following Rust
owned operations.

- `run.create`, `run.admit`, `run.start`, `run.heartbeat`, `run.finish`,
  `run.recover`, `run.pause`, `run.resume`, `run.cancel` and `run.close`
- `run.get` and `run.list`
- `run.spawn` and `run.join` for parent/child fan-out and result aggregation
- `run.bind_lane`, `run.event.append`, `run.event.next`, `run.event.ack` and
  `run.lane.close`
- `context.snapshot.create`, `context.snapshot.fork`,
  `context.snapshot.merge` and `context.snapshot.reconcile`
- `workspace.lease.acquire` and `workspace.lease.release`

Every run has an immutable tenant, Bot, session, task, lane, Harness, model,
workspace and runtime revision identity. Repeated creates are idempotent only
when every identity and budget field matches. Lifecycle writes are fenced by
the runtime revision, and `run.start` durably crosses `starting` before
becoming `active`. `run.heartbeat` refreshes the timestamp only for live
states, so late timers cannot resurrect a terminal run. `run.finish` accepts
the small terminal vocabulary (`succeeded`, `completed`, `failed`, `cancelled`
or `interrupted`) and is idempotent when the same terminal result is replayed.

Lane event sequences are independent. Event reads, appends, acknowledgements
and close operations carry the immutable `runtimeRevision`, so an old worker
cannot write through a reused or newer runtime identity. A reconnect asks for
events after the last durable sequence and acknowledges a sequence only after
the consumer has persisted it. Closing one lane releases that lane and rejects
later appends without changing sibling runs.

The Node and Python SDKs are protocol facades. They do not keep a second
lifecycle state machine. The Fleet crate adds placement, fair queueing,
multi-level quotas, node leases, parent-child budgets and recovery above this
Host boundary.

The Node `createBotRuntime` helper exposes the same fenced lifecycle for a
single Bot. `start` returns a run handle with `events`, `spawn`, `join`,
`heartbeat`, `finish`, `cancel`, `pause`, `resume` and `recover`. Chat runs
should use `laneKind: "foregroundChat"`; product-owned background work should
use `laneKind: "backgroundTask"` and keep its own `taskId` while sharing the
Bot and tenant identity. `heartbeat` refreshes the Rust lease and `finish`
commits the terminal state. Both calls carry the immutable runtime revision,
so an old session cannot update a newer Bot deployment.
