import { workspaceAccess } from "./workspace-service.mjs";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { recordDecision, resolveDecision } from "./decisions.mjs";
import { createToolHandler } from "./tools.mjs";
import { bindRuntime } from "./native-resume.mjs";
export { openSqliteStore, openPostgresStore } from "./store.mjs";
export { createToolHandler };
export {
  extensionCapabilities,
  requireCapabilities,
  resolveCapabilities,
} from "./capabilities.mjs";

const fail = (code) => {
  throw Object.assign(Error(code), { code });
};
const entry = (runId, type, data) => ({
  runId,
  type,
  data,
  createdAt: new Date().toISOString(),
});
const terminal = (runId, status, code) =>
  entry(runId, "run.status", { status, ...(code ? { code } : {}) });
function projectMessage(fact) {
  const { messageId, role, text, phase } = fact.data;
  if (
    !["message.delta", "message.completed"].includes(fact.type) ||
    role !== "assistant" ||
    phase === "commentary" ||
    typeof text !== "string"
  )
    return [];
  return [{ type: fact.type, data: { messageId, role, text } }];
}
function envelope(scope, e) {
  return {
    version: 1,
    id: scope.sessionId + "." + e.sequence,
    sessionId: scope.sessionId,
    sequence: e.sequence,
    runId: e.runId,
    createdAt: e.createdAt,
    type: e.type,
    data: e.data,
  };
}
function outcome(event) {
  const { outcome, cleanup } = event.data;
  if (cleanup !== "confirmed") return "interrupted";
  return ["succeeded", "cancelled", "failed", "interrupted"].includes(outcome)
    ? outcome
    : "failed";
}

