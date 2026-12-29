use super::{MAX_MESSAGES, event, id, signature, text};
use anyhow::{Result, bail, ensure};
use serde_json::Value;
use std::collections::BTreeMap;

// A live attempt can finish before or after the corresponding session log
// entry arrives. Matching uses its durable seq, never delivery order.
#[derive(PartialEq)]
enum Attempt {
    Visible,
    Message(u64),
    Retry(u64),
    Abandoned,
}

enum Sequence {
    Text(String),
    End { attempt: String, visible: bool },
    Done(u64),
    Retry,
}

#[derive(Default)]
pub struct Messages {
    attempts: BTreeMap<String, Attempt>,
    sequences: BTreeMap<u64, Sequence>,
    pending_bytes: usize,
}

fn seq(arg: &Value) -> Result<u64> {
    arg["seq"]
        .as_u64()
        .filter(|n| *n < (1 << 53))
        .ok_or_else(|| anyhow::anyhow!("invalid session sequence"))
}

impl Messages {
    pub fn complete(&self) -> bool {
        self.attempts.values().all(|a| *a != Attempt::Visible)
            && self
                .sequences
                .values()
                .all(|s| matches!(s, Sequence::Done(_) | Sequence::Retry))
    }

    pub fn call(&mut self, op: &str, arg: &Value) -> Result<Value> {
        let result = match op {
            "dsh.delta" => {
                let attempt = id(&arg["attemptId"])?;
                let delta = text(arg)?;
                if delta.is_empty()
                    || !matches!(self.attempts.get(attempt), None | Some(Attempt::Visible))
                {
                    return Ok(Value::Null);
                }
                self.attempts
                    .entry(attempt.into())
                    .or_insert(Attempt::Visible);
                event("message.delta", &format!("dsh-{attempt}"), delta)
            }
            "dsh.end" => self.end(arg)?,
            "dsh.message" | "dsh.direct" => {
                self.message(seq(arg)?, text(arg)?, op == "dsh.direct")?
            }
            _ => bail!("unknown DSH observation"),
        };
        ensure!(
            self.attempts.len() <= MAX_MESSAGES && self.sequences.len() <= MAX_MESSAGES,
            "too many assistant messages"
        );
        Ok(result)
    }

    fn end(&mut self, arg: &Value) -> Result<Value> {
        let attempt = id(&arg["attemptId"])?;
        let outcome = match (arg["kind"].as_str(), arg["eventType"].as_str()) {
            (Some("committed"), Some("assistant/message")) => Attempt::Message(seq(arg)?),
            (Some("committed"), Some("assistant/attempt")) => Attempt::Retry(seq(arg)?),
            (Some("abandoned"), None) if arg["seq"].is_null() => Attempt::Abandoned,
            _ => bail!("invalid DSH stream outcome"),
        };
        let visible = match self.attempts.get(attempt) {
            None => false,
            Some(Attempt::Visible) => true,
            Some(previous) => {
                ensure!(*previous == outcome, "conflicting attempt outcome");
                return Ok(Value::Null);
            }
        };
        let result = match outcome {
            Attempt::Message(n) => match self.sequences.remove(&n) {
                Some(Sequence::Text(value)) => {
                    self.pending_bytes -= value.len();
                    self.settle(n, attempt, &value, visible)
                }
                None => {
                    self.sequences.insert(
                        n,
                        Sequence::End {
                            attempt: attempt.into(),
                            visible,
                        },
                    );
                    Value::Null
                }
                _ => bail!("conflicting sequence owner"),
            },
            Attempt::Retry(_) | Attempt::Abandoned => {
                if let Attempt::Retry(n) = outcome {
                    ensure!(
                        self.sequences.insert(n, Sequence::Retry).is_none(),
                        "conflicting retry"
                    );
                }
                // An unsuccessful attempt can only clear its own draft.
                if visible {
                    event("message.completed", &format!("dsh-{attempt}"), "")
                } else {
                    Value::Null
                }
            }
            Attempt::Visible => unreachable!(),
        };
        self.attempts.insert(attempt.into(), outcome);
        Ok(result)
    }

    fn message(&mut self, n: u64, value: &str, direct: bool) -> Result<Value> {
        match self.sequences.get(&n) {
            Some(Sequence::Text(old)) => ensure!(old == value, "conflicting pending text"),
            Some(Sequence::Done(old)) => {
                ensure!(*old == signature(value), "conflicting final text")
            }
            Some(Sequence::Retry) => bail!("attempt is not an assistant message"),
            Some(Sequence::End { attempt, visible }) => {
                return Ok(self.settle(n, &attempt.clone(), value, *visible));
            }
            None if direct => return Ok(self.settle(n, &n.to_string(), value, false)),
            None => {
                self.pending_bytes += value.len();
                ensure!(
                    self.pending_bytes <= 8 * 1024 * 1024,
                    "too much pending text"
                );
                self.sequences.insert(n, Sequence::Text(value.into()));
            }
        }
        Ok(Value::Null)
    }

    fn settle(&mut self, n: u64, attempt: &str, value: &str, visible: bool) -> Value {
        self.sequences.insert(n, Sequence::Done(signature(value)));
        if visible || !value.is_empty() {
            event("message.completed", &format!("dsh-{attempt}"), value)
        } else {
            Value::Null
        }
    }
}
