import {
  cleanups,
  closeOutcomes,
  drivers,
  sourceError,
  toolStatuses,
} from "./protocol.generated.mjs";
import { dataString, eventFacts, toolFacts } from "./event-scope.mjs";
import { createDecider } from "./rust-policy.mjs";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

const fields = ["input", "output", "cacheRead", "cacheWrite", "reasoning"];
const backends = drivers.map((d) => d.backend);
const optional = (value, limit) => (value == null ? null : dataString(value, limit));

// Invalid non-strings must remain distinct from absent counts after JSON
// serialization, including non-finite numbers, BigInts and object values.
function counts(values) {
  return Object.fromEntries(fields.map((key) => [key, optional(values?.[key], 64)]));
}

function prices(price) {
  if (price == null) return null;
  const { model, currency, version, perMillion } = price;
  let rates = null;
  if (perMillion && typeof perMillion === "object" && !Array.isArray(perMillion)) {
    const keys = Object.keys(perMillion);
    rates = keys.every((k) => fields.includes(k))
      ? Object.fromEntries(keys.map((k) => [k, dataString(perMillion[k], 31)]))
      : { invalid: false };
  }
  return {
    model: dataString(model),
    currency: dataString(currency, 3),
    version: dataString(version, 64),
    perMillion: rates,
  };
}

function usage(data) {
  const raw = data.counts;
  return {
    observationId: dataString(data.observationId),
    revision: Number.isSafeInteger(data.revision) ? data.revision : null,
    model: optional(data.model),
    mode: dataString(data.mode, 16),
    scope: dataString(data.scope, 16),
    counts:
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? {
            ...counts(raw),
            contextUsed: raw.contextUsed != null ? true : null,
            contextLimit: raw.contextLimit != null ? true : null,
          }
        : null,
  };
}

// Allowlisted facts only. Even valid assistant text, tool arguments and
// diagnostic bodies stay outside the telemetry module.
function project(event) {
  if (event.scope !== "run") return;
  const { data, type } = event;
  switch (type) {
    case "execution.prepared":
      return { backend: backends.includes(data.backend) ? data.backend : null };
    case "message.delta":
    case "message.completed":
      return {
        assistant: data.role === "assistant",
        text: typeof data.text === "string" && data.text.length > 0,
        nonblank: typeof data.text === "string" && /\S/.test(data.text),
        final: data.phase == null || data.phase === "final_answer",
      };
    case "tool.started":
    case "tool.completed":
      return toolFacts(event);
    case "diagnostic":
      return {
        severity: ["info", "warning", "error"].includes(data.severity) ? data.severity : null,
      };
    case "usage.observed":
      return { usage: usage(data) };
    case "run.closed":
      return {
        outcome:
          typeof data.outcome === "string" && Object.hasOwn(closeOutcomes, data.outcome)
            ? data.outcome
            : null,
        cleanup: cleanups.includes(data.cleanup) ? data.cleanup : null,
      };
  }
}

async function measure(decide, model, fn, signal) {
  const token = decide("begin", { model, at: performance.now() });
  const end = (status) =>
    decide("end", {
      token,
      status: toolStatuses.includes(status) ? status : null,
      at: performance.now(),
    });
  const abort = () => end("unknown");
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  try {
    const result = await fn();
    let status = "succeeded";
    if (!model) {
      status = "unknown";
      try {
        status = Object.getOwnPropertyDescriptor(result, "status")?.value;
      } catch {
        /* The caller handles invalid tool results. */
      }
    }
    end(status);
    return result;
  } catch (error) {
    end("failed");
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

/** One in-memory projection per execution lease. Storage remains authoritative. */
export function createKernelTelemetry(options = {}) {
  const createdAt = performance.now();
  const { startedAtMs, model, price, sessionBaseline } = options;
  if (startedAtMs !== undefined && (!Number.isFinite(startedAtMs) || startedAtMs < 0))
    throw new TypeError("Invalid host start time");
  const decide = createDecider("telemetry");
  const result = decide("init", {
    model: optional(model),
    price: prices(price),
    sessionBaseline: counts(sessionBaseline),
  });
  if (result !== true) throw new TypeError(result);
  const traceId = randomUUID();

  function observe(event, atMs, origin) {
    if (!event?.data || (atMs != null && (!Number.isFinite(atMs) || atMs < 0)))
      throw new TypeError("Invalid runtime event or time");
    // Validate the generated protocol vocabulary here. Rust pins the lease
    // on admission, including a session event that precedes the first run.
    const invalid = sourceError(event, event);
    if (invalid === "scope")
      throw new RangeError("Different execution lease or invalid event scope");
    if (invalid) throw new TypeError("Invalid runtime event " + invalid);
    const outcome = decide("observe", {
      ...eventFacts(event),
      at: atMs,
      origin,
      executionId: dataString(event.executionId),
      epoch: dataString(event.epoch),
      sessionId: dataString(event.sessionId),
      runId: optional(event.runId),
      ...project(event),
    });
    switch (outcome) {
      case "scope":
        throw new RangeError("Different execution lease or invalid event scope");
      case "gap":
        throw new RangeError("Missing runtime event");
      case "closed":
        throw new RangeError("Event after run.closed");
      case true:
      case false:
        return outcome;
      default:
        throw new TypeError("Invalid runtime event or time");
    }
  }

  function wrap({ commitEvent, invokeTool }) {
    if (
      typeof commitEvent !== "function" ||
      (invokeTool != null && typeof invokeTool !== "function")
    )
      throw new TypeError("Invalid kernel callbacks");
    const hooks = {
      async commitEvent(event, signal) {
        const at = performance.now();
        let result;
        try {
          result = await commitEvent(event, signal);
        } catch (error) {
          decide("commitFailure", {});
          throw error;
        }
        // Never fail a durable commit due to telemetry projection errors.
        try {
          observe(event, at, startedAtMs ?? createdAt);
        } catch {
          decide("incomplete", {});
        }
        return result;
      },
    };
    if (invokeTool)
      hooks.invokeTool = (request, signal) =>
        measure(decide, false, () => invokeTool(request, signal), signal);
    return hooks;
  }
  return {
    observe: (event, atMs = null) => observe(event, atMs, startedAtMs),
    wrap,
    measureModel: (fn) => measure(decide, true, fn),
    snapshot: () => ({ traceId, ...decide("snapshot", {}) }),
  };
}
