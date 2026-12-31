// Bind the existing Node context builder to the authorized SQL workspace.
// Model history stays server-side and never becomes a posted user message.
import { recallRanker, skipSavedMemories } from "./recall.mjs";
import { decide } from "./rust-policy.mjs";
import { prepareContext, excerpts, fitTokens } from "./long-context.mjs";
import { accessPolicy } from "./workspace-validation.mjs";
import { digest, fail, id } from "./storage/store-values.mjs";
function principal(scope, session = false) {
    const s = { ownerId: id(scope.ownerId), actorId: id(scope.actorId) };
    if (session) {
        s.sessionId = id(scope.sessionId);
        const visible = scope.visibleSessionIds;
        if (visible !== undefined && (!Array.isArray(visible) || !visible.includes(s.sessionId)))
            fail("DENIED");
    }
    return s;
}
// The kernel sees encoded costs only. It may omit a note but never truncate it.
function selectNotes(source, query, limit, maxBytes, maxMessages) {
    if (!limit || !source.items.length)
        return [];
    const ranker = recallRanker(query, limit, { now: source.now });
    ranker.add(source.items);
    const rows = ranker.finish().memories.reverse();
    const costs = rows.map(row => Buffer.byteLength(JSON.stringify({
        role: "user", content: "Saved context " + JSON.stringify(row.id) + "\n" + row.content,
    })) + 1);
    return decide("workspace", "notes", [maxBytes, maxMessages, costs]).map(i => rows[i]);
}
export function createWorkspaceContext({ store, createSessionContext, authorize, maxBytes = 64 * 1024, maxMessages = 40, summaryBytes, memoryLimit = 8, tokenBudget, summarize = excerpts, }) {
    if (!store?.memories || [createSessionContext, authorize, summarize].some(f => typeof f !== "function"))
        throw TypeError("Workspace context dependencies");
    const limits = { maxBytes, maxMessages, summaryBytes, memoryLimit };
    if (!Object.values(limits).every(n => n === undefined || Number.isSafeInteger(n)))
        throw RangeError("Context budget");
    summaryBytes = decide("workspace", "budget", limits);
    if (!summaryBytes)
        throw RangeError("Context budget");
    const { memories } = store;
    const { permits, guard } = accessPolicy(authorize);
    async function access(scope, change, p) {
        const s = principal(scope), request = structuredClone(p);
        await guard(s, "listMemories");
        if (change)
            await guard(s, "changeMemory", request);
        const result = await (change ? memories.change(s, request) : memories.list(s));
        await guard(s, "listMemories");
        return result;
    }
    async function assertFresh(scope, contextFence) {
        const s = principal(scope, true);
        await guard(s, "readTurnWindow");
        if (contextFence?.usesMemory)
            await guard(s, "recallMemories");
        await memories.check(s, contextFence);
    }
    async function prepare(scope, request, settings, historyOverride, resolvedInput = request.text) {
        const s = principal(scope, true), p = structuredClone(request);
        if (s.sessionId !== p.sessionId)
            fail("DENIED");
        if (p.useMemory !== undefined && typeof p.useMemory !== "boolean")
            fail();
        if (typeof p.text !== "string" || typeof resolvedInput !== "string" || !resolvedInput.trim())
            fail();
        const spec = structuredClone(settings.execution);
        // Native history may reintroduce text that has since been withdrawn.
        if (settings.resume || spec.history !== undefined || spec.nativeSessionId !== undefined ||
            spec.contextPlan !== undefined)
            fail("CONFLICT");
        const override = historyOverride !== undefined;
        if (override && (!Array.isArray(historyOverride) || historyOverride.length > 96))
            fail();
        const prior = override ? structuredClone(historyOverride) : undefined;
        await guard(s, "readTurnWindow");
        const recall = !!memoryLimit && !override && p.useMemory !== false &&
            !skipSavedMemories(p.text) && await permits(s, "recallMemories");
        const source = await memories.contextRows(s, { memory: recall, history: !override });
        const chosen = selectNotes(source, p.text, memoryLimit, maxBytes, maxMessages);
        const rows = (prior ?? source.rows).map(row => ({
            id: row.runId, user: row.question, assistant: row.answer,
        }));
        const prepared = await prepareContext(createSessionContext, { tenantId: s.ownerId, subjectId: s.actorId, sessionId: s.sessionId }, { ...spec, sessionId: s.sessionId, input: resolvedInput }, chosen, rows, { maxMessages, maxBytes, summaryBytes, summarize });
        try {
            fitTokens(prepared, tokenBudget, source.skipped);
        }
        catch (error) {
            // The queue must reject an impossible prompt instead of retrying forever.
            if (error instanceof RangeError)
                fail();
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
            memoryBinding: recall ? digest([source.revision, chosen.map(m => m.id)]) : null,
            contextFence,
            stats,
        };
    }
    return Object.freeze({
        listMemories: scope => access(scope, false),
        changeMemory: (scope, p) => access(scope, true, p),
        prepare,
        assertFresh,
        usesStore: (candidate) => candidate === store,
    });
}
//# sourceMappingURL=workspace-context.mjs.map