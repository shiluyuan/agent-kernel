import { workspaceAccess } from "./workspace-access.mjs";
export { workspaceAccess };
import { supervisorMethods } from "./supervisor.mjs";
import { revisionPolicy, validateRevision } from "./answer-versions.mjs";
import { randomUUID } from "node:crypto";
import { read } from "./http.mjs";
import { resolveDecision } from "./decisions.mjs";
import { digest, fail, id, json, key } from "./store-values.mjs";
import { validateControl, validateDecision, validateTurn } from "./workspace-validation.mjs";


function canInject(task) {
  // A negotiated feature set is authoritative, including an explicit denial.
  const enabled = task.features?.has("prompt-injection") ??
    (task.backend === "claude" || task.client?.supportsPromptInjection === true);
  return enabled && typeof task.client?.injectPrompt === "function";
}
const directory = new Set([
  "listMemories",
  "changeMemory",
  "listSessions",
  "readDirectoryChanges",
  "updateGroup",
  "pendingRequests",
]);
const views = new Set([
  "updateSessionView",
  "markRead",
  "listQuestions",
  "readTurnWindow",
  "readRunDetails",
]);
const results = new Set([
  "readResult",
  "previewAnswerShare",
  "createAnswerShare",
  "revokeShare",
  "delivery",
]);
const controls = new Set([
  "listAnswerVersions",
  ...supervisorMethods,
  "submitTurn",
  "submitControl",
  "reorderQueuedTurn",
  "cancelQueuedTurn",
  "injectPrompt",
  "readPromptInjections",
  "applyPromptInjection",
  "getReceipt",
  "describeSession",
]);
const reads = new Set([
  "readResult",
  "previewAnswerShare",
  "delivery",
  "getReceipt",
  "describeSession",
  "readRunDetails",
  "listQuestions",
  "readTurnWindow",
  "pendingRequests",
  "listSessions",
  "readDirectoryChanges",
  "readPromptInjections",
]);
const commandKey = (s, r) => digest([s.ownerId, s.actorId, s.sessionId, r.clientRequestId]);
const timeout = 60_000;

