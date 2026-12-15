# Agent Kernel host client

Node.js 22+ client for a Linux Agent Kernel worker. The example with built-in SQLite uses Node.js 24. Install the client archive in your backend and keep the worker binary and trusted configuration on the backend host.

```sh
npm install ./shiluyuan-agent-kernel-client-0.6.2.tgz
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

Create one `trace = createKernelTelemetry({ startedAtMs: performance.now() })` at the start of each execution and pass `...trace.wrap({ commitEvent, invokeTool })` to the client. After completion, `trace.snapshot().timings` reports millisecond offsets from that host start, including process and session binding, input acceptance, first delta, first assistant body text and closure. Missing observations remain `null`. The top-level `firstDeltaMs` measures the interval from input acceptance. See [execution telemetry](https://github.com/shiluyuan/agent-kernel/blob/main/docs/telemetry.md) for replay and cost estimation.

[Run the end-to-end example](https://github.com/shiluyuan/agent-kernel/blob/main/examples/workflow.mjs)

### Event ownership

Use a fresh client per execution. Retrying a start must preserve the execution ID, epoch, session ID and run ID. Before calling `commitEvent`, the client checks the v1 envelope's lease, session, run or permitted session-wide scope, and positive decimal u64 sequence. Scope violations end the worker without acknowledging that frame. Use a trusted worker and validate application payloads and permissions separately. Redeliveries still go to the store for conflict detection. Return only after the source fact and its public projections are durable.
