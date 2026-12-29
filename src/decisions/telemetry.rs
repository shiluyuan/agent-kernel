//! In-memory projections for one execution. Hosts check the generated event
//! envelope and supply only approved fields, measurements and identity facts.
mod meter;
mod process;
mod summary;
#[cfg(test)]
mod tests;
mod trace;

use crate::policy::contracts::event_sequence;
use anyhow::{Result, bail};
use serde_json::{Value, json};

const LIMIT: usize = 1024;
const SCOPE: &str = "Different execution lease or invalid event scope";

fn trace_result(outcome: Value) -> Value {
    match outcome.as_str() {
        Some("scope") => json!({"range":SCOPE}),
        Some("gap") => json!({"range":"Missing runtime event"}),
        Some("closed") => json!({"range":"Event after run.closed"}),
        _ if outcome.is_boolean() => outcome,
        _ => json!({"type":"Invalid runtime event or time"}),
    }
}

/// Read only these facts from untrusted events. The projection distinguishes
/// missing values from malformed counts without serializing the raw payload.
pub fn schema() -> Value {
    let counts = meter::FIELDS
        .iter()
        .map(|k| ((*k).to_owned(), json!("count")))
        .collect::<Value>();
    let mut usage = counts.clone();
    usage["contextUsed"] = "present".into();
    usage["contextLimit"] = "present".into();
    json!({
        "init":{"model":"optional","price":{"model":512,"currency":3,"version":64,"perMillion":"rates"},
            "sessionBaseline":counts},
        "identity":{"executionId":512,"sessionId":512,"epoch":512,"runId":"optional"},
        "usage":{"observationId":512,"revision":"integer","model":"optional","mode":16,"scope":16,"counts":usage},
        "rates":meter::FIELDS,
        "events":{
            "execution.prepared":{"backend":crate::decisions::assembly::DRIVERS.iter().map(|d| d.backend).collect::<Vec<_>>()},
            "message.delta":"message","message.completed":"message",
            "tool.started":"tool","tool.completed":"tool",
            "diagnostic":{"severity":["info","warning","error"]},
            "usage.observed":"usage",
            "run.closed":{"outcome":"outcomes","cleanup":"cleanups"}
        },
        "scopeError":SCOPE,
        "summaries":{"fields":["visibility","messageId","text"],"events":["reasoning.delta","reasoning.completed"]}
    })
}

fn valid_id(value: &Value) -> Option<&str> {
    value.as_str().filter(|id| {
        // ECMAScript trim includes the BOM and excludes NEXT LINE.
        id.encode_utf16().count() <= 512
            && id
                .chars()
                .any(|c| !(c.is_whitespace() || c == '\u{feff}') || c == '\u{85}')
    })
}

fn status(value: &Value) -> &'static str {
    match value.as_str() {
        Some("succeeded") => "succeeded",
        Some("failed") => "failed",
        Some("denied") => "denied",
        Some("cancelled") => "cancelled",
        _ => "unknown",
    }
}

fn elapsed(start: Option<f64>, end: Option<f64>) -> Option<f64> {
    let diff = end? - start?;
    (diff >= 0.0).then_some(diff)
}

fn monotonic(last: &mut Option<f64>, at: Option<f64>) -> Option<f64> {
    let at = at?;
    if last.is_some_and(|t| at < t) {
        return None;
    }
    *last = Some(at);
    Some(at)
}

#[derive(Default)]
enum Projection {
    #[default]
    Summary,
    Trace(Box<trace::Trace>),
    Process(Box<process::Recorder>),
}

/// Ordered projections use a shared u64 source cursor. String sequence numbers
/// cross the JSON boundary without rounding above the JS safe-integer range.
#[derive(Default)]
pub struct State {
    through: u64,
    closed: bool,
    view: Projection,
    summaries: summary::Summaries,
}

