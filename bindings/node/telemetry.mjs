import { drivers, closeOutcomes, sourceError, toolStatuses as statuses } from "./protocol.generated.mjs";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

const fields = ["input", "output", "cacheRead", "cacheWrite", "reasoning"];
const backends = drivers.map((d) => d.backend);
const limit = 1024;
const countsOf = (fn) => Object.fromEntries(fields.map((k) => [k, fn(k)]));
const elapsed = (a, b) => a != null && b != null && b >= a ? b - a : null;
const validId = (s) => typeof s === "string" && s.length <= 512 && /\S/.test(s);
const validCount = (s) => typeof s === "string" && /^(0|[1-9]\d{0,63})$/.test(s);

function parsePrice(price) {
  if (price == null) return null;
  const { model, currency, version, perMillion } = price;
  if (!validId(model) || typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)
      || typeof version !== "string" || !/^[\w.-]{1,64}$/.test(version)
      || !perMillion || typeof perMillion !== "object" || Array.isArray(perMillion))
    throw new TypeError("Invalid versioned price");
  // Fixed precision: 12 fractional digits per million, 18 per token.
  const rates = Object.entries(perMillion).map(([k, v]) => {
    if (!fields.includes(k) || typeof v !== "string" || !/^(0|[1-9]\d{0,17})(\.\d{1,12})?$/.test(v))
      throw new TypeError("Invalid per-million rate");
    const [whole, fraction = ""] = v.split(".");
    return [k, BigInt(whole + fraction.padEnd(12, "0"))];
  });
  if (!["input", "output"].every((key) => rates.some(([k]) => k === key)))
    throw new TypeError("Missing per-million rate");
  return { model, currency, version, rates };
}

function meter({ model, sessionBaseline, price: source }) {
  const price = parsePrice(source);
  if (model != null && !validId(model)) throw new TypeError("Invalid model");
  const baseline = countsOf((k) => {
    const n = sessionBaseline?.[k];
    if (n != null && !validCount(n)) throw new TypeError("Invalid session baseline");
    return n == null ? null : BigInt(n);
  });
  const observations = new Map();
  let scope = null, mode = null, issue = null, latest;
  const high = { ...baseline };

  function record(data) {
    if (issue) return;
    const { observationId: id, revision, counts } = data;
    if (!validId(id) || !Number.isSafeInteger(revision) || revision < 1 || !counts
        || !["request", "run", "session"].includes(data.scope)
        || !["snapshot", "delta", "cumulative"].includes(data.mode)
        || (data.model != null && !validId(data.model))
        || fields.some((k) => counts[k] != null && !validCount(counts[k]))) {
      issue = "invalid_usage";
      return;
    }
    // A context window is a gauge. It must not choose the meter's
    // accounting mode or replace a token snapshot.
    if ((counts.contextUsed != null || counts.contextLimit != null)
        && fields.every((k) => counts[k] == null)) return;
    const previous = observations.get(id);
    if (previous && revision <= previous.revision) return;
    if (!previous && observations.size >= limit) {
      issue = "observation_limit";
      return;
    }
    scope ??= data.scope;
    mode ??= data.mode;
    if (scope !== data.scope || mode !== data.mode) {
      issue = "mixed_usage";
      return;
    }
    const values = countsOf((k) => counts[k] == null ? null : BigInt(counts[k]));
    if (scope === "session" && mode !== "delta") {
      for (const k of fields) {
        if (values[k] == null) continue;
        if (high[k] != null && values[k] < high[k]) issue = "counter_reset";
        high[k] = values[k];
      }
    }
    latest = { values, revision, model: data.model ?? model };
    observations.set(id, latest);
  }

  function report(incomplete) {
    const subtract = scope === "session" && mode !== "delta";
    const rows = scope === "request" || mode === "delta"
      ? [...observations.values()] : latest ? [latest] : [];
    const counts = countsOf((k) => {
      if (issue || !rows.length || (subtract && baseline[k] == null)) return null;
      let n = subtract ? -baseline[k] : 0n;
      for (const row of rows) {
        if (row.values[k] == null) return null;
        n += row.values[k];
      }
      return String(n);
    });
    const usage = { scope, mode, observations: observations.size, counts, issue };
    const result = {
      usage, cost: null, currency: price?.currency ?? null,
      priceVersion: price?.version ?? null, costIssue: null,
    };
    if (incomplete) result.costIssue = "incomplete";
    else if (issue) result.costIssue = issue;
    else if (!rows.length) result.costIssue = "missing_usage";
    else if (!price) result.costIssue = "missing_price";
    else if ([...observations.values()].some((row) => row.model !== price.model))
      result.costIssue = "unmatched_model";
    else if (subtract && price.rates.some(([k]) => baseline[k] == null))
      result.costIssue = "missing_baseline";
    else if (price.rates.some(([k]) => counts[k] == null)) result.costIssue = "missing_count";
    else {
      const total = price.rates.reduce((n, [k, rate]) => n + BigInt(counts[k]) * rate, 0n);
      const digits = String(total).padStart(19, "0");
      result.cost = (digits.slice(0, -18) + "." + digits.slice(-18)).replace(/\.?0+$/, "");
    }
    return result;
  }
  return { record, report };
}

