# DSH canonical event projection

The DSH bridge keeps the durable native event as the source of truth. Ark and Agent UI Kit consume the Kernel event stream, so they do not infer a plan, tool start, duration, or model request from adjacent messages.

## Mapping

| DSH native event | Kernel event | Projection rule |
| --- | --- | --- |
| `turn/start` | `activity.snapshot` (`kind=plan`) | Uses the native turn identity. The title comes from the native title/name/label when supplied. |
| `step/start` | `activity.snapshot` (`kind=step`) | Uses `(turn, step)` when DSH has no opaque step id. A step id is never reused across turns. |
| `step/end` | `activity.delta` | Closes the matching step. An interrupted activity keeps its outer status and its nested step becomes cancelled. |
| `turn/end` | `activity.delta` | Reads the native reason.kind, including error, blocked, aborted and max-tokens. An idle notification alone does not close a turn. |
| `tool/call` | `tool.input.ready` | Complete arguments mean the call is prepared. They do not mean the tool has started. |
| host `/call` dispatch | `tool.started` | Emitted immediately before the callback or MCP invocation. |
| `tool/result` | `tool.completed` | Paired by `callId`. Duplicate completion is ignored. |
| callback/MCP failure | `tool.completed` (`status=failed`) | Emitted once with a bounded error summary. |
| `session.status` | `session.state_observed` | Use scope=session and runId=null for this metadata. It cannot replace `turn/end` or `run.closed`. |

Unknown native notifications remain absent from the canonical timeline. They may be retained by the host raw trace. The adapter does not generate reasoning, progress, duration, or user-facing plan text when DSH did not provide those facts.

## UI projection rules

The UI Kit activity reducer should group by `activityId` and `callId`, apply activity revisions in order, and keep source event keys with every row. Active, failed, approval, and interaction rows stay expanded. Completed rows can collapse. The final assistant message remains a separate transcript item.

The Ark product surface should derive file summaries from verified `diff.updated` events, terminal output from `terminal.output`, and usage from `usage.observed`. A static event array is not a valid runtime fallback. Empty or disconnected state must say that no canonical events have arrived.

## Verification

The DSH bridge tests cover revisioned turn/step activities, cross-turn step identity, callback starts, failed callback completion, duplicate completion suppression, and the existing MCP selection contract.
