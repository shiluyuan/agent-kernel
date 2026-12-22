import {
  fail,
  id,
  identity,
  json,
  key,
  number,
  scope,
} from "./store-values.mjs";
import {
  coordinates,
  encodeFile,
  readFile,
  saveFile,
  unavailable,
} from "./results-data.mjs";
import { readAnswer } from "./workspace-store.mjs";

export const tasksSchema = [
  `CREATE TABLE IF NOT EXISTS ak_host_v1_result_tasks (
    lease_key TEXT NOT NULL, task_id TEXT NOT NULL, required INTEGER NOT NULL,
    deadline_at BIGINT NOT NULL, status TEXT NOT NULL,
    result_ref TEXT, input_id TEXT, input_seq BIGINT, answer_ref TEXT,
    PRIMARY KEY(lease_key,task_id))`,
];
const match = " WHERE lease_key=? AND task_id=?";

function taskInfo(row) {
  const late = Number(row.deadline_at) <= Number(row.current_ms);
  return {
    taskId: row.task_id,
    required: !!Number(row.required),
    deadline: Number(row.deadline_at),
    status: row.status === "pending" && late ? "timed_out" : row.status,
    ...(row.result_ref ? { result: JSON.parse(row.result_ref) } : {}),
    consumed: row.input_id !== null,
    ...(row.answer_ref ? { answer: JSON.parse(row.answer_ref) } : {}),
  };
}

function state(
  {
    run_id: runId,
    status,
    unknown_tool: unknown,
    unavailable: unavailableResult,
    answered: confirmedAnswer,
  },
  tasks,
) {
  const pending = tasks.filter((t) => t.required && !t.answer);
  const incomplete =
    pending.length > 0 || !!unknown || !!unavailableResult || !confirmedAnswer;
  const blocked =
    !!unavailableResult ||
    pending.some((t) =>
      ["failed", "cancelled", "timed_out"].includes(t.status),
    );
  // An external write with no receipt is never a reason to run the tool again.
  // canResume is a candidate for an authorized follow-up, not permission to start it.
  const canResume =
    !unknown &&
    !blocked &&
    !pending.some((t) => t.status === "pending") &&
    (status === "interrupted" ||
      (status === "succeeded" && pending.length > 0));
  let delivery;
  if (status === "running")
    delivery = blocked
      ? "partial"
      : unknown || pending.some((t) => !t.consumed)
        ? "waiting"
        : "ready";
  else
    delivery = status === "succeeded" && !incomplete ? "complete" : "partial";
  return {
    runId,
    status,
    delivery,
    canResume,
    tasks,
    unconfirmedTools: !!unknown,
    unavailableResults: !!unavailableResult,
  };
}

export async function checkDelivery(q, target, runId, dbClock) {
  return (await loadDeliveries(q, target, [runId], dbClock))[0].state;
}

// Keep the window's transfer proportional to task counts. SQL projects
// existence flags only. No tool payload or result body crosses this boundary.
export async function loadDeliveries(q, target, runIds, dbClock) {
  if (!Array.isArray(runIds) || runIds.length > 100) fail();
  if (!runIds.length) return [];
  const ids = runIds.map((value) => id(value, true));
  if (new Set(ids).size !== ids.length) fail("NOT_FOUND");
  const slots = ids.map(() => "?").join(",");
  const runs = await q(
    `SELECT r.run_id,r.lease_key,r.status,
    CASE WHEN t.version IS NOT NULL AND t.message_id IS NOT NULL AND TRIM(t.answer)<>'' THEN 1 ELSE 0 END AS answered,
    CASE WHEN EXISTS(SELECT 1 FROM ak_host_v1_tools x WHERE x.lease_key=r.lease_key AND x.status IN ('unknown','pending')) THEN 1 ELSE 0 END AS unknown_tool,
    CASE WHEN EXISTS(SELECT 1 FROM ak_host_v1_tools x WHERE x.lease_key=r.lease_key AND x.status='succeeded' AND x.result=?) THEN 1 ELSE 0 END AS unavailable
    FROM ak_host_v1_runs r LEFT JOIN ak_host_v1_turns t ON r.lease_key=t.lease_key
    WHERE r.owner_id=? AND r.session_id=? AND r.run_id IN (${slots})`,
    json(unavailable("succeeded")),
    ...scope(target),
    ...ids,
  );
  const byRun = new Map(runs.map((r) => [r.run_id, r]));
  if (runs.length !== ids.length || byRun.size !== ids.length)
    fail("NOT_FOUND");
  const tasks = new Map(runs.map((r) => [r.lease_key, []]));
  const rows = await q(
    `SELECT ${dbClock} AS current_ms, lease_key,task_id,required,deadline_at,status,result_ref,input_id,answer_ref
    FROM ak_host_v1_result_tasks WHERE lease_key IN (${slots}) ORDER BY task_id`,
    ...tasks.keys(),
  );
  for (const row of rows) tasks.get(row.lease_key).push(taskInfo(row));
  return ids.map((runId) => {
    const row = byRun.get(runId);
    return {
      token: row.lease_key,
      state: state(row, tasks.get(row.lease_key)),
    };
  });
}

