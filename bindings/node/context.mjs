import { Buffer } from "node:buffer";

const MAX_BYTES = 256 * 1024;
const MAX_MESSAGES = 128;
const MAX_CHARS = 65536;
const contexts = new WeakSet();
const size = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");

function limit(n, min, max, field) {
  if (!Number.isSafeInteger(n) || n < min || n > max)
    throw new RangeError("Invalid " + field);
  return n;
}
function text(value, field, max = MAX_CHARS) {
  if (
    typeof value !== "string" ||
    value.length > max * 2 ||
    !value.trim() ||
    !value.isWellFormed() ||
    (value.length > max && [...value].length > max)
  )
    throw new TypeError("Invalid " + field);
  return value;
}
const id = (v) => text(v, "context identity", 512);

function scopeOf(s) {
  return {
    tenantId: id(s.tenantId),
    subjectId: id(s.subjectId),
    sessionId: id(s.sessionId),
    workspaceRef: id(s.workspaceRef),
    policyRef: id(s.policyRef),
    ...(s.botRef !== undefined && { botRef: id(s.botRef) }),
    ...(s.agentRef !== undefined && { agentRef: id(s.agentRef) }),
  };
}

function note(content) {
  return { role: "user", content: text(content, "context note") };
}

function messages(t) {
  const assistant = { role: "assistant", content: t.assistant };
  if (t.agentId !== undefined) assistant.agentId = t.agentId;
  return [{ role: "user", content: t.user }, assistant];
}

// Keep a contiguous suffix. Each message after the first costs one comma.
// The JSON array brackets count even when the result is empty.
function select(turns, notes, budget, count) {
  let bytes = size(notes);
  if (bytes > budget || notes.length > count)
    throw new RangeError("Selected context exceeds history budget");
  const groups = [];
  let start = turns.length;
  while (start && notes.length + groups.length * 2 + 2 <= count) {
    const pair = messages(turns[start - 1]);
    const next = bytes + size(pair) - 2 + Number(bytes > 2);
    if (next > budget) break;
    groups.push(pair);
    bytes = next;
    start--;
  }
  return { start, history: [...notes, ...groups.reverse().flat()] };
}