// The caller authenticates the owner. Policy and executable selection stay on
// the server. The store is explicitly owned and closed by the embedding app.
export async function createAgentHost({
  store,
  createClient,
  configure,
  project = projectMessage,
  invokeTool,
  supervisor,
  leaseMs = 60_000,
  onError = () => {},
}) {
  if (!store || typeof createClient !== "function" || typeof configure !== "function")
    throw TypeError("store, createClient and configure are required");
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 3000 || leaseMs > 86400000)
    throw RangeError("leaseMs");
  if (supervisor && !supervisor.usesStore(store))
    throw TypeError("Supervisor store mismatch");
  if (supervisor && invokeTool) invokeTool = supervisor.protectTool(invokeTool);
  const tasks = new Map(),
    starting = new Set();
  let closed = false,
    draining = false,
    sweeping,
    closing;
  function local(scope, runId) {
    const task = tasks.get(runId);
    if (
      !task ||
      task.lease.sessionId !== scope.sessionId ||
      task.lease.ownerId !== scope.ownerId
    )
      fail("STALE_LEASE");
    return task;
  }
  async function stop(t) {
    t.stopping = true;
    t.admission?.abort();
    if (t.started && !t.settled) await (t.cancel ??= t.client.cancel());
  }
  async function sweep() {
    await Promise.all(
      [...tasks.values()].map(async (t) => {
        if (t.settled) return;
        try {
          if ((await store.heartbeat(t.lease)) === false) fail("STALE_LEASE");
        } catch (err) {
          await stop(t).catch(onError);
          if (err.code !== "STALE_LEASE") onError(err);
        }
      }),
    );
    await store.recover({
      ...(store.perLeaseExpiry === true || store.operations
        ? { leaseMs }
        : { before: Date.now() - leaseMs }),
      event: terminal(null, "interrupted"),
    });
  }
  await sweep();
  const timer = setInterval(
    () => {
      if (!sweeping)
        sweeping = sweep()
          .catch(onError)
          .finally(() => {
            sweeping = undefined;
          });
    },
    Math.floor(leaseMs / 3),
  );
  timer.unref();

  async function execute(t, input, previous, settings) {
    const { lease } = t;
    const { sessionId, runId, executionId, epoch } = lease;
    let status = "interrupted",
      bound;
    try {
      if (t.stopping) {
        status = "cancelled";
        return;
      }
      const clientOptions = {
        ...settings.clientOptions,
        ...(t.admission
          ? { runtimeOwnerId: lease.ownerId, runtimeSignal: t.admission.signal }
          : {}),
        invokeTool: createToolHandler(store, lease, invokeTool),
        async commitEvent(fact) {
          // Projection must be pure. Only the store can publish, and only a
          // fresh source key can append public events.
          if (
            fact.type === "diagnostic" &&
            /^answer\.incomplete\.(length|budget|context|turns)$/.test(fact.data.code)
          )
            t.incomplete = fact.data.code;
          if (fact.type === "run.closed") {
            const status =
              t.incomplete && outcome(fact) === "succeeded" ? "interrupted" : outcome(fact);
            await store.commit(lease, fact, [terminal(runId, status, t.incomplete)], {
              status,
              // Only this turn's binding is evidence for a successful resume.
              nativeSessionId: settings.resume ? (bound ?? null) : null,
            });
            t.settled = true;
            return;
          }
          const frames =
            fact.scope !== "run"
              ? []
              : project(fact, lease).map((e) => entry(runId, e.type, e.data));
          const fresh = await store.commit(lease, fact, frames);
          if (fresh) recordDecision(t, fact, frames);
          if (fresh && fact.type === "run.input_accepted")
            t.nativeTurnId = fact.data.nativeTurnId;
          if (fresh && fact.type === "capabilities.updated")
            t.features = new Set(fact.data.enabled);
          if (fresh && fact.type === "runtime.session_bound") {
            const expected = previous ?? bound;
            if (settings.resume && expected && expected !== fact.data.nativeSessionId) fail("CONFLICT");
            bound = fact.data.nativeSessionId;
          }
        },
      };
      t.backend = settings.execution.backend;
      t.client = await createClient(
        supervisor ? supervisor.clientOptions(lease, settings, clientOptions) : clientOptions,
      );
      const client = t.client;
      client.completion.catch(() => {});
      if (t.stopping) {
        status = "cancelled";
        return;
      }
      // After handing off the input, lack of a start receipt no longer proves
      // that nothing was executed. Only the worker can confirm that terminal.
      t.dispatched = true;
      await client.start({
        ...settings.execution,
        sessionId,
        runId,
        executionId,
        epoch,
        input,
        ...(previous && settings.resume ? { nativeSessionId: previous } : {}),
      });
      t.started = true;
      if (t.stopping) await stop(t);
      status = outcome(await client.completion);
    } catch (err) {
      if (t.stopping && !t.started) status = "cancelled";
      else {
        if (t.admission && !t.dispatched) {
          if (err?.code === "RUNTIME_CANCELLED") status = "cancelled";
          if (["RUNTIME_BUSY", "RUNTIME_CLOSED", "RUNTIME_CONFIG_CHANGED"].includes(err?.code))
            status = "failed";
        }
        onError(err);
      }
    } finally {
      try {
        await t.client?.close();
      } catch (err) {
        status = "interrupted";
        onError(err);
      }
      if (!t.settled)
        await store.finish(
          lease,
          status,
          [terminal(runId, status, t.incomplete)],
          status === "succeeded" && settings.resume ? bound : undefined,
          !t.dispatched && settings.resume ? { notStarted: true } : undefined,
        );
    }
  }

  async function admit({ ownerId, sessionId }, { input, clientRequestId }, trusted) {
    if (closed || draining) fail("CLOSED");
    if (
      typeof input !== "string" ||
      !input.trim() ||
      !input.isWellFormed() ||
      input.length > 20000 ||
      input.includes("\0") ||
      typeof sessionId !== "string" ||
      sessionId.length > 128
    )
      fail("INVALID");
    const scope = { ownerId, sessionId };
    const configured = trusted?.settings ?? (await configure(scope));
    if (!configured?.execution?.backend) fail("DENIED");
    const { settings, nativeResume } = await bindRuntime(configured, sessionId, trusted);
    if (nativeResume && store.scopedNativeResume !== true) fail("UNSUPPORTED");
    const runId = randomUUID();
    const admission = await store.begin({
      ...scope,
      runId,
      executionId: randomUUID(),
      epoch: "1",
      clientRequestId,
      input,
      ...(store.perLeaseExpiry === true && { leaseMs }),
      ...(nativeResume && { nativeResume }),
      ...(trusted
        ? {
            actorId: trusted.actorId,
            questionId: trusted.submission.receipt.questionId,
            submission: trusted.submission,
          }
        : {}),
      ...(trusted ? { title: trusted.text } : {}),
      events: [
        entry(runId, "run.started", { engine: settings.execution.backend }),
        entry(runId, "message.completed", {
          messageId: randomUUID(),
          role: "user",
          text: trusted?.text ?? input,
        }),
      ],
    });
    if (admission.created) {
      const t = {
        lease: admission.lease,
        admission: settings.clientOptions?.runtimePool ? new AbortController() : null,
        controls: new Map(),
        offers: new Map(),
        stopping: closed,
      };
      tasks.set(runId, t);
      t.done = execute(t, input, admission.nativeSessionId, settings)
        .catch(onError)
        .finally(() => tasks.delete(runId));
    }
    return {
      runId: admission.lease.runId,
      status: admission.status,
      created: admission.created,
    };
  }
  async function history(scope, options) {
    const { events, cursor, active, latest } = await store.history(scope, options);
    return {
      events: events.map((e) => envelope(scope, e)),
      cursor,
      nextCursor: String(cursor),
      hasMore: cursor < latest,
      active: active ? { runId: active.runId } : null,
    };
  }
  return {
    drain() {
      draining = true;
      return { active: tasks.size, starting: starting.size };
    },
    [workspaceAccess]: {
      supervisor,
      store,
      configure,
      get draining() {
        return draining || closed;
      },
      running() {
        // Cancel requests must be delivered even while a pool slot is pending.
        return [...tasks.values()]
          .filter((t) => (t.started || t.admission) && !t.settled)
          .map((t) => t.lease);
      },
      local,
      async admit(scope, req, trusted) {
        const job = admit(scope, req, trusted);
        starting.add(job);
        try {
          return await job;
        } finally {
          starting.delete(job);
        }
      },
    },
    async sessions(ownerId) {
      return (await store.sessions(ownerId)).map(({ sessionId, title, cursor, active }) => ({
        sessionId,
        title,
        cursor,
        active: active ? { runId: active.runId } : null,
      }));
    },
    history,
    async *pages(scope, { after = 0, signal, interval = 250 } = {}) {
      while (!closed && !signal?.aborted) {
        const page = await history(scope, { after });
        if (page.events.length) {
          after = page.cursor;
          yield page;
        }
        if (!page.hasMore) {
          try {
            await wait(interval, undefined, { signal });
          } catch (err) {
            if (!signal?.aborted) throw err;
          }
        }
      }
    },
    async start(scope, request) {
      const job = admit(scope, request);
      starting.add(job);
      try {
        return await job;
      } finally {
        starting.delete(job);
      }
    },
    async injectPrompt(scope, { runId, input, clientRequestId = randomUUID() }) {
      const task = local(scope, runId);
      if (typeof task.client?.injectPrompt !== "function") fail("UNSUPPORTED");
      if (!(await store.heartbeat(task.lease))) fail("STALE_LEASE");
      return task.client.injectPrompt(input, clientRequestId);
    },
    async cancel(scope, runId) {
      const task = local(scope, runId);
      if (!(await store.heartbeat(task.lease))) fail("STALE_LEASE");
      await stop(task);
      return { requested: true };
    },
    async resolve(scope, request) {
      const task = local(scope, request.runId);
      if (!(await store.heartbeat(task.lease))) fail("STALE_LEASE");
      return resolveDecision(task, request);
    },
    close() {
      closed = true;
      return (closing ??= (async () => {
        clearInterval(timer);
        await sweeping;
        await Promise.allSettled([...starting]);
        const active = [...tasks.values()];
        await Promise.all(active.map((t) => stop(t).catch(onError)));
        await Promise.all(active.map((t) => t.done));
      })());
    },
  };
}
export { createHostApi } from "./http.mjs";
export * from "./recall.mjs";
export * from "./single-agent.mjs";
export * from "./go-session.mjs";
export * from "./preferences.mjs";
export * from "./agent-turns.mjs";
export * from "./model-step.mjs";
export { memoryBank } from "./memory-bank.mjs";

export { createWorkspaceService, createWorkspaceApi } from "./workspace-service.mjs";
export * from "./supervisor.mjs";
export * from "./workspace-context.mjs";