export function createWorkspaceService({
  host,
  authorize,
  visibleSessionIds,
  prepareTurn,
  context,
  prepareResume,
  pollMs = 500,
  queueMs = 86400000,
  onError = () => {},
}) {
  const api = host?.[workspaceAccess];
  if (context && (!context.usesStore(api?.store) || prepareResume))
    throw TypeError(
      "Use a single workspace store and either reconstructed history or native resume",
    );
  if (
    !api ||
    [visibleSessionIds, prepareTurn, prepareResume, onError].some(
      (f) => f !== undefined && typeof f !== "function",
    ) ||
    typeof authorize !== "function" ||
    !Number.isSafeInteger(pollMs) ||
    pollMs < 20 ||
    pollMs > 2147483647 ||
    !Number.isSafeInteger(queueMs) ||
    queueMs < 1000 ||
    queueMs > Number.MAX_SAFE_INTEGER - Date.now()
  )
    throw TypeError("Invalid workspace service");
  const { store } = api,
    ws = store.workspace,
    ops = store.operations;
  if (!ws || !ops || !store.results) throw TypeError("Workspace store required");
  const grants = async (s) => {
    const ids = await visibleSessionIds({ ownerId: s.ownerId, actorId: s.actorId });
    if (!Array.isArray(ids)) fail("DENIED");
    return ids;
  };
  const permits = async (s, action, p) => {
    if (
      visibleSessionIds &&
      s.sessionId &&
      action !== "readShare" &&
      action !== "readSharedFile" &&
      !(s.visibleSessionIds ?? (await grants(s))).includes(s.sessionId)
    )
      return false;
    const { visibleSessionIds: _, ...principal } = s;
    return (await authorize(principal, action, structuredClone(p))) === true;
  };
  async function guard(s, action, p) {
    if (!(await permits(s, action, p))) fail("DENIED");
  }
  const revisions = revisionPolicy({ store, guard, context });
  let closed = false,
    pumping,
    cleanup = 0;
  async function prepare(s, p) {
    await guard(s, "submitTurn", p);
    const revision = await revisions.prepare(s, p);
    const settings = await api.configure({ ...s });
    if (!settings?.execution?.backend) fail("DENIED");
    if (
      !prepareTurn &&
      (p.skills?.length ||
        p.references?.length ||
        p.required?.length ||
        p.expectedConfigRevision)
    )
      fail("UNSUPPORTED");
    let resolved, resume;
    if (p.resumeRunId !== undefined) {
      if (typeof prepareResume !== "function") fail("UNSUPPORTED");
      await guard(s, "resume", p);
      await guard(s, "readTurnWindow", p);
      await guard(s, "delivery", { sessionId: s.sessionId, runId: p.resumeRunId });
      const previous = await ops.previous(s, p.resumeRunId);
      resolved = await prepareResume({ ...s }, structuredClone(previous), settings);
      if (!resolved) fail("DENIED");
      id(resolved.checkpointId);
      resume = {
        runId: p.resumeRunId,
        questionId: previous.turn.questionId,
        proof: digest(previous),
      };
    } else
      resolved = prepareTurn
        ? await prepareTurn({ ...s }, structuredClone(p), settings)
        : { input: p.text, settings };
    if (!resolved?.settings?.execution?.backend) fail("DENIED");
    if (p.useMemory !== undefined && !context) fail("UNSUPPORTED");
    const scoped =
      context && !resume
        ? await context.prepare(s, p, resolved.settings, revision?.prior, resolved.input)
        : null;
    const { input, settings: bound } = scoped ?? resolved;
    const { configRevision } = resolved;
    if (
      typeof input !== "string" ||
      !input.trim() ||
      input.length > 20000 ||
      !input.isWellFormed() ||
      input.includes("\0") ||
      s.sessionId.length > 128
    )
      fail("INVALID_INPUT");
    if (p.expectedConfigRevision !== undefined && configRevision !== p.expectedConfigRevision)
      fail("CONFLICT");
    if (
      p.references?.length &&
      (!Array.isArray(resolved.references) ||
        json(resolved.references) !== json(p.references))
    )
      fail("CONFLICT");
    if (configRevision !== undefined) id(configRevision);
    if (p.modelId !== undefined && p.modelId !== bound.execution.model) fail("CONFLICT");
    if (
      p.skills?.length &&
      (!Array.isArray(resolved.skills) || json(p.skills) !== json(resolved.skills))
    )
      fail("CONFLICT");
    // Store only the digest of the expanded prompt, never duplicate resolved
    // file contents or private execution configuration in an operation body.
    const binding = digest([
      input,
      JSON.parse(JSON.stringify(resolved.settings.execution)),
      scoped?.memoryBinding ?? null,
      !!bound.resume,
      ...(bound.resumeRevision !== undefined || bound.resetNativeSession
        ? [bound.resumeRevision ?? null, !!bound.resetNativeSession]
        : []),
    ]);
    return {
      settings: bound,
      input,
      binding,
      revision,
      contextFence: scoped?.contextFence,
      resume,
      info: {
        ...(scoped ? { contextRevision: scoped.contextRevision } : {}),
        ...(resume ? { resumeRunId: resume.runId } : {}),
        ...(configRevision !== undefined ? { configRevision } : {}),
        ...(bound.execution.model ? { modelId: bound.execution.model } : {}),
        ...(p.skills?.length ? { skills: p.skills } : {}),
        ...(p.references?.length ? { references: p.references } : {}),
      },
    };
  }
  async function admit(s, p, sub, prepared) {
    const { input, settings, info } = prepared;
    if (
      sub.queued &&
      (info.configRevision !== sub.receipt.configRevision ||
        info.modelId !== sub.receipt.modelId ||
        sub.body.binding !== prepared.binding)
    )
      fail("CONFLICT");
    await guard(s, "submitTurn", p);
    if (prepared.resume) await guard(s, "resume", p);
    if (prepared.revision) await revisions.check(s, p);
    if (prepared.contextFence) await context.assertFresh(s, prepared.contextFence);
    await api.admit(
      s,
      { input, clientRequestId: commandKey(s, p) },
      {
        actorId: s.actorId,
        text: p.text || "Attached files",
        settings,
        submission: {
          revision: prepared.revision,
          contextFence: prepared.contextFence,
          resume: prepared.resume,
          receipt: sub.receipt,
          signature: sub.signature,
          queued: sub.queued,
        },
      },
    );
    return ops.receipt(s, p, sub.signature);
  }
  function validatePromptInjection(p) {
    if (!p || typeof p !== "object" || Array.isArray(p)) fail("INVALID_INPUT");
    id(p.runId);
    id(p.clientRequestId);
    if (
      typeof p.text !== "string" ||
      !p.text.trim() ||
      !p.text.isWellFormed() ||
      p.text.includes("\0") ||
      p.text.length > 20000
    )
      fail("INVALID_INPUT");
    if (p.sessionId !== undefined) id(p.sessionId);
    if (p.limit !== undefined && (!Number.isSafeInteger(p.limit) || p.limit < 1 || p.limit > 128))
      fail("INVALID_INPUT");
  }
  async function injectPrompt(s, p, signature = digest(["promptInjection", p]), target) {
    validatePromptInjection(p);
    await guard(s, "promptInjection", p);
    const old = await ops.receipt(s, p, signature);
    if (old) return old;
    const active = target ?? (await store.history(s, { limit: 1 })).active;
    if (!active || active.runId !== p.runId) fail("STALE_LEASE");
    // All items are generation-bound. A remote owner decides whether it
    // supports native dispatch; a known local adapter can defer directly.
    let deferred = false;
    try {
      deferred = !canInject(api.local(s, p.runId));
    } catch {}
    const receipt = {
      sessionId: s.sessionId,
      runId: p.runId,
      clientRequestId: p.clientRequestId,
      state: "submitted",
      delivery: "deferred",
    };
    return ops.enqueue(s, {
      signature,
      kind: "injection",
      body: {
        runId: p.runId,
        clientRequestId: p.clientRequestId,
        text: p.text,
        source: "user",
      },
      receipt,
      lease: active,
      deferred,
      ttl: queueMs,
    });
  }
  async function insertTurn(s, p, signature) {
    const { active } = await store.history(s, { limit: 1 });
    if (!active) fail("STALE_LEASE");
    return injectPrompt(s, {
      runId: active.runId,
      clientRequestId: p.clientRequestId,
      text: p.text,
    }, signature, active);
  }
  async function readPromptInjections(s, p) {
    validatePromptInjection({ ...p, clientRequestId: p.clientRequestId ?? "read-" + randomUUID(), text: p.text ?? "read" });
    await guard(s, "readPromptInjections", p);
    return ops.promptInjections(s, p.runId, p.limit);
  }
  async function applyPromptInjection(s, p) {
    if (!p || typeof p !== "object" || Array.isArray(p)) fail("INVALID_INPUT");
    id(p.runId);
    id(p.clientRequestId);
    await guard(s, "applyPromptInjection", p);
    return ops.applyPromptInjection(s, p);
  }
  async function submit(s, p) {
    validateTurn(p);
    validateRevision(p);
    if (p.revise) await revisions.check(s, p);
    const signature = digest(["submitTurn", p]),
      old = await ops.receipt(s, p, signature);
    if (old) return old;
    try {
      if (p.mode === "insert") return await insertTurn(s, p, signature);
      const ready = await prepare(s, p);
      const receipt = {
        sessionId: s.sessionId,
        clientRequestId: p.clientRequestId,
        questionId:
          ready.resume?.questionId ??
          (p.revise?.kind === "regenerate" ? p.revise.questionId : randomUUID()),
        ...ready.info,
      };
      if (p.mode === "queue") {
        if (api.draining) fail("CLOSED");
        return await ops.enqueue(s, {
          signature,
          body: { input: p, binding: ready.binding },
          receipt: { ...receipt, state: "queued" },
          ttl: queueMs,
        });
      }
      return await admit(s, p, { signature, receipt }, ready);
    } catch (error) {
      // A concurrent admission may advance the context cursor after our initial lookup.
      if (!["CONFLICT", "BUSY"].includes(error?.code)) throw error;
      await guard(s, "submitTurn", p);
      if (p.revise) await revisions.check(s, p);
      const existing = await ops.receipt(s, p, signature);
      if (!existing) throw error;
      return existing;
    }
  }
  async function control(s, p) {
    validateControl(p);
    await guard(s, p.type, p);
    const signature = digest(["submitControl", p]),
      old = await ops.receipt(s, p, signature);
    if (old) return old;
    const { active } = await store.history(s, { limit: 1 });
    if (!active || active.runId !== p.runId) fail("STALE_LEASE");
    if (["approve", "answer"].includes(p.type))
      validateDecision(p, await ws.pendingRequests(s));
    const receipt = {
      clientRequestId: p.clientRequestId,
      sessionId: s.sessionId,
      runId: p.runId,
      state: "submitted",
    };
    return ops.enqueue(s, {
      signature,
      kind: p.type,
      body: p,
      receipt,
      lease: active,
      ttl: timeout,
    });
  }
  async function reorderQueued(s, p) {
    if (!p || typeof p !== "object" || Array.isArray(p)) fail("INVALID_INPUT");
    id(p.queueRequestId);
    if (p.beforeRequestId !== undefined) id(p.beforeRequestId);
    if (p.afterRequestId !== undefined) id(p.afterRequestId);
    if (p.expectedQueueRevision !== undefined &&
        (!Number.isSafeInteger(p.expectedQueueRevision) || p.expectedQueueRevision < 0))
      fail("INVALID_INPUT");
    if (p.beforeRequestId !== undefined && p.afterRequestId !== undefined)
      fail("INVALID_INPUT");
    await guard(s, "reorderQueuedTurn", p);
    return ops.reorderQueued(s, p);
  }
  async function cancelQueued(s, p) {
    if (!p || typeof p !== "object" || Array.isArray(p)) fail("INVALID_INPUT");
    id(p.queueRequestId);
    await guard(s, "cancelQueuedTurn", p);
    return ops.cancelQueued(s, p);
  }
  async function dispatch(lease, op) {
    try {
      if (!(await ops.claim(lease, op))) return;
    } catch (e) {
      if (e.code === "STALE_LEASE") return;
      throw e;
    }
    const { scope: s, body: p } = op;
    let started = false;
    try {
      if ((await ops.now()) >= op.expires) return ops.settle(op, "expired");
      const t = api.local(s, p.runId);
      if (t.lease !== lease || t.settled || t.stopping) fail("STALE_LEASE");
      if (op.kind === "injection") await guard(s, "promptInjection", p);
      else {
        await guard(s, "submitControl", p);
        await guard(s, p.type, p);
      }
      // Authorization may have awaited external work. Recheck the generation
      // and the TTL immediately before handing work to the running adapter.
      if (!(await store.heartbeat(lease))) fail("STALE_LEASE");
      if ((await ops.now()) >= op.expires || t.settled || t.stopping) fail("STALE_LEASE");
      if (op.kind === "injection") {
        if (!canInject(t)) fail("UNSUPPORTED");
        started = true;
        const result = await t.client.injectPrompt(p.text, p.clientRequestId);
        // The RPC can return an already settled receipt on an idempotent retry.
        // Otherwise the committed prompt.injection event completes delivery.
        if (result?.state === "applied" || result?.state === "accepted")
          await ops.settle(op, "applied", undefined, "applied");
        else if (result?.state === "rejected" || result?.state === "unconfirmed")
          await ops.settle(op, result.state);
        else await ops.settle(op, "accepted", undefined, "deferred");
        return;
      }
      const opId = commandKey(s, p);
      let state = "accepted";
      if (p.type === "cancel") {
        started = true;
        await host.cancel(s, p.runId);
        // A cancel acknowledgement is only a request. The run journal proves the outcome.
        return;
      } else if (p.type === "steer") {
        if (!t.client?.steerAndWait || !t.features?.has("steer")) fail("UNSUPPORTED");
        if (t.nativeTurnId !== p.expectedTurnId) fail("STALE_LEASE");
        started = true;
        const r = await t.client.steerAndWait(p.expectedTurnId, p.text, opId);
        state = ["accepted", "rejected"].includes(r?.state) ? r.state : "unconfirmed";
      } else {
        validateDecision(p, [...t.offers.values()]);
        started = true;
        await resolveDecision(t, { ...p, clientRequestId: opId });
      }
      await ops.settle(op, state);
    } catch (e) {
      // A native bridge may reject run.inject before the provider sees it, or
      // the transport may fail after sending. Keep the durable body in either
      // case so the adapter can read and reconcile it later.
      if (
        op.kind === "injection" &&
        (started || e.code === "UNSUPPORTED" || e.kind === "unsupported_capability")
      ) {
        const unsupported =
          e.code === "UNSUPPORTED" || e.kind === "unsupported_capability";
        return ops.deferPromptInjection(
          s,
          op,
          p,
          e.code ?? e.kind ?? "VERIFY_RECEIPT",
          unsupported ? "submitted" : "unconfirmed",
        );
      }
      await ops.settle(
        op,
        started ? "unconfirmed" : e.code === "STALE_LEASE" ? "expired" : "rejected",
        started ? "VERIFY_RECEIPT" : (e.code ?? "DENIED"),
      );
    }
  }
  async function queue(op) {
    const {
      scope: s,
      body: { input: p },
    } = op;
    try {
      if ((await ops.now()) >= op.expires) return ops.settle(op, "expired");
      const prepared = await prepare(s, p);
      await admit(s, p, { ...op, queued: true }, prepared);
    } catch (e) {
      if (["BUSY", "CLOSED"].includes(e.code)) return;
      if (
        ["CONFLICT", "DENIED", "UNSUPPORTED", "INVALID_INPUT", "NOT_FOUND"].includes(e.code)
      )
        return ops.settle(op, "rejected", e.code);
      throw e;
    }
  }
  const active = new Set();
  function start(job) {
    const task = job()
      .catch(onError)
      .finally(() => active.delete(task));
    active.add(task);
  }
  const delivering = new Set();
  async function pump() {
    for (const lease of api.running()) {
      const inbox = [];
      for (const op of await ops.waiting(lease)) {
        if (closed) break;
        if (op.kind === "injection") inbox.push(op);
        else start(() => dispatch(lease, op));
      }
      // A slow authorization callback must not reorder a run's inputs. Do
      // not serialize independent sessions, cancel or approval requests.
      const token = key(lease);
      if (inbox.length && !delivering.has(token)) {
        delivering.add(token);
        start(async () => {
          try {
            for (const op of inbox) {
              if (closed) break;
              await dispatch(lease, op);
            }
          } finally {
            delivering.delete(token);
          }
        });
      }
    }
    if (!api.draining && !closed)
      for (const op of await ops.waiting()) {
        if (closed || api.draining) break;
        try {
          await queue(op);
        } catch (e) {
          onError(e);
        }
      }
    if (Date.now() - cleanup >= 30000) {
      await ops.expire();
      cleanup = Date.now();
    }
  }
  function flush() {
    if (closed) return Promise.resolve();
    return (pumping ??= pump().finally(() => {
      pumping = undefined;
    }));
  }
  const timer = setInterval(() => flush().catch(onError), pollMs);
  timer.unref();

  async function call(principal, method, input = {}) {
    if (closed) fail("CLOSED");
    if (!principal?.ownerId || !principal.actorId) fail("DENIED");
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      Buffer.byteLength(json(input)) > 65536
    )
      fail("INVALID_INPUT");
    const p = structuredClone(input);
    if (
      ["ownerId", "actorId", "authEpoch", "workspaceId", "visibleSessionIds"].some((k) =>
        Object.hasOwn(p, k),
      )
    )
      fail("DENIED");
    let s = { ownerId: id(principal.ownerId), actorId: id(principal.actorId) };
    if (method === "readShare" || method === "readSharedFile") {
      const ref = await store.results.resolveShare({
        actorId: s.actorId,
        shareId: p.shareId,
      });
      if (
        s.ownerId !== ref.ownerId ||
        (p.sessionId !== undefined && p.sessionId !== ref.sessionId)
      )
        fail("NOT_FOUND");
      s = { ownerId: ref.ownerId, sessionId: ref.sessionId, actorId: s.actorId };
      await guard(s, method, { ...p, share: ref });
      const result = await store.results[method](s, p);
      await guard(s, method, { ...p, share: ref });
      return result;
    }
    if (!directory.has(method)) {
      if (!views.has(method) && !results.has(method) && !controls.has(method))
        fail("NOT_FOUND");
      s.sessionId = id(p.sessionId);
    }
    await guard(s, method, p);
    if (method === "listAnswerVersions") {
      await guard(s, "readTurnWindow", { sessionId: s.sessionId });
      const result = await ops.listAnswerVersions(s, p);
      await guard(s, method, p);
      await guard(s, "readTurnWindow", { sessionId: s.sessionId });
      return result;
    }
    if (supervisorMethods.has(method)) {
      if (!api.supervisor) fail("UNSUPPORTED");
      const value = await api.supervisor.call(s, method, p);
      await guard(s, method, p);
      return value;
    }
    if (method === "listMemories" || method === "changeMemory") {
      if (!context) fail("UNSUPPORTED");
      const data = await context[method](s, p);
      await guard(s, "listMemories", {});
      return data;
    }
    const permitRow = async (row) =>
      permits({ ...s, sessionId: row.sessionId }, "readTurnWindow", {
        sessionId: row.sessionId,
      });
    async function visible(items) {
      const approved = [];
      for (const row of items) if (await permitRow(row)) approved.push(row);
      return approved;
    }
    async function allowedPending(rows) {
      const allowed = [];
      for (const row of await visible(rows)) {
        if (
          (await permits({ ...s, sessionId: row.sessionId }, "submitControl", {
            runId: row.runId,
            requestId: row.data.requestId,
          })) &&
          (await permits(
            { ...s, sessionId: row.sessionId },
            row.type === "approval.requested" ? "approve" : "answer",
            { runId: row.runId, requestId: row.data.requestId },
          ))
        )
          allowed.push(row);
      }
      return allowed;
    }
    if (directory.has(method) && method !== "updateGroup" && visibleSessionIds) {
      s.visibleSessionIds = await grants(s);
    }
    let out;
    if (method === "submitTurn") return submit(s, p);
    if (method === "submitControl") return control(s, p);
    if (method === "injectPrompt") return injectPrompt(s, p);
    if (method === "readPromptInjections") return readPromptInjections(s, p);
    if (method === "applyPromptInjection") return applyPromptInjection(s, p);
    if (method === "reorderQueuedTurn") return reorderQueued(s, p);
    if (method === "cancelQueuedTurn") return cancelQueued(s, p);
    if (method === "getReceipt") out = await ops.receipt(s, p);
    else if (method === "describeSession") {
      const { active } = await store.history(s, { limit: 1 });
      const readable = await permits(s, "readTurnWindow", p);
      let t;
      if (active)
        try {
          t = api.local(s, active.runId);
        } catch {}
      out = {
        sessionId: s.sessionId,
        active: active ? { runId: active.runId } : null,
        version: 1,
        capabilities: {
          resume:
            !!prepareResume && !api.draining && !active && (await permits(s, "resume", p)),
          versions: readable && (await permits(s, "listAnswerVersions", p)),
          branch: readable && !!context && !api.draining && (await permits(s, "branch", p)),
          regenerate:
            readable &&
            !!context &&
            !active &&
            !api.draining &&
            (await permits(s, "regenerate", p)),
          versionedReferences: !!prepareTurn,
          pinnedConfig: !!prepareTurn,
          steer:
            !!t?.features?.has("steer") &&
            !!t.nativeTurnId &&
            (await permits(s, "submitControl", p)) &&
            (await permits(s, "steer", p)),
          insert:
            !api.draining && !!active &&
            (await permits(s, "submitTurn", { ...p, mode: "insert" })) &&
            (await permits(s, "promptInjection", { ...p, runId: active.runId })),
          promptInjection:
            !!active && (await permits(s, "promptInjection", { ...p, runId: active.runId })),
          share: await permits(s, "createAnswerShare", p),
          queue: !api.draining && (await permits(s, "submitTurn", { ...p, mode: "queue" })),
          send: !api.draining && (await permits(s, "submitTurn", { ...p, mode: "send" })),
          reorderQueue:
            !api.draining && (await permits(s, "reorderQueuedTurn", p)),
          cancelQueued:
            !api.draining && (await permits(s, "cancelQueuedTurn", p)),
          cancel:
            !!active &&
            (await permits(s, "submitControl", p)) &&
            (await permits(s, "cancel", { ...p, runId: active.runId })),
        },
      };
      if (out.capabilities.steer) out.expectedTurnId = t.nativeTurnId;
    } else if (method === "pendingRequests")
      out = await allowedPending(await ws.pendingRequests(s));
    else if (directory.has(method) || views.has(method)) {
      out = await ws[method](s, p);
      if (method === "listSessions" || method === "readDirectoryChanges") {
        out.items = await visible(out.items);
        if (out.removed)
          out.removed = (await visible(out.removed.map((sessionId) => ({ sessionId })))).map(
            (r) => r.sessionId,
          );
      }
      if (method === "readTurnWindow") {
        out.pendingRequests = await allowedPending(out.pendingRequests);
        const snapshot = await ops.queueSnapshot(s);
        out.queued = snapshot.items;
        out.queuedRevision = snapshot.revision;
        const current = await store.history(s, { limit: 1 });
        if (current.active?.runId) out.promptInjections = await ops.promptInjections(s, current.active.runId);
        const summaries = await store.results.summaries(
          s,
          out.items.map((row) => row.runId),
        );
        for (let i = 0; i < out.items.length; i++) {
          const row = out.items[i],
            info = summaries[i];
          row.delivery = info.delivery;
          row.ownTurn = row.authorId === s.actorId;
          row.files = [];
          for (const f of info.files)
            if (
              await permits(s, "readResult", {
                sessionId: s.sessionId,
                runId: row.runId,
                ...f,
              })
            )
              row.files.push(f);
        }
      }
    } else {
      if (method === "previewAnswerShare" || method === "createAnswerShare") {
        await api.supervisor?.requireDelivery(s, p.runId);
        if (!Array.isArray(p.files ?? []) || (p.files?.length ?? 0) > 100) fail();
        await guard(s, "readTurnWindow", { sessionId: s.sessionId });
        for (const file of p.files ?? [])
          await guard(s, "readResult", {
            sessionId: s.sessionId,
            runId: p.runId,
            resourceId: file?.resourceId,
            version: file?.version,
          });
      }
      out = await store.results[method](s, p);
      if (method === "delivery" && out.canResume) {
        out.canResume = !!prepareResume && !api.draining && (await permits(s, "resume", p));
        if (out.canResume)
          try {
            await ops.previous(s, p.runId);
          } catch (e) {
            if (e.code !== "CONFLICT") throw e;
            out.canResume = false;
          }
      }
    }
    if (reads.has(method)) {
      await guard(s, method, p);
      // Grants may change even if the directory did not. Do not publish a page
      // computed for an expired set of visible sessions.
      if (s.visibleSessionIds) {
        const current = new Set(await grants(s));
        if (s.visibleSessionIds.some((key) => !current.has(key))) fail("DENIED");
      }
    }
    return out;
  }
  return {
    call,
    flush,
    async close() {
      closed = true;
      clearInterval(timer);
      await pumping;
      await Promise.allSettled([...active]);
    },
  };
}

