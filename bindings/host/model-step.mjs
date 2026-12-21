import { TurnConflict } from "./agent-turns.mjs";

export function classifyModelFailure(error, attempt = 1, now = Date.now()) {
  const code = error?.status;
  const status =
    Number.isInteger(code) && code >= 400 && code <= 599 ? code : null;
  const kind =
    status === 429
      ? "limited"
      : [502, 503, 504, 500].includes(status)
        ? "unavailable"
        : !status || status === 408
          ? "uncertain"
          : "blocked";
  const raw = String(error?.retryAfter ?? "").trim();
  const until = /^\d+$/.test(raw) ? now + Number(raw) * 1000 : Date.parse(raw);
  const backoff = Math.min(60000, 1000 * 2 ** Math.max(0, attempt - 1));
  return {
    kind,
    status,
    retryAt:
      kind === "blocked"
        ? null
        : Math.max(now + backoff, Number.isFinite(until) ? until : 0),
  };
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
    leaseMs < 1 ||
    !Number.isSafeInteger(maxAttempts) ||
    maxAttempts < 1 ||
    maxAttempts > 100
  )
    throw TypeError("Invalid step options");
  const s = structuredClone(scope),
    key = "model:" + name;
  function status() {
    const { revision, value } = store.checkpoint(s, key);
    const state = value ?? {
      kind: "ready",
      attempt: 0,
      retryAt: null,
      status: null,
    };
    const abandoned = state.kind === "running" && now() >= state.retryAt;
    const kind = abandoned ? "uncertain" : state.kind;
    return {
      ...state,
      kind,
      revision,
      retryable:
        state.attempt < maxAttempts &&
        ["limited", "unavailable", "uncertain"].includes(kind),
    };
  }
  function complete(revision, attempt, result, commit) {
    store.commitCheckpoint(s, key, revision, () => {
      const out = commit(result);
      if (out?.then) throw TypeError("Synchronous commit required");
      return { kind: "succeeded", attempt, status: null, retryAt: null };
    });
    return status();
  }
  async function run({ revision, confirmUncertain = false, invoke, commit }) {
    const head = status();
    if (
      head.revision !== revision ||
      !(head.kind === "ready" || head.retryable) ||
      (head.kind === "uncertain" && confirmUncertain !== true) ||
      head.retryAt > now()
    )
      throw new TurnConflict("Model step unavailable");
    if (
      typeof invoke !== "function" ||
      typeof commit !== "function" ||
      commit.constructor.name === "AsyncFunction"
    )
      throw TypeError("Invalid handlers");
    const attempt = head.attempt + 1;
    const ticket = store.commitCheckpoint(s, key, revision, () => ({
      kind: "running",
      attempt,
      status: null,
      retryAt: now() + leaseMs,
    }));
    let result;
    try {
      result = await invoke();
    } catch (error) {
      const failure = classifyModelFailure(error, attempt, now());
      store.commitCheckpoint(s, key, ticket.revision, () => ({
        ...failure,
        attempt,
      }));
      return status();
    }
    // A late response cannot replace the winning retry or receipt.
    return complete(ticket.revision, attempt, result, commit);
  }
  async function reconcile({ revision, lookup, commit }) {
    const head = status();
    if (
      head.revision !== revision ||
      !["uncertain", "running", "unavailable"].includes(head.kind)
    )
      throw new TurnConflict("No unresolved model attempt");
    const result = await lookup({ name, attempt: head.attempt });
    return result == null
      ? status()
      : complete(revision, head.attempt, result, commit);
  }
  return { status, run, reconcile };
}
