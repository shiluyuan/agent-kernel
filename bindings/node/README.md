# Agent Kernel host client

Node.js 22+ client for a Linux Agent Kernel worker. The example with built-in SQLite uses Node.js 24. Install the client archive in your backend and keep the worker binary and trusted configuration on the backend host.

```sh
npm install ./shiluyuan-agent-kernel-client-0.6.3.tgz
```

```js
import { createKernelClient } from "@shiluyuan/agent-kernel-client";

const worker = await createKernelClient({
  binary: workerPath,
  config: configPath,
  commitEvent: persistAuthorizedEvent
});
try {
  await worker.start(execution);
  const { data } = await worker.completion;
  await recordResult(data.outcome, data.cleanup);
} finally {
  await worker.close();
}
```

The application supplies the paths, execution envelope and storage callbacks. Return from commitEvent after the database commits. Preserve executionId, epoch and runtimeSequence for idempotent replay. One worker owns one execution. Use independent workers for concurrent jobs. The package includes TypeScript declarations for control methods, runtime events and shutdown errors.

[Runnable installation guide](https://github.com/shiluyuan/agent-kernel/blob/main/docs/first-run.md) · [Host protocol](https://github.com/shiluyuan/agent-kernel/blob/main/docs/host-protocol.md) · [Operating the worker](https://github.com/shiluyuan/agent-kernel/blob/main/docs/operations.md)

## Host orchestration

Use `createWorkflow` with a durable compare-and-swap save callback. Start each step with a fresh worker and call `runWorkflowWorker` to await shutdown. Reconcile interrupted operations against the host ledger before permitting any repeat effects.

Use `createSessionContext` and `createContextStore` for scoped, byte-limited history and explicit memory selection.

Use `buildTaskContext` with pre-authorized sources and a UTF-16 budget. Set `required: true, whole: true` for text that must fit in full. Recheck access before calling `restrictTaskContext` on a saved snapshot. Review `extractContextHighlights` suggestions before saving them. See [task context](https://github.com/shiluyuan/agent-kernel/blob/main/docs/context.md).

Use `localMcpInputSchema` and `runReadOnlyMcp` only with trusted local programs and an installed Kernel SDK bridge. The host must enforce authorization and isolate the process as appropriate. See [local MCP](https://github.com/shiluyuan/agent-kernel/blob/main/docs/extensions.md).

Create one `trace = createKernelTelemetry({ startedAtMs: performance.now() })` at the start of each execution and pass `...trace.wrap({ commitEvent, invokeTool })` to the client. After completion, `trace.snapshot().timings` reports millisecond offsets from that host start, including process and session binding, input acceptance, first delta, first assistant body text and closure. Missing observations remain `null`. The top-level `firstDeltaMs` measures the interval from input acceptance. See [execution telemetry](https://github.com/shiluyuan/agent-kernel/blob/main/docs/telemetry.md) for replay and cost estimation.

[Run the end-to-end example](https://github.com/shiluyuan/agent-kernel/blob/main/examples/workflow.mjs)

### Event ownership

Use a fresh client per execution. Retrying a start must preserve the execution ID, epoch, session ID and run ID. Before calling `commitEvent`, the client checks the v1 envelope's lease, session, run or permitted session-wide scope, and positive decimal u64 sequence. Scope violations end the worker without acknowledging that frame. Use a trusted worker and validate application payloads and permissions separately. Redeliveries still go to the store for conflict detection. Return only after the source fact and its public projections are durable.

For longer conversations, `summarizeUserContext({sources, previous, authorizedIds, maxItems})`
returns ordered `highlights` and transient `edits`. Only supply authorized, oldest-first
user text within one scope. Pass the prior highlights and all currently authorized IDs
on each incremental update. A highlight groups matched sentences under the original
source ID. Space is reserved for early decisions, preferences, open work and recent
corrections. The default limit is 24 source IDs.

The local rules recognize explicit updates such as “输出格式为 CSV。” followed by
“输出格式改为 JSON。” or “撤回输出格式。”, and pairs like “待办：核对税号。” and
“已完成：核对税号。” English field labels also work for statements such as
“Release code: A17.” followed by “Change the release code to B23.” and
“Withdraw the release code.” The matcher skips Markdown quote lines and fenced
code and accepts simple list markers. Pass whole messages in chronological
pages, carry highlights forward, and never reconstruct a dismissed source
from an earlier page. `isContextCorrection(text)` offers a ranking hint for
already-selected excerpts. Hosts must check source authorization separately.
The rules do not infer the target of an ambiguous change or verify
that work actually finished. An edit projects only new input text for automatic
recall, an empty projection means skip that input. Keep the original record for
explicit references and audit. Neither output changes a saved preference or grants
any permission.

## Managed local MCP sessions in the 0.6.3 Node client

For repeated calls to one allowlisted, read-only export, use `await openReadOnlyMcp(tool, { sdkDirectory, signal, timeoutMs })`. Keep the returned session private to its authorization scope. The startup signal only bounds connection setup. Recheck the grant and project before each call. Call `await session.close()` on revocation, restart and shutdown. A failed operation must not be blindly repeated. The one-shot `runReadOnlyMcp` remains available for existing hosts. This client remains compatible with the 0.6.2 worker.
