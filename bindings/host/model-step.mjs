import { TurnConflict } from "./agent-turns.mjs";
import { failureFacts } from "./receipt-policy.mjs";
import { decide } from "./rust-policy.mjs";

export function classifyModelFailure(error, attempt = 1, now = Date.now()) {
  return decide("recovery", "failure", { ...failureFacts(error), attempt, now });
}

// One stable name per logical model call. Do not run tools inside invoke.
export function modelStep(
  store,
  scope,
  name,
  { now = Date.now, leaseMs = 90000, maxAttempts = 4 } = {},
) {
  if (
    typeof name !== "string" ||
    !name.trim() ||
    !Number.isSafeInteger(leaseMs) ||
    !Number.isSafeInteger(maxAttempts) ||
    !decide("recovery", "modelOptions", { leaseMs, maxAttempts })
  )
    throw TypeError("Invalid step options");
  const s = structuredClone(scope),
    key = "model:" + name;

  function inspect(expected, confirmed = false) {
    const { revision, value } = store.checkpoint(s, key);
    // Project the checkpoint, never the scope, call input or provider response.
    const state =
      value == null
        ? null
        : {
            kind: value.kind,
            attempt: value.attempt,
            status: value.status,
            retryAt: value.retryAt,
          };
    const view = decide("recovery", "model", {
      state,
      leaseMs,
      maxAttempts,
      now: now(),
      current: revision === expected,
      confirmed: confirmed === true,
    });
    view.state.revision = revision;
    return view;
  }
  const status = () => inspect().state;
  function complete(revision, attempt, result, commit) {
    store.commitCheckpoint(s, key, revision, () => {
      const out = commit(result);
      if (out?.then) throw TypeError("Synchronous commit required");
      return { kind: "succeeded", attempt, status: null, retryAt: null };
    });
    return status();
  }
  async function run({ revision, confirmUncertain = false, invoke, commit }) {
    const { ticket } = inspect(revision, confirmUncertain);
    if (!ticket) throw new TurnConflict("Model step unavailable");
    if (
      typeof invoke !== "function" ||
      typeof commit !== "function" ||
      commit.constructor.name === "AsyncFunction"
    )
      throw TypeError("Invalid handlers");
    const { attempt } = ticket;
    const reserved = store.commitCheckpoint(s, key, revision, () => ticket);
    let result;
    try {
      result = await invoke();
    } catch (error) {
      const failure = classifyModelFailure(error, attempt, now());
      store.commitCheckpoint(s, key, reserved.revision, () => ({ ...failure, attempt }));
      return status();
    }
    // A late response cannot replace the winning retry or receipt.
    return complete(reserved.revision, attempt, result, commit);
  }
  async function reconcile({ revision, lookup, commit }) {
    const view = inspect(revision);
    if (!view.reconcile) throw new TurnConflict("No unresolved model attempt");
    const { attempt } = view.state;
    const result = await lookup({ name, attempt });
    return result == null ? status() : complete(revision, attempt, result, commit);
  }
  return { status, run, reconcile };
}
