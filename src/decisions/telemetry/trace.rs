use super::{LIMIT, elapsed, meter::Meter, monotonic, status, valid_id};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};

const MILESTONES: [&str; 8] = [
    "preparedMs",
    "processBoundMs",
    "sessionBoundMs",
    "inputAcceptedMs",
    "firstDeltaMs",
    "firstTextMs",
    "nativeEndedMs",
    "closedMs",
];

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Metrics {
    started: u64,
    active: u64,
    completed: u64,
    succeeded: u64,
    failed: u64,
    denied: u64,
    cancelled: u64,
    unknown: u64,
    timed: u64,
    total_ms: Option<f64>,
    max_ms: Option<f64>,
}

impl Metrics {
    fn start(&mut self) {
        self.started += 1;
        self.active += 1;
    }

    // A completion without a start counts once but has no duration.
    fn end(&mut self, outcome: &str, start: Option<Option<f64>>, at: Option<f64>) {
        self.completed += 1;
        match outcome {
            "succeeded" => self.succeeded += 1,
            "failed" => self.failed += 1,
            "denied" => self.denied += 1,
            "cancelled" => self.cancelled += 1,
            _ => self.unknown += 1,
        }
        if let Some(start) = start {
            self.active -= 1;
            if let Some(duration) = elapsed(start, at) {
                self.timed += 1;
                *self.total_ms.get_or_insert(0.0) += duration;
                self.max_ms = Some(self.max_ms.unwrap_or_default().max(duration));
            }
        }
    }
}

#[derive(Default)]
pub(super) struct Trace {
    pub meter: Meter,
    pub incomplete: bool,
    pub commit_failures: u64,
    backend: Option<String>,
    outcome: Option<String>,
    cleanup: Option<String>,
    origin: Option<f64>,
    first: Option<f64>,
    last: Option<f64>,
    marks: BTreeMap<&'static str, Option<f64>>,
    tools: Metrics,
    open: BTreeMap<String, Option<f64>>,
    settled: BTreeMap<String, &'static str>,
    order: VecDeque<String>,
    callbacks: Metrics,
    models: Metrics,
    measured: BTreeMap<u64, (bool, Option<f64>)>,
    diagnostics: [u64; 4],
    identity: Option<[String; 3]>,
    run: Option<String>,
}