async function compress(fn, turns, maxBytes, signal) {
  signal?.throwIfAborted();
  let stop;
  const abort = new Promise((_, reject) => {
    stop = () => reject(signal.reason);
    signal?.addEventListener("abort", stop, { once: true });
  });
  try {
    const pending = Promise.resolve().then(() => {
      signal?.throwIfAborted();
      return fn({ turns, maxBytes, signal });
    });
    const value = await Promise.race([pending, abort]);
    signal?.throwIfAborted();
    text(value, "summary");
    if (size(value) > maxBytes)
      throw new RangeError("Summary exceeds history budget");
    return note("Earlier conversation summary\n" + value);
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

/** History and memory are committed host data, never native session credentials. */
export function createSessionContext(identity, snapshot) {
  const scope = Object.freeze(scopeOf(identity));
  const turns = new Map(),
    ordered = [],
    memories = new Map();
  let version = 0;
  function append(turn) {
    const value = Object.freeze({
      id: id(turn.id),
      user: text(turn.user, "user message"),
      assistant: text(turn.assistant, "assistant message"),
      ...(turn.agentId !== undefined && { agentId: id(turn.agentId) }),
    });
    const old = turns.get(value.id);
    if (old) {
      if (JSON.stringify(value) !== JSON.stringify(old))
        throw Error("Turn identity conflict");
      return false;
    }
    turns.set(value.id, value);
    ordered.push(value);
    version++;
    return true;
  }
  function remember(key, value) {
    id(key);
    text(value, "memory");
    note("Saved context " + JSON.stringify(key) + "\n" + value);
    memories.set(key, value);
    version++;
  }
  if (snapshot !== undefined) {
    if (
      snapshot?.version !== 1 ||
      !Array.isArray(snapshot.turns) ||
      !Array.isArray(snapshot.memories) ||
      JSON.stringify(scopeOf(snapshot.scope)) !== JSON.stringify(scope)
    )
      throw Error("Invalid context snapshot or scope");
    for (const turn of snapshot.turns)
      if (!append(turn)) throw Error("Duplicate turn in context snapshot");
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
    const branch = createSessionContext({ ...scope, sessionId });
    if (throughTurnId !== null)
      for (const turn of turns.values()) {
        branch.append(turn);
        if (turn.id === throughTurnId) break;
      }
    if (copyMemory === true)
      for (const [key, value] of memories) branch.remember(key, value);
    return branch;
  }

  async function prepare(spec, options = {}) {
    const {
      maxBytes = MAX_BYTES,
      maxMessages = MAX_MESSAGES,
      memoryKeys = [],
      summarize,
      summaryBytes = Math.min(4096, Math.floor(maxBytes / 4)),
      signal,
    } = options;
    signal?.throwIfAborted();
    const execution = structuredClone(spec);
    if (
      ["sessionId", "workspaceRef", "policyRef", "botRef", "agentRef"].some(
        (k) => execution[k] !== scope[k],
      )
    )
      throw Error("Execution outside context scope");
    if (
      execution.nativeSessionId !== undefined ||
      execution.history !== undefined
    )
      throw Error(
        "Context requires a fresh execution without supplied history",
      );
    limit(maxBytes, 2, MAX_BYTES, "maxBytes");
    limit(maxMessages, 0, MAX_MESSAGES, "maxMessages");
    if (
      !Array.isArray(memoryKeys) ||
      memoryKeys.length > maxMessages ||
      new Set(memoryKeys).size !== memoryKeys.length
    )
      throw Error("Invalid memory selection");
    const notes = memoryKeys.map((key) => {
      if (!memories.has(id(key))) throw Error("Unknown memory key");
      return note(
        "Saved context " + JSON.stringify(key) + "\n" + memories.get(key),
      );
    });
    const prior = ordered;
    let page = select(prior, notes, maxBytes, maxMessages);
    let summarizedTurns = 0;
    if (summarize !== undefined && page.start > 0) {
      if (typeof summarize !== "function")
        throw new TypeError("Invalid summarizer");
      limit(summaryBytes, 3, maxBytes, "summaryBytes");
      // Reserve exactly one user-level note. Count JSON string escaping.
      const reserved = [...notes, note("Earlier conversation summary\n")];
      page = select(
        prior,
        reserved,
        maxBytes - (summaryBytes - 2),
        maxMessages,
      );
      const current = version;
      const summary = await compress(
        summarize,
        prior.slice(0, page.start),
        summaryBytes,
        signal,
      );
      signal?.throwIfAborted();
      if (version !== current) throw Error("Context changed while summarizing");
      page.history[notes.length] = summary;
      summarizedTurns = page.start;
    }
    execution.history = page.history;
    const bytes = size(execution.history);
    if (bytes > maxBytes || execution.history.length > maxMessages)
      throw new RangeError("History budget exceeded");
    return {
      execution,
      stats: {
        bytes,
        messages: execution.history.length,
        keptTurns: prior.length - page.start,
        omittedTurns: page.start - summarizedTurns,
        summarizedTurns,
        memories: notes.length,
      },
    };
  }

  const context = Object.freeze({
    scope,
    append,
    remember,
    fork,
    prepare,
    forget(key) {
      if (!memories.delete(id(key))) return false;
      version++;
      return true;
    },
    snapshot() {
      return {
        version: 1,
        scope: { ...scope },
        turns: ordered.map((t) => ({ ...t })),
        memories: [...memories].map(([key, text]) => ({ key, text })),
      };
    },
  });
  contexts.add(context);
  return context;
}

// Synchronous prepared statements allow the host to include a context write
// in the same SQLite transaction as its execution ledger and final reply.
export function createContextStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_context_v1 (
    scope TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL
  )`);
  const read = db.prepare(
    "SELECT revision, payload FROM agent_context_v1 WHERE scope = ?",
  );
  const insert = db.prepare(
    "INSERT INTO agent_context_v1(scope,revision,payload) VALUES(?,1,?) ON CONFLICT(scope) DO NOTHING",
  );
  const update = db.prepare(
    "UPDATE agent_context_v1 SET payload = ?, revision = revision + 1 WHERE scope = ? AND revision = ?",
  );
  return Object.freeze({
    load(scope) {
      const row = read.get(JSON.stringify(scopeOf(scope)));
      if (!row) return undefined;
      const revision = limit(
        Number(row.revision),
        1,
        Number.MAX_SAFE_INTEGER,
        "context revision",
      );
      return {
        context: createSessionContext(scope, JSON.parse(row.payload)),
        revision,
      };
    },
    save(context, expectedRevision = 0) {
      limit(
        expectedRevision,
        0,
        Number.MAX_SAFE_INTEGER - 1,
        "expectedRevision",
      );
      if (!contexts.has(context))
        throw new TypeError("Invalid session context");
      const key = JSON.stringify(context.scope);
      const payload = JSON.stringify(context.snapshot());
      const result =
        expectedRevision === 0
          ? insert.run(key, payload)
          : update.run(payload, key, expectedRevision);
      if (Number(result.changes) !== 1)
        throw Error("Context revision conflict");
      return expectedRevision + 1;
    },
  });
}
