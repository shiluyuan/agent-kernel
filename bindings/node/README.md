# Agent Kernel host client

[Process timing and event selection](https://github.com/shiluyuan/agent-kernel/blob/main/docs/process-recorder.md) · `createProcessRecorder`, `runtimeEventTypes`, `runtimeEventFilter`.

Use this ESM package on a Node.js 22+ backend to start the Linux worker, store execution events, invoke approved host tools and control a run. The client ships separately from the worker binary. Use Node.js 24 for the bundled SQLite examples.

## Try it in an empty backend

Set `KERNEL_DIR` to the absolute path of the extracted 0.6.4 Linux distribution. The following commands build the client archive locally from that distribution and install it into an empty directory. If you already have `shiluyuan-agent-kernel-client-0.6.4.tgz`, skip the pack step and install that file instead.

```sh
export KERNEL_DIR=/absolute/path/to/agent-kernel-0.6.4-linux-x86_64
mkdir kernel-host
cd kernel-host
npm init -y
npm pack "$KERNEL_DIR/bindings/node" --ignore-scripts
npm install ./shiluyuan-agent-kernel-client-0.6.4.tgz
"$KERNEL_DIR/bin/agent-kernel" --version
KERNEL_JOURNAL="$PWD/demo.sqlite" node "$KERNEL_DIR/examples/quickstart.mjs"
```

Expect `agent-kernel 0.6.4`, `Hello from Agent Kernel`, and a final event with `outcome: succeeded` and `cleanup: confirmed`. This checks the worker with an isolated echo agent and requires no model account.

## Use your installed package

The distribution includes a Node host that stores events in SQLite. Copy it into the directory above and switch the import to the package you just installed. The following example points it at a local echo bridge. It creates no interactive permissions.

```sh
sed 's|../bindings/node/index.mjs|@shiluyuan/agent-kernel-client|' "$KERNEL_DIR/examples/run.mjs" > run.mjs
mkdir -p workspace
node --input-type=module <<'JS'
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
const config = {
  workspaces: { project: resolve("workspace") },
  backends: {},
  policies: {
    default: {
      backends: ["bridge-v1"], workspaces: ["project"],
      bridgeAgents: ["echo"], capabilities: ["stream"]
    }
  },
  bridgeAgents: {
    echo: {
      program: {
        command: process.execPath,
        args: [resolve(process.env.KERNEL_DIR, "examples/echo-bridge.mjs")]
      },
      capabilities: ["stream"]
    }
  }
};
await writeFile("kernel.json", JSON.stringify(config), { mode: 0o600 });
JS
export KERNEL_BIN="$KERNEL_DIR/bin/agent-kernel"
node run.mjs kernel.json bridge-v1 "Hello from my host" echo
```

The reply includes `Hello from my host`. The new host writes `kernel-events.sqlite` in the current directory. For a model-backed agent, follow [the engine configuration guide](https://github.com/shiluyuan/agent-kernel/blob/main/docs/first-run.md) and run `node run.mjs kernel.json codex "Summarize this workspace"` with your own approved configuration. The echo configuration only allows the echo bridge.

## Client lifecycle

In your own host, supply the paths, an execution envelope and a storage callback. TypeScript applications can import `KernelClientOptions`, `Execution`, `RuntimeEvent` and `KernelClient` as types from the same package. Validate event-specific data before projecting it into a user interface.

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

Return from `commitEvent` after the database commits. Preserve executionId, epoch and runtimeSequence for idempotent replay. One worker owns one execution. Use independent workers for concurrent jobs. The package includes TypeScript declarations for control methods, runtime events and shutdown errors.

[Runnable installation guide](https://github.com/shiluyuan/agent-kernel/blob/main/docs/first-run.md) · [Host protocol](https://github.com/shiluyuan/agent-kernel/blob/main/docs/host-protocol.md) · [Operating the worker](https://github.com/shiluyuan/agent-kernel/blob/main/docs/operations.md)

## Module map

Import public functions from `@shiluyuan/agent-kernel-client`. Internal filenames are for contributors.

| Need | Public entry | Source |
| --- | --- | --- |
| Run, cancel or resume | `createKernelClient` | `index.mjs` owns the process, `worker-frames.mjs` parses stdio, `event-scope.mjs` validates ownership and `host-tool.mjs` bounds callbacks |
| Schedule dependent tasks | `createWorkflow`, `runWorkflowWorker` | `workflow.mjs`, `workflow-plan.mjs` |
| Save and fork conversation state | `createSessionContext`, `createContextStore` | `context.mjs` |
| Select task sources and summarize updates | `buildTaskContext`, `summarizeUserContext` | `task-context/` |
| Run approved read-only tools | `openReadOnlyMcp`, `runReadOnlyMcp` | `local-mcp/` |
| Measure execution | `createKernelTelemetry` | `telemetry.mjs` |

## Host orchestration

Use `createWorkflow` with a durable compare-and-swap save callback. Start each step with a fresh worker and call `runWorkflowWorker` to await shutdown. Reconcile interrupted operations against the host ledger before permitting any repeat effects.
The 0.7.0-rc.4 client can extend a completed v2 DAG in the same execution. Pass the original steps followed by new dependent steps, set `extendFrom` to the last trusted successful snapshot, and retain the same version, maxSteps, maxCost and deadlineMs. The first new admission saves against the prior revision. Use the existing resultRef to find the original receipt. Operation IDs are scoped to the expanded plan. Use `resume` with the expanded definition after a crash. See [dynamic workflows](https://github.com/shiluyuan/agent-kernel/blob/main/docs/dynamic-workflows.md).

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

Questions stay in raw conversation history. A sentence whose closing
punctuation contains `?` or `？`, including `?!` and `？！`, does not update or
withdraw a decision, suggest a preference or close a task. Other statements
in that message retain their own source offsets. The same filter applies to
`extractContextHighlights`, `isContextCorrection` and `userContextChanges`.

Upgrading the client alone cannot recover a value that a previous parser
already replaced. Rebuild affected summaries and clause indexes from the
original authorized messages. Preserve dismissal history and any legacy
visibility cutoff, then switch the index and cursor together. Never infer
a missing prior value when its source is unavailable.

### Indexing earlier decisions

Use `userContextChanges({ sources, authorizedIds })` to maintain a host-owned
index across pages. It uses the same rules as the rolling summary. Feed
authorized complete messages in chronological order, including withdrawals.
Apply each change in order within one conversation. A `set` replaces that
key with the source ID, category and UTF-16 slice `[start, end)`. A `remove`
erases the key. When the new source is dismissed, erase the previous value
without indexing the dismissed content. Persist changes and the source cursor
atomically. Keys may include verbatim user text, so keep them private and
scope them to the conversation. Check that the original message is unchanged
and still authorized before showing a slice. This operation performs no
storage or model calls.

## Managed local MCP sessions

For repeated calls to one allowlisted, read-only export, use `await openReadOnlyMcp(tool, { sdkDirectory, signal, timeoutMs })`. Keep the returned session private to its authorization scope. The startup signal only bounds connection setup. Recheck the grant and project before each call. Call `await session.close()` on revocation, restart and shutdown. A failed operation must not be blindly repeated. The one-shot `runReadOnlyMcp` remains available for existing hosts. This client remains compatible with the 0.6.2 worker.

## Provider failures and recovery

Create one `createProviderCircuit()` per configured model route and retain it across worker lifetimes. Call `admit()` before starting a billable request. When `allowed` is false, stop with the returned failure category. When true, call `finish(outcome, retryAfter)` in the request's cleanup path. Use `completed` only for a verified terminal response, `cancelled` for local interruptions or admission rejections, and a stable failure category otherwise. `classifyProviderFailure(status, body)` accepts a bounded JSON error object or an SSE failure event (status 0). A bare 429 is ambiguous and must not authorize fallback. Do not forward raw diagnostic payloads. `snapshot()` only reads local state. This circuit never retries a request, executes tools, or spends tokens on health checks.

## Display public summaries

The Node client exposes an optional reader for UI progress. Create one reader for each execution and feed it every committed runtime event in order, starting at sequence 1. An out-of-order frame leaves the cursor unchanged until the missing frames are replayed. Repeated events and frames from another lease are ignored.

```js
import { createPublicSummaryReader } from "@shiluyuan/agent-kernel-client";

const readSummary = createPublicSummaryReader(execution);
async function commitEvent(event) {
  await persist(event);
  const summary = readSummary(event);
  if (summary) renderPublicSummary(summary);
}
```

Each update contains a one-based index, cumulative plain text and a completion flag. Replace the matching row on update. A completed empty string withdraws an earlier preview. An execution can display up to eight summary rows with at most 2,000 UTF-16 code units per row. Long previews end in an ellipsis and can still be replaced by the final summary. A run ending without a completion leaves the row provisional.

The reader accepts only `reasoning.delta` and `reasoning.completed` events carrying `visibility: "public-summary"` and a message identifier. The Codex adapter emits these events for public reasoning summaries. DSH and Claude currently provide model and tool activity without an equivalent summary. Use those activity events for progress when no public summary arrives. Keep private native thinking blocks, prompts and tool arguments out of the reader and the display.