export function taskMethods(tx, lockSession, dbClock) {
  const select =
    "SELECT *, " +
    dbClock +
    " AS current_ms FROM ak_host_v1_result_tasks" +
    match;
  function mutate(ref, taskId, active, work) {
    const lease = identity(ref);
    const ids = [key(lease), id(taskId)];
    return tx(async (q) => {
      const session = await lockSession(q, lease, active);
      const [row] = await q(select, ...ids);
      await work(q, ids, row, session, lease);
      return taskInfo((await q(select, ...ids))[0]);
    });
  }
  return {
    async registerTask(ref, { taskId, required, deadline }) {
      if (typeof required !== "boolean" || !number(deadline)) fail();
      return mutate(ref, taskId, true, async (q, ids, row) => {
        if (row) {
          if (
            Number(row.deadline_at) !== deadline ||
            Number(row.required) !== Number(required)
          )
            fail("CONFLICT");
          return;
        }
        const [clock] = await q("SELECT " + dbClock + " AS current_ms");
        if (deadline <= Number(clock.current_ms)) fail("EXPIRED");
        await q(
          `INSERT INTO ak_host_v1_result_tasks
           (lease_key,task_id,required,deadline_at,status) VALUES(?,?,?,?,'pending')`,
          ...ids,
          Number(required),
          deadline,
        );
      });
    },
    // A signed callback for a task registered before closure may persist its
    // outcome after closure. It cannot rewrite an answer or reopen a lease.
    async completeTask(ref, { taskId, status, result }) {
      if (
        !["succeeded", "failed", "cancelled"].includes(status) ||
        (status === "succeeded") !== (result !== undefined)
      )
        fail();
      const resultRef = result ? json(coordinates(result)) : null;
      if (status === "succeeded" && !resultRef) fail();
      const file =
        result && Object.hasOwn(result, "content") ? encodeFile(result) : null;
      return mutate(ref, taskId, false, async (q, ids, row) => {
        if (!row) fail("NOT_FOUND");
        if (
          row.status !== "pending" &&
          (row.status !== status || row.result_ref !== resultRef)
        )
          fail("CONFLICT");
        if (file) await saveFile(q, ids[0], file);
        if (resultRef) await readFile(q, ids[0], JSON.parse(resultRef));
        if (row.status === "pending")
          await q(
            "UPDATE ak_host_v1_result_tasks SET status=?,result_ref=?" + match,
            status,
            resultRef,
            ...ids,
          );
      });
    },
    async consumeTask(ref, { taskId, inputId, result }) {
      const refJson = json(coordinates(result));
      id(inputId);
      return mutate(ref, taskId, true, async (q, ids, row, session) => {
        if (!row) fail("NOT_FOUND");
        if (row.status !== "succeeded" || row.result_ref !== refJson)
          fail("CONFLICT");
        if (row.input_id !== null) {
          if (row.input_id !== inputId) fail("CONFLICT");
          return;
        }
        if (Number(row.deadline_at) <= Number(row.current_ms)) fail("EXPIRED");
        await q(
          "UPDATE ak_host_v1_result_tasks SET input_id=?,input_seq=?" + match,
          inputId,
          session.cursor_seq,
          ...ids,
        );
      });
    },
    async confirmTaskAnswer(ref, { taskId, messageId, version, result }) {
      const refJson = json(coordinates(result)),
        answer = { messageId: id(messageId, true), version: id(version) };
      return mutate(ref, taskId, false, async (q, ids, row, session, lease) => {
        if (!row) fail("NOT_FOUND");
        if (
          session.prior !== "succeeded" ||
          row.input_id === null ||
          row.result_ref !== refJson ||
          Number(version) <= Number(row.input_seq) ||
          (row.answer_ref && row.answer_ref !== json(answer))
        )
          fail("CONFLICT");
        await readAnswer(q, lease, { ...answer, runId: lease.runId });
        await q(
          "UPDATE ak_host_v1_result_tasks SET answer_ref=?" + match,
          json(answer),
          ...ids,
        );
      });
    },
    async delivery(target, { runId }) {
      return tx(
        (q) => checkDelivery(q, target, id(runId, true), dbClock),
        true,
      );
    },
  };
}
