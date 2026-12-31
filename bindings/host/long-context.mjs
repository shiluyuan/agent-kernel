import { decide, policy } from "./rust-policy.mjs";
// Bind private values after policy selection. Each caller supplies only its
// own history rows, never a persisted native provider handle.
export function prepareContext(create, scope, spec, notes, turns, limits) {
    const { workspaceRef, policyRef, agentRef, botRef } = spec;
    const context = create({ ...scope, workspaceRef, policyRef, agentRef, botRef });
    for (const { id, content } of notes)
        context.remember(id, content);
    for (const row of turns)
        context.append(row);
    return context.prepare(spec, { ...limits, memoryKeys: notes.map(m => m.id) });
}
// Extractive summary. Only quote user-authored requests. Saved memory is
// independent, so deleting a memory never re-injects its stored value here.
export function excerpts({ turns, maxBytes }) {
    const rules = policy();
    const selected = [];
    let used = 0;
    for (let rank = 0;; rank++) {
        const i = rules.context_excerpt_index(turns.length, rank);
        if (i < 0)
            break;
        const available = rules.context_excerpt_bytes(maxBytes, used, selected.length);
        if (!available)
            break;
        let line = "", bytes = 0;
        for (const c of turns[i].user) {
            const cost = Buffer.byteLength(JSON.stringify(c)) - 2;
            if (bytes + cost > available)
                break;
            line += c;
            bytes += cost;
        }
        if (!line.trim())
            continue;
        used += bytes;
        selected.push({ i, line });
    }
    if (!selected.length)
        throw new RangeError("Summary budget cannot fit an excerpt");
    return selected
        .sort((a, b) => a.i - b.i)
        .map(({ line }) => line)
        .join("\n");
}
export function fitTokens(prepared, budget, skipped) {
    const { execution, stats } = prepared;
    stats.omittedTurns += skipped;
    if (!budget)
        return prepared;
    const { limit, reserve = 0, count } = budget;
    const allowance = [limit, reserve].every(Number.isSafeInteger) && limit > 0 && reserve >= 0 &&
        policy().context_token_allowance(limit, reserve);
    if (!allowance || typeof count !== "function")
        throw RangeError("Invalid context token budget");
    for (;;) {
        const used = count(structuredClone(execution));
        if (!Number.isSafeInteger(used) || used < 0)
            throw new RangeError("Invalid token count");
        const { keptTurns, summarizedTurns, omittedTurns } = stats;
        const plan = decide("workspace", "tokenStep", { allowance, used, keptTurns, summarizedTurns, omittedTurns });
        if (!plan) {
            stats.inputTokens = used;
            stats.reservedTokens = reserve;
            stats.messages = execution.history.length;
            stats.bytes = Buffer.byteLength(JSON.stringify(execution.history));
            return prepared;
        }
        if (plan.error)
            throw RangeError(plan.error);
        execution.history.splice(stats.memories + Number(plan.stats.summarizedTurns > 0), plan.remove);
        Object.assign(stats, plan.stats);
    }
}
//# sourceMappingURL=long-context.mjs.map