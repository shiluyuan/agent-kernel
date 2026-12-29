//! Delivery is derived from committed facts. A resumable run is only a
//! candidate for an authorized follow-up, never a retry of an unknown write.
use anyhow::Result;
mod commands;
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
pub struct Task {
    pub required: bool,
    pub status: String,
    pub consumed: bool,
    pub answered: bool,
}

#[derive(Deserialize)]
pub struct Run {
    pub status: String,
    pub unknown: bool,
    pub unavailable: bool,
    pub answered: bool,
    pub tasks: Vec<Task>,
}

impl Run {
    pub fn outcome(&self) -> (&'static str, bool) {
        let mut incomplete = false;
        let mut pending = false;
        let mut waiting = self.unknown;
        let mut blocked = self.unavailable;
        for task in &self.tasks {
            if !task.required || task.answered {
                continue;
            }
            incomplete = true;
            waiting |= !task.consumed;
            match task.status.as_str() {
                "succeeded" => (),
                "pending" => pending = true,
                _ => blocked = true,
            }
        }
        let succeeded = self.status == "succeeded";
        let resume = !self.unknown
            && !blocked
            && !pending
            && (self.status == "interrupted" || (succeeded && incomplete));
        let state = match self.status.as_str() {
            "running" if blocked => "partial",
            "running" if waiting => "waiting",
            "running" => "ready",
            "succeeded" if !self.unknown && !blocked && self.answered && !incomplete => "complete",
            _ => "partial",
        };
        (state, resume)
    }
}

#[derive(Deserialize)]
pub struct FileCheck {
    pub bytes: Option<u64>,
    pub minimum: u64,
    pub matches: bool,
}

#[derive(Deserialize)]
pub struct Requirements {
    pub running: bool,
    pub complete: bool,
    pub files: Vec<FileCheck>,
    pub criteria: Vec<Option<String>>,
}

impl Requirements {
    pub fn evaluate(&self) -> Option<Vec<&'static str>> {
        let check = |valid| match (valid, self.running) {
            (true, _) => "passed",
            (_, true) => "waiting",
            _ => "failed",
        };
        let mut states = vec![check(self.complete)];
        for file in &self.files {
            states.push(check(
                file.matches && file.bytes.is_some_and(|n| n >= file.minimum),
            ));
        }
        for criterion in &self.criteria {
            states.push(match criterion.as_deref()? {
                "passed" => "passed",
                "failed" => "failed",
                "waiting" => "waiting",
                _ => return None,
            });
        }
        Some(states)
    }
}

pub fn call(op: &str, arg: Value) -> Result<Value> {
    Ok(match op {
        "state" => {
            let run: Run = serde_json::from_value(arg)?;
            let (state, resume) = run.outcome();
            json!({"delivery":state,"canResume":resume})
        }
        "checks" => {
            let req: Requirements = serde_json::from_value(arg)?;
            let Some(states) = req.evaluate() else {
                return Ok(Value::Null);
            };
            json!({"passed":states.iter().all(|&s|s=="passed"),"states":states})
        }
        _ => return commands::call(op, arg),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn optional_results_never_unlock_unknown_side_effects() {
        let mut run = Run {
            status: "succeeded".into(),
            unknown: false,
            unavailable: false,
            answered: true,
            tasks: vec![
                Task {
                    required: false,
                    answered: false,
                    status: "failed".into(),
                    consumed: false,
                },
                Task {
                    required: true,
                    answered: false,
                    status: "succeeded".into(),
                    consumed: false,
                },
            ],
        };
        assert_eq!(run.outcome(), ("partial", true));
        run.unknown = true;
        assert_eq!(run.outcome(), ("partial", false));
        run.tasks[1].answered = true;
        assert_eq!(run.outcome(), ("partial", false));
        run.unknown = false;
        assert_eq!(run.outcome(), ("complete", false));
        run.unavailable = true;
        assert_eq!(run.outcome(), ("partial", false));
    }

    #[test]
    fn tasks_block_resume_until_result_is_available() {
        for state in ["pending", "failed", "timed_out", "cancelled", "unknown"] {
            let mut run = Run {
                status: "running".into(),
                unknown: false,
                unavailable: false,
                answered: false,
                tasks: vec![Task {
                    required: true,
                    answered: false,
                    status: state.into(),
                    consumed: false,
                }],
            };
            let expected = if state == "pending" {
                "waiting"
            } else {
                "partial"
            };
            assert_eq!(run.outcome(), (expected, false));
            run.status = "interrupted".into();
            assert_eq!(run.outcome(), ("partial", false));
            run.tasks[0].status = "succeeded".into();
            assert_eq!(run.outcome(), ("partial", true));
        }
    }

    #[test]
    fn no_missing_file_or_unrecognized_criterion_can_pass() {
        let mut req = Requirements {
            running: true,
            complete: true,
            files: vec![FileCheck {
                bytes: None,
                minimum: 0,
                matches: true,
            }],
            criteria: vec![],
        };
        assert_eq!(req.evaluate().unwrap(), ["passed", "waiting"]);
        req.running = false;
        assert_eq!(req.evaluate().unwrap(), ["passed", "failed"]);
        req.files[0].bytes = Some(0);
        assert_eq!(req.evaluate().unwrap(), ["passed", "passed"]);
        req.criteria.push(Some("ok".into()));
        assert!(req.evaluate().is_none());
    }
}