export function createWorkspaceApi({ service, authenticate }) {
  if (typeof authenticate !== "function" || typeof service?.call !== "function")
    throw TypeError("Authentication and service required");
  return async (req, res) => {
    const reply = (status, value) =>
      res
        .writeHead(status, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        })
        .end(JSON.stringify(value));
    try {
      const path = new URL(req.url, "http://localhost").pathname.match(
        /^\/workspace\/([a-zA-Z]+)$/,
      );
      if (req.method !== "POST" || !path) fail("NOT_FOUND");
      let principal;
      try {
        principal = await authenticate(req);
      } catch {
        fail("DENIED");
      }
      if (!principal?.actorId || !principal.ownerId) fail("DENIED");
      const data = await service.call(principal, path[1], await read(req));
      reply(200, data);
    } catch (e) {
      const codes = {
        NOT_FOUND: 404,
        DENIED: 403,
        BUSY: 409,
        CONFLICT: 409,
        STALE_LEASE: 409,
        BAD_CURSOR: 409,
        INVALID_INPUT: 400,
        INVALID: 400,
        TOO_LARGE: 413,
        CLOSED: 503,
        UNSUPPORTED: 422,
        EXPIRED: 410,
      };
      const error = Object.hasOwn(codes, e?.code) ? e.code : "HOST_ERROR";
      reply(codes[error] ?? 500, { error });
    }
  };
}
