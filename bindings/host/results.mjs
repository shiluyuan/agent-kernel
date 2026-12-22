import { identity, key } from "./store-values.mjs";
import {
  dataSchema,
  encodeFile,
  lookupRun,
  readFile,
  saveFile,
} from "./results-data.mjs";
import { shareMethods, sharesSchema } from "./results-shares.mjs";
import { loadDeliveries, taskMethods, tasksSchema } from "./results-tasks.mjs";

export const resultsSchema = [...dataSchema, ...tasksSchema, ...sharesSchema];

async function versions(q, tokens) {
  const files = new Map(tokens.map((token) => [token, []]));
  if (!tokens.length) return files;
  const slots = tokens.map(() => "?").join(",");
  const rows = await q(
    `SELECT lease_key,resource_id,version,name,media_type,bytes
     FROM ak_host_v1_results WHERE lease_key IN (${slots}) AND shareable=1
     ORDER BY resource_id,version`,
    ...tokens,
  );
  for (const row of rows)
    files.get(row.lease_key).push({
      resourceId: row.resource_id,
      version: row.version,
      name: row.name,
      mediaType: row.media_type,
      bytes: Number(row.bytes),
    });
  return files;
}

export function createResults(tx, lockSession, dbClock) {
  return {
    results: {
      ...shareMethods(tx, lockSession, dbClock),
      ...taskMethods(tx, lockSession, dbClock),
      async summaries(target, runIds) {
        return tx(async (q) => {
          const runs = await loadDeliveries(q, target, runIds, dbClock);
          const files = await versions(
            q,
            runs.map((row) => row.token),
          );
          return runs.map(
            ({
              token,
              state: { runId, delivery, unconfirmedTools, unavailableResults },
            }) => ({
              runId,
              delivery,
              unconfirmedTools,
              unavailableResults,
              files: files.get(token),
            }),
          );
        }, true);
      },
      async listVersions(target, { runId }) {
        return tx(async (q) => {
          const run = await lookupRun(q, target, runId);
          return (await versions(q, [run.lease_key])).get(run.lease_key);
        }, true);
      },
      async publishResult(ref, source) {
        const lease = identity(ref);
        const file = encodeFile(source);
        return tx(async (q) => {
          await lockSession(q, lease);
          return {
            runId: lease.runId,
            ...(await saveFile(q, key(lease), file)),
          };
        });
      },
      async readResult(target, { runId, resourceId, version }) {
        return tx(async (q) => {
          const run = await lookupRun(q, target, runId);
          return {
            runId,
            ...(await readFile(
              q,
              run.lease_key,
              { resourceId, version },
              { includeBody: true },
            )),
          };
        }, true);
      },
    },
  };
}
