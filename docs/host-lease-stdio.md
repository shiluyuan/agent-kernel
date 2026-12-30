# Host lease stdio protocol

`agent-kernel-host lease --stdio` exposes the generic execution lease owned by
the Rust Host. A product can keep its Job, Bot, approval, artifact and delivery
tables in its own database and store a projection keyed by the returned
`executionId`, `runId` and `epoch`.

The process is long-lived. Start one process for each Host trust domain and
pass a durable SQLite path with `--db`. A new process with `:memory:` starts a
new trust domain and should only be used for tests.

## Framing and version

Each request and response is one JSON object followed by a newline. Requests
must contain `id`, `protocol: "agent-kernel-lease"`, `version: 1`, `method` and
`params`. Responses include the same `id`, protocol and version. An error has a
stable `error.code` value and does not include internal database details.

```json
{"id":"1","protocol":"agent-kernel-lease","version":1,
 "method":"begin","params":{
   "ownerId":"ark","sessionId":"chat-42","runId":"run-42",
   "requestId":"request-42","intent":{"jobId":"job-42"},
   "leaseMs":60000,"route":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
 }}
```

The response contains a `lease` identity. Keep the complete object for all
subsequent calls.

```json
{"id":"1","protocol":"agent-kernel-lease","version":1,
 "result":{"lease":{"ownerId":"ark","sessionId":"chat-42",
 "runId":"run-42","executionId":"...","epoch":"..."},
 "created":true,"status":"running","cursor":0}}
```

## Methods

`begin` is idempotent for `(ownerId, sessionId, requestId, intent, route)`. A
different intent or route for the same request is rejected. It returns
`created: false` when the existing claim is reused.

`heartbeat` refreshes the TTL. Its result is `{ "accepted": true }`. A stale,
expired or fenced lease is rejected.

`finish` closes the run and releases the session. `status` accepts
`succeeded`, `failed`, `cancelled` or `interrupted`. A successful close is
changed to `interrupted` when the Host has an unresolved side effect.

`recover` sweeps expired leases. Pass `{ "ownerId": "ark" }` to limit the
sweep to one product owner, or `{ "ownerId": null }` for all owners. It returns
`{ "leases": [...] }` for the leases that were fenced and closed as
`interrupted`.

## Projection rule

Ark may continue writing its `execution_runs` row as a projection for existing
queries. The Rust Host is authoritative for lease identity, TTL, fencing and
terminal transitions. Ark writes the projection only after a successful
`finish` acknowledgement and leaves it unchanged when the Host rejects a
stale or fenced lease. A future adapter can replace the projection writer
without changing this protocol.
