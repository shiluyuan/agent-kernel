//! Immutable resource generations. The caller stores the frozen resource
//! objects and hashes locally. Only session equality keys and counts enter
//! this state, including for staged updates that do not change the defaults.
use anyhow::{Result, bail};
use serde_json::{Value, json};
use std::collections::HashSet;

#[derive(Default)]
pub(super) struct Resources {
    revision: u64,
    defaults: usize,
    closed: bool,
    sessions: HashSet<String>,
}

impl Resources {
    pub(super) fn call(&mut self, op: &str, arg: Value) -> Result<Value> {
        match op {
            "stats" => {
                return Ok(json!({
                    "revision":self.revision,"resources":self.defaults,
                    "sessions":self.sessions.len(),"closed":self.closed
                }));
            }
            "close" => {
                self.closed = true;
                self.sessions.clear();
                return Ok(Value::Null);
            }
            _ if self.closed => return Ok(json!({"error":"Session resource manager is closed"})),
            "init" => self.defaults = serde_json::from_value(arg)?,
            "check" | "update" => {
                if !arg[0].is_null() {
                    let Some(expected) = arg[0].as_u64() else {
                        return Ok(json!({"type":"Invalid session resource revision"}));
                    };
                    if expected != self.revision {
                        return Ok(json!({"error":"resource_revision_conflict"}));
                    }
                }
                let Some(apply) = arg[1].as_bool() else {
                    return Ok(json!({"type":"applyOnNextSession must be boolean"}));
                };
                if op == "update" {
                    if apply {
                        self.defaults = serde_json::from_value(arg[2].clone())?;
                    }
                    self.revision += 1;
                }
            }
            "get" | "remove" | "open" | "available" => {
                let Some(id) = arg.as_str() else {
                    return Ok(json!({"type":"Invalid session resource sessionId"}));
                };
                match op {
                    "get" => return Ok(self.sessions.contains(id).into()),
                    "remove" => return Ok(self.sessions.remove(id).into()),
                    _ if self.sessions.contains(id) => {
                        return Ok(json!({"error":"session_resource_already_open"}));
                    }
                    "open" => {
                        self.sessions.insert(id.to_owned());
                    }
                    _ => (),
                }
            }
            _ => bail!("invalid resource operation"),
        }
        Ok(self.revision.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn staging_and_late_updates_cannot_rewrite_a_pinned_generation() -> Result<()> {
        let mut s = Resources::default();
        s.call("init", json!(1))?;
        assert_eq!(s.call("open", json!("a"))?, 0);
        let checked = s.call("check", json!([null, true]))?;
        assert_eq!(s.call("update", json!([0, false, 2]))?, 1);
        assert_eq!(
            s.call("update", json!([checked, true, 3]))?["error"],
            "resource_revision_conflict"
        );
        assert_eq!(
            s.call("open", json!("a"))?["error"],
            "session_resource_already_open"
        );
        assert_eq!(
            s.call("stats", Value::Null)?,
            json!({"revision":1,"resources":1,"sessions":1,"closed":false})
        );
        s.call("close", Value::Null)?;
        assert_eq!(s.call("stats", Value::Null)?["sessions"], 0);
        assert_eq!(
            s.call("open", Value::Null)?["error"],
            "Session resource manager is closed"
        );
        Ok(())
    }
}
