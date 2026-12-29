import { identity, key } from "./store-values.mjs";
import { encodeFile, lookupRun, metadata, readFile, saveFile } from "./results-data.mjs";
import { shareMethods } from "./results-shares.mjs";
import { loadDeliveries, taskMethods } from "./results-tasks.mjs";

async function versions(q, tokens) {
  const files = new Map(tokens.map(token => [token, []]));
  if (tokens.length) {
    for (const row of await q.all("results.versions", ...tokens))
      files.get(row.lease_key).push(metadata(row));
  }
  return files;
}

export function createResults(tx, lockSession) {
  const results = {
    ...shareMethods(tx, lockSession),
    ...taskMethods(tx, lockSession),
    async summaries(target, runIds) {
      return tx(async q => {
        const runs = await loadDeliveries(q, target, runIds);
        const files = await versions(q, runs.map(row => row.token));
        return runs.map(({ token, state }) => {
          const { runId, delivery, unconfirmedTools, unavailableResults } = state;
          return { runId, delivery, unconfirmedTools, unavailableResults, files: files.get(token) };
        });
      }, true);
    },
    async listVersions(target, { runId }) {
      return tx(async q => {
        const { lease_key } = await lookupRun(q, target, runId);
        return (await versions(q, [lease_key])).get(lease_key);
      }, true);
    },
    async publishResult(ref, source) {
      const lease = identity(ref);
      const file = encodeFile(source);
      return tx(async q => {
        await lockSession(q, lease);
        return { runId: lease.runId, ...await saveFile(q, key(lease), file) };
      });
    },
    async readResult(target, { runId, resourceId, version }) {
      return tx(async q => {
        const { lease_key } = await lookupRun(q, target, runId);
        const file = await readFile(q, lease_key, { resourceId, version }, { includeBody: true });
        return { runId, ...file };
      }, true);
    },
  };
  return { results };
}
