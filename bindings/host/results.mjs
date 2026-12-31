import { identity, key } from "./storage/store-values.mjs";
import { encodeFile, grouped, lookupRun, readFile, saveFile } from "./results-data.mjs";
import { shareMethods } from "./results-shares.mjs";
import { loadDeliveries, taskMethods } from "./results-tasks.mjs";
export function createResults(tx, lockSession) {
    function read({ ownerId, sessionId }, runId, visit) {
        const target = { ownerId, sessionId };
        return tx(async (q) => visit(q, (await lookupRun(q, target, runId)).lease_key, target), true);
    }
    return {
        ...shareMethods(tx, lockSession, read),
        ...taskMethods(tx, lockSession),
        async summaries(target, runIds) {
            return tx(async (q) => {
                const runs = await loadDeliveries(q, target, runIds);
                const files = await grouped(q, "results.versions", runs.map(row => row.token));
                return runs.map(({ token, state: { runId, delivery, unconfirmedTools, unavailableResults } }) => ({
                    runId, delivery, unconfirmedTools, unavailableResults, files: files.get(token),
                }));
            }, true);
        },
        async listVersions(target, { runId }) {
            return read(target, runId, async (q, token) => (await grouped(q, "results.versions", [token])).get(token));
        },
        async publishResult(ref, source) {
            const lease = identity(ref);
            const file = encodeFile(source);
            return tx(async (q) => {
                await lockSession(q, lease);
                return { runId: lease.runId, ...await saveFile(q, key(lease), file) };
            });
        },
        async readResult(target, { runId, resourceId, version }) {
            return read(target, runId, async (q, token) => ({
                runId, ...await readFile(q, token, { resourceId, version }, { includeBody: true }),
            }));
        },
    };
}
//# sourceMappingURL=results.mjs.map