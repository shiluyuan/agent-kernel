// Bind the existing Node context builder to the authorized SQL workspace.
// Model history stays server-side and never becomes a posted user message.
import { recallRanker, skipSavedMemories } from "./recall.mjs";
import { policy } from "./rust-policy.mjs";
import { excerpts, fitTokens } from "./long-context.mjs";
import { digest, fail, id } from "./store-values.mjs";

function bounded(value, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw RangeError("Context budget");
}

function principal(scope, session = false) {
  const s = { ownerId: id(scope.ownerId), actorId: id(scope.actorId) };
  if (session) {
    s.sessionId = id(scope.sessionId);
    if (
      scope.visibleSessionIds !== undefined &&
      (!Array.isArray(scope.visibleSessionIds) ||
        !scope.visibleSessionIds.includes(s.sessionId))
    )
      fail("DENIED");
  }
  return s;
}

// Keep memory notes below one third of the envelope. Never truncate an
// individual preference (a dropped 'not' could reverse its meaning).
function selectNotes(source, query, limit, maxBytes, maxMessages) {
  if (!limit || !source.items.length) return [];
  const ranker = recallRanker(query, limit, { now: source.now });
  ranker.add(source.items);
  const notes = [];
  let room = Math.floor(maxBytes / 3) - 2;
  for (const row of ranker.finish().memories.reverse()) {
    if (notes.length >= Math.floor(maxMessages / 3)) break;
    const note = {
      role: "user",
      content: "Saved context " + JSON.stringify(row.id) + "\n" + row.content,
    };
    const cost = Buffer.byteLength(JSON.stringify(note)) + 1;
    if (cost <= room) {
      notes.push(row);
      room -= cost;
    }
  }
  return notes;
}

export function createWorkspaceContext({
  store,
  createSessionContext,
  authorize,
  maxBytes = 64 * 1024,
  maxMessages = 40,
  summaryBytes,
  memoryLimit = 8,
  tokenBudget,
  summarize = excerpts,
}) {
  if (
    !store?.memories ||
    typeof createSessionContext !== "function" ||
    typeof authorize !== "function" ||
    typeof summarize !== "function"
  )
    throw TypeError("Workspace context dependencies");
  const rules = policy();
  bounded(maxBytes, 512, rules.context_max_bytes());
  bounded(maxMessages, 3, rules.context_max_messages());
  if (summaryBytes === undefined) summaryBytes = rules.context_summary_bytes(maxBytes);
  bounded(summaryBytes, 32, Math.floor(maxBytes / 3));
  bounded(memoryLimit, 0, 32);
  const { memories } = store;
  const allowed = async (s, action) =>
    (await authorize({ ...s }, action, s.sessionId ? { sessionId: s.sessionId } : {})) ===
    true;
  const guard = async (s, action) => {
    if (!(await allowed(s, action))) fail("DENIED");
  };
  async function listMemories(scope) {
    const s = principal(scope);
    await guard(s, "listMemories");
    const result = await memories.list(s);
    await guard(s, "listMemories");
    return result;
  }
  async function changeMemory(scope, p) {
    const s = principal(scope),
      request = structuredClone(p);
    await guard(s, "listMemories");
    if ((await authorize({ ...s }, "changeMemory", structuredClone(request))) !== true)
      fail("DENIED");
    const result = await memories.change(s, request);
    await guard(s, "listMemories");
    return result;
  }
  async function assertFresh(scope, contextFence) {
    const s = principal(scope, true);
    await guard(s, "readTurnWindow");
    if (contextFence?.usesMemory) await guard(s, "recallMemories");
    await memories.check(s, contextFence);
  }
  async function prepare(
    scope,
    request,
    settings,
    historyOverride,
    resolvedInput = request.text,
  ) {
    const s = principal(scope, true),
      p = structuredClone(request);
    if (s.sessionId !== p.sessionId) fail("DENIED");
    if (p.useMemory !== undefined && typeof p.useMemory !== "boolean") fail();
    if (
      typeof p.text !== "string" ||
      typeof resolvedInput !== "string" ||
      !resolvedInput.trim()
    )
      fail();
    const spec = structuredClone(settings.execution);
    // Mixing a native thread and reconstructed history could recall withdrawn
    // information even after an explicit skip or deletion.
    if (
      settings.resume || spec.history !== undefined ||
      spec.nativeSessionId !== undefined || spec.contextPlan !== undefined
    )
      fail("CONFLICT");
    const override = historyOverride !== undefined;
    if (override && (!Array.isArray(historyOverride) || historyOverride.length > 96))
      fail();
    const prior = override ? structuredClone(historyOverride) : undefined;
    await guard(s, "readTurnWindow");
    const recall =
      !!memoryLimit &&
      !override &&
      p.useMemory !== false &&
      !skipSavedMemories(p.text) &&
      (await allowed(s, "recallMemories"));
    const source = await memories.contextRows(s, { memory: recall, history: !override });
    const context = createSessionContext({
      tenantId: s.ownerId,
      subjectId: s.actorId,
      sessionId: s.sessionId,
      workspaceRef: spec.workspaceRef,
      policyRef: spec.policyRef,
      agentRef: spec.agentRef,
      botRef: spec.botRef,
    });
    const chosen = selectNotes(source, p.text, memoryLimit, maxBytes, maxMessages);
    for (const m of chosen) context.remember(m.id, m.content);
    for (const row of prior ?? source.rows) {
      context.append({ id: row.runId, user: row.question, assistant: row.answer });
    }
    const prepared = await context.prepare(
      { ...spec, sessionId: s.sessionId, input: resolvedInput },
      {
        memoryKeys: chosen.map((m) => m.id),
        maxMessages,
        maxBytes,
        summaryBytes,
        summarize,
      },
    );
    try {
      fitTokens(prepared, tokenBudget, source.skipped);
    } catch (error) {
      // The queue must reject an impossible prompt instead of retrying forever.
      if (error instanceof RangeError) fail();
      throw error;
    }
    const { execution, stats } = prepared;
    const expiry = [
      ...source.expiry,
      ...chosen.flatMap((m) => (m.expiresAt ? [Date.parse(m.expiresAt)] : [])),
    ];
    const usesMemory = chosen.length > 0 || source.inherited;
    const contextFence = {
      ...s,
      usesMemory,
      through: source.through,
      revision: usesMemory ? source.revision : 0,
      expiresAt: expiry.length ? Math.min(...expiry) : null,
    };
    await assertFresh(s, contextFence);
    return {
      settings: { ...settings, execution: { ...spec, history: execution.history } },
      input: resolvedInput,
      contextRevision: contextFence.revision,
      // A preceding turn may finish while this request waits. Its history
      // can change without a change in the user's selected personal notes.
      memoryBinding: recall ? digest([source.revision, chosen.map((m) => m.id)]) : null,
      contextFence,
      stats,
    };
  }
  return Object.freeze({
    listMemories,
    changeMemory,
    prepare,
    assertFresh,
    usesStore: (candidate) => candidate === store,
  });
}