function metrics() {
  return {
    started: 0, active: 0, completed: 0, succeeded: 0, failed: 0, denied: 0,
    cancelled: 0, unknown: 0, timed: 0, totalMs: null, maxMs: null,
  };
}

const statusOf = (status) => statuses.includes(status) ? status : "unknown";
function complete(stats, status) {
  stats.completed++;
  stats[statusOf(status)]++;
}

function begin(stats, start) {
  stats.started++;
  stats.active++;
  let finished = false;
  return (status, at) => {
    if (finished) return;
    finished = true;
    stats.active--;
    complete(stats, status);
    const duration = elapsed(start, at);
    if (duration != null) {
      stats.timed++;
      stats.totalMs = (stats.totalMs ?? 0) + duration;
      stats.maxMs = Math.max(stats.maxMs ?? 0, duration);
    }
  };
}

async function measure(stats, fn, signal, tool = false) {
  const end = begin(stats, performance.now());
  const abort = () => end("unknown", performance.now());
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  try {
    const result = await fn();
    // Observability must not evaluate accessors or change callback results.
    let status = "succeeded";
    if (tool) {
      status = "unknown";
      try { status = Object.getOwnPropertyDescriptor(result, "status")?.value; }
      catch { /* The client handles invalid or unencodable tool responses. */ }
    }
    end(status, performance.now());
    return result;
  } catch (error) {
    end("failed", performance.now());
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

/** One in-memory projection per execution lease. Storage remains authoritative. */
export function createKernelTelemetry(options = {}) {
  const createdAt = performance.now();
  const { startedAtMs } = options;
  if (startedAtMs !== undefined && (!Number.isFinite(startedAtMs) || startedAtMs < 0))
    throw new TypeError("Invalid host start time");
  const usage = meter(options);
  const state = {
    traceId: randomUUID(), backend: null, outcome: null, cleanup: null,
    through: "0", events: 0, incomplete: false, commitFailures: 0,
    timings: {
      preparedMs: null, processBoundMs: null, sessionBoundMs: null, inputAcceptedMs: null,
      firstDeltaMs: null, firstTextMs: null, nativeEndedMs: null, closedMs: null,
    },
    firstDeltaMs: null, durationMs: null, cleanupMs: null,
    tools: metrics(), callbacks: metrics(), models: metrics(),
    diagnostics: { info: 0, warning: 0, error: 0, other: 0 },
  };
  const open = new Map(), settled = new Map();
  const marks = new Map();
  let lease, origin, start, lastAt;
  function mark(key, at) {
    // A missing time still consumes this milestone. Later events are not its timestamp.
    if (marks.has(key)) return false;
    marks.set(key, at);
    state.timings[key] = elapsed(origin, at);
    return true;
  }
  function observe(event, atMs, hostStart) {
    const { executionId, epoch, sessionId, runId, runtimeSequence, type, data } = event;
    if (![executionId, epoch, sessionId].every(validId) || !data ||
        (event.scope === "run" && !validId(runId)) ||
        (atMs != null && (!Number.isFinite(atMs) || atMs < 0)))
      throw new TypeError("Invalid runtime event or time");
    // A session observation can precede the first run event. Pin its three
    // known fields immediately, then bind the run on a new, contiguous frame.
    const candidate = lease ?? { executionId, epoch, sessionId };
    const invalid = sourceError(event, candidate.runId == null
      ? { ...candidate, runId } : candidate);
    if (invalid === "scope")
      throw new RangeError("Different execution lease or invalid event scope");
    if (invalid) throw new TypeError("Invalid runtime event " + invalid);
    const next = BigInt(runtimeSequence), through = BigInt(state.through);
    if (next <= through) return false;
    if (next !== through + 1n) throw new RangeError("Missing runtime event");
    if (marks.has("closedMs")) throw new RangeError("Event after run.closed");
    if (!lease) {
      lease = candidate;
      origin = hostStart;
    }
    if (event.scope === "session") {
      // Unattributed observations advance the source cursor only. A run event
      // with data.scope=session still participates in baseline accounting.
      state.through = runtimeSequence;
      state.events++;
      return true;
    }
    if (lease.runId == null) {
      lease.runId = runId;
      start = atMs;
    }
    if (atMs != null) {
      if (lastAt != null && atMs < lastAt) atMs = null;
      else lastAt = atMs;
    }
    switch (type) {
      case "execution.prepared":
        if (mark("preparedMs", atMs))
          state.backend = backends.includes(data.backend) ? data.backend : null;
        break;
      case "runtime.process_bound":
        mark("processBoundMs", atMs);
        break;
      case "runtime.session_bound":
        mark("sessionBoundMs", atMs);
        break;
      case "run.input_accepted":
        mark("inputAcceptedMs", atMs);
        break;
      case "message.delta":
      case "message.completed":
        if (data.role !== "assistant"
            || typeof data.text !== "string" || !data.text) break;
        if (type === "message.delta" && mark("firstDeltaMs", atMs))
          state.firstDeltaMs = elapsed(marks.get("inputAcceptedMs"), atMs);
        if (!marks.has("firstTextMs") && (data.phase == null || data.phase === "final_answer")
            && /\S/.test(data.text)) mark("firstTextMs", atMs);
        break;
      case "tool.started":
        if (open.size >= limit || !validId(data.callId) || open.has(data.callId)
            || settled.has(data.callId)) state.incomplete = true;
        else open.set(data.callId, begin(state.tools, atMs));
        break;
      case "tool.completed": {
        const { callId, status } = data;
        if (!validId(callId)) {
          state.incomplete = true;
          break;
        }
        if (settled.has(callId)) {
          if (settled.get(callId) !== statusOf(status)) state.incomplete = true;
          break;
        }
        // Some backends only report completion. Never invent a start or a duration.
        if (open.has(callId)) {
          open.get(callId)(status, atMs);
          open.delete(callId);
        } else complete(state.tools, status);
        // Source-sequence replay protection is permanent. Bound additional ID deduplication.
        if (settled.size >= limit) settled.delete(settled.keys().next().value);
        settled.set(callId, statusOf(status));
        break;
      }
      case "diagnostic":
        state.diagnostics[["info", "warning", "error"].includes(data.severity) ? data.severity : "other"]++;
        break;
      case "usage.observed":
        usage.record(data);
        break;
      case "run.native_ended":
        mark("nativeEndedMs", atMs);
        break;
      case "run.closed":
        mark("closedMs", atMs);
        state.outcome = typeof data.outcome === "string" && Object.hasOwn(closeOutcomes, data.outcome) ? data.outcome : null;
        state.cleanup = ["confirmed", "unconfirmed"].includes(data.cleanup) ? data.cleanup : null;
        state.durationMs = elapsed(start, atMs);
        state.cleanupMs = elapsed(marks.get("nativeEndedMs"), atMs);
        for (const end of open.values()) end("unknown", null);
        open.clear();
        settled.clear();
        break;
    }
    state.through = runtimeSequence;
    state.events++;
    return true;
  }

  function wrap({ commitEvent, invokeTool }) {
    if (typeof commitEvent !== "function" || (invokeTool != null && typeof invokeTool !== "function"))
      throw new TypeError("Invalid kernel callbacks");
    const hooks = {
      async commitEvent(event, signal) {
        const at = performance.now();
        let result;
        try {
          result = await commitEvent(event, signal);
        } catch (error) {
          state.commitFailures++;
          throw error;
        }
        // Never fail a durable commit due to telemetry projection errors.
        try { observe(event, at, startedAtMs ?? createdAt); } catch { state.incomplete = true; }
        return result;
      },
    };
    if (invokeTool) hooks.invokeTool = (request, signal) =>
      measure(state.callbacks, () => invokeTool(request, signal), signal, true);
    return hooks;
  }
  return {
    observe: (event, atMs = null) => observe(event, atMs, startedAtMs),
    wrap,
    measureModel: (fn) => measure(state.models, fn),
    snapshot: () => ({ ...structuredClone(state), ...usage.report(state.incomplete) }),
  };
}