impl Trace {
    // A run is bound only once the event is admitted, never on a gap or replay.
    pub fn check(&self, event: &Value) -> Result<(), &'static str> {
        let ids = ["executionId", "epoch", "sessionId"];
        for (i, key) in ids.iter().enumerate() {
            let id = valid_id(&event[*key]).ok_or("invalid")?;
            if self.identity.as_ref().is_some_and(|lease| lease[i] != id) {
                return Err("scope");
            }
        }
        if event["run"] == true {
            let run = valid_id(&event["runId"]).ok_or("invalid")?;
            if self.run.as_ref().is_some_and(|old| old != run) {
                return Err("scope");
            }
        }
        Ok(())
    }

    pub fn begin(&mut self, model: bool, at: Option<f64>) -> u64 {
        let token = self.models.started + self.callbacks.started + 1;
        self.measured.insert(token, (model, at));
        if model {
            self.models.start()
        } else {
            self.callbacks.start()
        }
        token
    }

    pub fn end(&mut self, token: u64, outcome: &Value, at: Option<f64>) {
        // A callback may settle after its cancellation listener already fired.
        if let Some((model, start)) = self.measured.remove(&token) {
            let metrics = if model {
                &mut self.models
            } else {
                &mut self.callbacks
            };
            metrics.end(status(outcome), Some(start), at);
        }
    }

    fn tool(&mut self, event: &Value, at: Option<f64>, started: bool) {
        let Some(id) = valid_id(&event["callId"]) else {
            self.incomplete = true;
            return;
        };
        let previous = self.settled.get(id);
        if started {
            if self.open.len() >= LIMIT || self.open.contains_key(id) || previous.is_some() {
                self.incomplete = true;
            } else {
                self.open.insert(id.into(), at);
                self.tools.start();
            }
        } else {
            let outcome = status(&event["status"]);
            if let Some(prior) = previous {
                self.incomplete |= *prior != outcome;
                return;
            }
            self.tools.end(outcome, self.open.remove(id), at);
            if self.order.len() >= LIMIT
                && let Some(first) = self.order.pop_front()
            {
                self.settled.remove(&first);
            }
            self.order.push_back(id.into());
            self.settled.insert(id.into(), outcome);
        }
    }

    pub fn observe(&mut self, event: &Value) {
        if self.identity.is_none() {
            self.identity = Some(
                ["executionId", "epoch", "sessionId"]
                    .map(|key| event[key].as_str().unwrap_or_default().to_owned()),
            );
            self.origin = event["origin"].as_f64();
        }
        if event["run"] != true {
            return;
        }
        let at = event["at"].as_f64();
        if self.run.is_none() {
            self.run = event["runId"].as_str().map(str::to_owned);
            self.first = at;
        }
        let at = monotonic(&mut self.last, at);
        let kind = event["type"].as_str().unwrap_or_default();
        // Missing timestamps consume the milestone, so a later duplicate
        // cannot replace it with a different, seemingly valid timestamp.
        let key = match kind {
            "execution.prepared" => {
                if !self.marks.contains_key("preparedMs") {
                    self.backend = event["backend"].as_str().map(str::to_owned);
                }
                "preparedMs"
            }
            "runtime.process_bound" => "processBoundMs",
            "runtime.session_bound" => "sessionBoundMs",
            "run.input_accepted" => "inputAcceptedMs",
            "message.delta" | "message.completed"
                if event["assistant"] == true && event["text"] == true =>
            {
                if kind == "message.delta" {
                    self.marks.entry("firstDeltaMs").or_insert(at);
                }
                if event["final"] != true || event["nonblank"] != true {
                    return;
                }
                "firstTextMs"
            }
            "tool.started" | "tool.completed" => {
                return self.tool(event, at, kind == "tool.started");
            }
            "diagnostic" => {
                let i = match event["severity"].as_str() {
                    Some("info") => 0,
                    Some("warning") => 1,
                    Some("error") => 2,
                    _ => 3,
                };
                self.diagnostics[i] += 1;
                return;
            }
            "usage.observed" => return self.meter.record(&event["usage"]),
            "run.native_ended" => "nativeEndedMs",
            "run.closed" => {
                self.outcome = event["outcome"].as_str().map(str::to_owned);
                self.cleanup = event["cleanup"].as_str().map(str::to_owned);
                for (_, start) in std::mem::take(&mut self.open) {
                    self.tools.end("unknown", Some(start), None);
                }
                self.settled.clear();
                self.order.clear();
                "closedMs"
            }
            _ => return,
        };
        self.marks.entry(key).or_insert(at);
    }

    pub fn snapshot(&self, through: u64) -> Value {
        let mark = |key: &str| self.marks.get(key).copied().flatten();
        let mut timings = json!({});
        for key in MILESTONES {
            timings[key] = json!(elapsed(self.origin, mark(key)));
        }
        let [info, warning, error, other] = self.diagnostics;
        let mut snapshot = json!({
            "through":through.to_string(),"events":through,"incomplete":self.incomplete,
            "commitFailures":self.commit_failures,"backend":self.backend,"cleanup":self.cleanup,
            "outcome":self.outcome,"timings":timings,
            "firstDeltaMs":elapsed(mark("inputAcceptedMs"),mark("firstDeltaMs")),
            "durationMs":elapsed(self.first,mark("closedMs")),
            "cleanupMs":elapsed(mark("nativeEndedMs"),mark("closedMs")),
            "tools":self.tools,"callbacks":self.callbacks,"models":self.models,
            "diagnostics":{"info":info,"warning":warning,"error":error,"other":other}
        });
        if let Value::Object(fields) = self.meter.report(self.incomplete) {
            for (key, value) in fields {
                snapshot[key] = value;
            }
        }
        snapshot
    }
}
