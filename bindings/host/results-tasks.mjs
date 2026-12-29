import { fail, id, identity, json, key, number, scope } from "./store-values.mjs";
import { queries } from "./store-sql.mjs";
import {
  coordinates, deliveryPlan, encodeFile, readFile, saveFile, unavailable,
} from "./results-data.mjs";
import { readAnswer } from "./workspace-store.mjs";

const late = row => Number(row.deadline_at) <= Number(row.current_ms);
function taskInfo(row) {
  return {
    taskId: row.task_id,
    required: !!Number(row.required),
    deadline: Number(row.deadline_at),
    status: row.status === "pending" && late(row) ? "timed_out" : row.status,
    ...(row.result_ref ? { result: JSON.parse(row.result_ref) } : {}),
    consumed: row.input_id !== null,
    ...(row.answer_ref ? { answer: JSON.parse(row.answer_ref) } : {}),
  };
}

function state(row, tasks) {
  const { run_id: runId, status, unknown_tool, unavailable, answered } = row;
  const outcome = deliveryPlan("state", {
    status, unknown: !!unknown_tool, unavailable: !!unavailable, answered: !!answered,
    tasks: tasks.map(({ required, status, consumed, answer }) =>
      ({ required, status, consumed, answered: !!answer })),
  });
  return {
    runId, status, ...outcome, tasks,
    unconfirmedTools: !!unknown_tool,
    unavailableResults: !!unavailable,
  };
}

export async function checkDelivery(q, target, runId) {
  return (await loadDeliveries(q, target, [runId]))[0].state;
}

// SQL returns existence flags only. The result body remains in storage.
export async function loadDeliveries(q, target, runIds) {
  if (!Array.isArray(runIds) || runIds.length > 100) fail();
  if (!runIds.length) return [];
  const ids = runIds.map(value => id(value, true));
  if (new Set(ids).size !== ids.length) fail("NOT_FOUND");
  const db = q.all ? q : queries(q);
  const runs = await db.all("results.runs", json(unavailable("succeeded")), ...scope(target), ...ids);
  const byRun = new Map(runs.map(row => [row.run_id, row]));
  if (runs.length !== ids.length || byRun.size !== ids.length) fail("NOT_FOUND");
  const tasks = new Map(runs.map(row => [row.lease_key, []]));
  for (const row of await db.all("results.tasks", ...tasks.keys()))
    tasks.get(row.lease_key).push(taskInfo(row));
  return ids.map(runId => {
    const row = byRun.get(runId);
    return { token: row.lease_key, state: state(row, tasks.get(row.lease_key)) };
  });
}

export function taskMethods(tx, lockSession) {
  // All four commands have the same lock, snapshot, mutation and readback
  // boundary. Only the Rust state machine can authorize a write.
  function mutate(ref, taskId, command, input) {
    const lease = identity(ref);
    const ids = [key(lease), id(taskId)];
    const { required, deadline, status, resultRef, file, inputId, answer } = input;
    return tx(async q => {
      const session = await lockSession(q, lease, command === "register" || command === "consume");
      const row = await q.one("task.read", ...ids);
      const clock = !row && command === "register" && await q.one("results.now");
      const plan = deliveryPlan("task", {
        command,
        exists: !!row,
        pending: row?.status === "pending",
        succeeded: row?.status === "succeeded",
        consumed: row?.input_id != null,
        late: row ? late(row) : !!clock && deadline <= Number(clock.current_ms),
        sameRegistration: Number(row?.deadline_at) === deadline && !!Number(row.required) === required,
        sameStatus: row?.status === status,
        sameResult: row?.result_ref === resultRef,
        sameInput: row?.input_id === inputId,
        sameAnswer: !row?.answer_ref || (!!answer && row.answer_ref === json(answer)),
        afterInput: Number(answer?.version) > Number(row?.input_seq),
        runSucceeded: session.prior === "succeeded",
      });
      // Validate immutable bytes even when a signed callback is replayed.
      if (file) await saveFile(q, ids[0], file);
      if (command === "complete" && resultRef) await readFile(q, ids[0], JSON.parse(resultRef));
      if (answer) await readAnswer(q, lease, { ...answer, runId: lease.runId });
      if (plan.write) {
        const args = {
          register: () => [...ids, +required, deadline],
          complete: () => [status, resultRef, ...ids],
          consume: () => [inputId, session.cursor_seq, ...ids],
          confirm: () => [json(answer), ...ids],
        };
        await q.run(plan.write, ...args[command]());
      }
      return taskInfo(await q.one("task.read", ...ids));
    });
  }
  return {
    async registerTask(ref, { taskId, required, deadline }) {
      if (typeof required !== "boolean" || !number(deadline)) fail();
      return mutate(ref, taskId, "register", { required, deadline });
    },
    async completeTask(ref, { taskId, status, result }) {
      const tag = typeof status === "string" && /^[a-z]{1,16}$/.test(status) ? status : null;
      deliveryPlan("completion", [tag, result !== undefined]);
      const resultRef = result === undefined ? null : json(coordinates(result));
      const file = result && Object.hasOwn(result, "content") ? encodeFile(result) : null;
      return mutate(ref, taskId, "complete", { status, resultRef, file });
    },
    async consumeTask(ref, { taskId, inputId, result }) {
      const resultRef = json(coordinates(result));
      return mutate(ref, taskId, "consume", { resultRef, inputId: id(inputId) });
    },
    async confirmTaskAnswer(ref, { taskId, messageId, version, result }) {
      const resultRef = json(coordinates(result));
      const answer = { messageId: id(messageId, true), version: id(version) };
      return mutate(ref, taskId, "confirm", { resultRef, answer });
    },
    async delivery(target, { runId }) {
      return tx(q => checkDelivery(q, target, id(runId, true)), true);
    },
  };
}