impl State {
    fn observe(&mut self, event: &Value) -> Value {
        if let Projection::Trace(trace) = &self.view
            && let Err(code) = trace.check(event)
        {
            return code.into();
        }
        let Some(seq) = event["sequence"]
            .as_str()
            .filter(|s| !s.starts_with('0') && s.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|s| s.parse::<u64>().ok())
        else {
            return "sequence".into();
        };
        match event_sequence(seq, self.through, false) {
            0 => return "gap".into(),
            1 => return false.into(),
            _ => {}
        }
        if self.closed {
            return "closed".into();
        }
        if !event["at"].is_null() && !event["at"].as_f64().is_some_and(|t| t >= 0.0) {
            return "time".into();
        }
        self.through = seq;
        self.closed = event["run"] == true && event["type"] == "run.closed";
        match &mut self.view {
            Projection::Summary => {
                if self.closed {
                    self.summaries.clear();
                } else if event["run"] == true {
                    return self.summaries.update(event).unwrap_or(Value::Null);
                }
                return Value::Null;
            }
            Projection::Trace(trace) => trace.observe(event),
            Projection::Process(process) => process.observe(event),
        }
        true.into()
    }

    pub fn call(&mut self, op: &str, arg: Value) -> Result<Value> {
        match op {
            "init" | "trace" => {
                if op == "trace"
                    && !arg["started"].is_null()
                    && !arg["started"].as_f64().is_some_and(|t| t >= 0.0)
                {
                    return Ok(json!({"type":"Invalid host start time"}));
                }
                let meter = match meter::Meter::new(&arg) {
                    Ok(meter) => meter,
                    Err(error) if op == "trace" => return Ok(json!({"type":error})),
                    Err(error) => return Ok(error.into()),
                };
                let mut trace = Box::<trace::Trace>::default();
                trace.meter = meter;
                self.view = Projection::Trace(trace);
            }
            "process" => {
                let Some(limit) = arg["limit"].as_u64().filter(|n| (1..=10000).contains(n)) else {
                    return Ok(false.into());
                };
                let mut view = Box::<process::Recorder>::default();
                view.limit = limit as usize;
                self.view = Projection::Process(view);
            }
            "traceEvent" => return Ok(trace_result(self.observe(&arg))),
            "observe" => return Ok(self.observe(&arg)),
            "snapshot" => {
                return Ok(match &self.view {
                    Projection::Trace(trace) => trace.snapshot(self.through),
                    Projection::Process(process) => {
                        let mut report = process.snapshot();
                        report["through"] = self.through.to_string().into();
                        report["closed"] = self.closed.into();
                        report
                    }
                    _ => bail!("missing telemetry projection"),
                });
            }
            _ => {
                let Projection::Trace(trace) = &mut self.view else {
                    bail!("invalid telemetry operation");
                };
                match op {
                    "begin" => {
                        return Ok(json!(trace.begin(arg["model"] == true, arg["at"].as_f64())));
                    }
                    "end" => trace.end(
                        arg["token"].as_u64().unwrap_or_default(),
                        &arg["status"],
                        arg["at"].as_f64(),
                    ),
                    "incomplete" => trace.incomplete = true,
                    "commitFailure" => trace.commit_failures += 1,
                    _ => bail!("invalid telemetry operation"),
                }
            }
        }
        Ok(true.into())
    }
}

#[test]
fn trace_errors_preserve_cursor_and_type() {
    let mut state = State::default();
    assert_eq!(
        state.call("trace", json!({"started":false})).unwrap()["type"],
        "Invalid host start time"
    );
    assert_eq!(state.call("trace", json!({})).unwrap(), true);
    let mut event = json!({"sequence":"2","epoch":"e","executionId":"x","sessionId":"s"});
    assert_eq!(
        state.call("traceEvent", event.clone()).unwrap()["range"],
        "Missing runtime event"
    );
    event["sequence"] = "1".into();
    assert_eq!(state.call("traceEvent", event).unwrap(), true);
}
