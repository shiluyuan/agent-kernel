import { Buffer } from "node:buffer";
import { checked } from "./runtime-connection.mjs";
import { historyText as text } from "./history-text.mjs";
import { historyLimits } from "./protocol.generated.mjs";
import { interruptible } from "./host-callback.mjs";
import { openContextStore } from "./context-store.mjs";
const contexts = new WeakMap();
const size = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");
const entries = memories => Array.from(memories, ([key, text]) => ({ key, text }));
const title = "Earlier conversation summary\n";
const saved = (key, text) => note("Saved context " + JSON.stringify(key) + "\n" + text);
const id = (v) => text(v, "context identity", historyLimits.agentChars);
const bindings = ["sessionId", "workspaceRef", "policyRef", "botRef", "agentRef"];
function scopeOf(scope) {
    const result = { tenantId: id(scope.tenantId), subjectId: id(scope.subjectId) };
    for (const key of bindings)
        if (scope[key] !== undefined || (key !== "botRef" && key !== "agentRef"))
            result[key] = id(scope[key]);
    return result;
}
function note(content) {
    return { role: "user", content: text(content, "context note") };
}
function messages(t) {
    const assistant = { role: "assistant", content: t.assistant };
    if (t.agentId !== undefined)
        assistant.agentId = t.agentId;
    return [{ role: "user", content: t.user }, assistant];
}
function validateSummary(value, maxBytes) {
    text(value, "summary");
    if (size(value) > maxBytes)
        throw new RangeError("Summary exceeds history budget");
    note(title + value);
    return value;
}
function normalizeTurn(turn) {
    return Object.freeze({
        id: id(turn.id),
        user: text(turn.user, "user message"),
        assistant: text(turn.assistant, "assistant message"),
        ...(turn.agentId !== undefined && { agentId: id(turn.agentId) }),
    });
}
/** History and memory are committed host data, never native session credentials. */
export function createSessionContext(identity, snapshot) {
    const scope = Object.freeze(scopeOf(identity));
    const turns = new Map(), ordered = [], memories = new Map();
    let version = 0;
    function append(turn) {
        const value = normalizeTurn(turn);
        const index = turns.get(value.id);
        if (index !== undefined) {
            if (JSON.stringify(value) !== JSON.stringify(ordered[index]))
                throw Error("Turn identity conflict");
            return false;
        }
        turns.set(value.id, ordered.length);
        ordered.push(value);
        version++;
        return true;
    }
    function remember(key, value) {
        id(key);
        text(value, "memory");
        saved(key, value);
        memories.set(key, value);
        version++;
    }
    if (snapshot !== undefined) {
        if (snapshot?.version !== 1 ||
            !Array.isArray(snapshot.turns) ||
            !Array.isArray(snapshot.memories) ||
            JSON.stringify(scopeOf(snapshot.scope)) !== JSON.stringify(scope))
            throw Error("Invalid context snapshot or scope");
        for (const turn of snapshot.turns)
            if (!append(turn))
                throw Error("Duplicate turn in context snapshot");
        for (const { key, text: value } of snapshot.memories) {
            if (memories.has(key))
                throw Error("Duplicate memory in context snapshot");
            remember(key, value);
        }
    }
    function fork(sessionId, { throughTurnId, copyMemory = false } = {}) {
        if (id(sessionId) === scope.sessionId)
            throw Error("Branch needs a new session");
        if (throughTurnId != null && !turns.has(throughTurnId))
            throw Error("Unknown branch point");
        const branch = { ...scope, sessionId };
        const end = throughTurnId === null ? 0 : throughTurnId === undefined
            ? ordered.length : turns.get(throughTurnId) + 1;
        return createSessionContext(branch, {
            version: 1, scope: branch, turns: ordered.slice(0, end),
            memories: copyMemory === true ? entries(memories) : [],
        });
    }
    async function prepareWindow(spec, options = {}, offset = 0, summarizePrefix) {
        const { maxBytes = historyLimits.maxBytes, maxMessages = historyLimits.maxMessages, memoryKeys = [], summarize, signal } = options;
        signal?.throwIfAborted();
        const execution = structuredClone(spec);
        const count = Array.isArray(memoryKeys) ? memoryKeys.length : null;
        const input = checked("contextInput", {
            inScope: bindings.every(key => execution[key] === scope[key]),
            fresh: ["nativeSessionId", "history", "contextPlan"].every(key => execution[key] === undefined),
            bytes: Number.isSafeInteger(maxBytes) ? maxBytes : null,
            messages: Number.isSafeInteger(maxMessages) ? maxMessages : null,
            memories: Number.isSafeInteger(count) ? count : null,
        }, Error);
        // Only inspect a bounded selection after the execution scope is authorized.
        const keys = Array.from({ length: count }, (_, i) => Object.getOwnPropertyDescriptor(memoryKeys, i)?.value);
        if (new Set(keys).size !== keys.length)
            throw Error("Invalid memory selection");
        const { summaryBytes = input.summaryBytes } = options;
        const notes = keys.map(key => {
            if (!memories.has(id(key)))
                throw Error("Unknown memory key");
            return saved(key, memories.get(key));
        });
        const pairs = [];
        // Bound serialization even with a multi-year history of oversized turns.
        let remaining = maxBytes;
        for (let i = ordered.length; i && remaining > 0 && pairs.length < input.tail;) {
            const cost = size(messages(ordered[--i]));
            pairs.push(cost);
            remaining -= cost - 1;
        }
        const stats = checked("window", {
            maxBytes, maxMessages, pairs, prior: offset + ordered.length,
            noteBytes: size(notes), memories: notes.length, titleBytes: size(note(title)),
            summarize: summarizePrefix ? true : summarize === undefined ? null : typeof summarize === "function",
            summaryBytes: Number.isSafeInteger(summaryBytes) && summaryBytes >= 0 ? summaryBytes : null,
        });
        const start = ordered.length - stats.keptTurns;
        if (stats.summarizedTurns) {
            const current = version;
            const value = await interruptible(signal, () => summarizePrefix
                ? summarizePrefix(stats.summarizedTurns, summaryBytes, signal)
                : summarize({ turns: ordered.slice(0, start), maxBytes: summaryBytes, signal }));
            signal?.throwIfAborted();
            if (version !== current)
                throw Error("Context changed while summarizing");
            notes.push(note(title + validateSummary(value, summaryBytes)));
        }
        execution.history = notes.concat(ordered.slice(start).flatMap(messages));
        return { execution, stats: { bytes: size(execution.history), ...stats } };
    }
    const context = Object.freeze({
        scope,
        append,
        remember,
        fork,
        prepare: (spec, options) => prepareWindow(spec, options),
        forget(key) {
            if (!memories.delete(id(key)))
                return false;
            version++;
            return true;
        },
        snapshot() {
            return {
                version: 1,
                scope: { ...scope },
                turns: ordered.map((t) => ({ ...t })),
                memories: entries(memories),
            };
        },
    });
    contexts.set(context, { ordered, memories, prepareWindow });
    return context;
}
// Synchronous prepared statements allow the host to include a context write
// in the same SQLite transaction as its execution ledger and final reply.
export function createContextStore(db) {
    return openContextStore(db, {
        contexts, createSessionContext, scopeOf, id, validateSummary, normalizeTurn, entries,
    });
}
//# sourceMappingURL=context.mjs.map