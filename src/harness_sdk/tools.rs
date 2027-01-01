//! Associate tool observations within one SDK execution. An input is not
//! evidence of dispatch. Replayed facts must never reopen a completed call.
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;

#[derive(Default)]
pub(crate) struct Tools {
    calls: HashMap<String, Call>,
}

#[derive(Default)]
struct Call {
    name: Option<String>,
    ready: bool,
    started: bool,
    ended: bool,
    progress: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ToolResult {
    call_id: String,
    name: Option<String>,
    is_error: bool,
    host_status: Option<Status>,
    output: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Status {
    Succeeded,
    Denied,
    Failed,
    Cancelled,
    Unknown,
}

impl ToolResult {
    fn status(&self) -> &'static str {
        // DSH reports all non-successful callbacks to its SDK as an error.
        // Preserve the more specific host disposition, including uncertainty.
        match self.host_status {
            Some(Status::Denied) => "denied",
            Some(Status::Cancelled) => "cancelled",
            Some(Status::Unknown) => "unknown",
            Some(Status::Failed) => "failed",
            _ if self.is_error => "failed",
            _ => "succeeded",
        }
    }
}

impl Tools {
    pub(crate) fn result(&mut self, session: &str, mut packet: Value) -> Result<Option<Value>> {
        ensure!(
            packet["sessionId"] == session && packet.as_object().is_some_and(|o| o.len() == 3),
            "invalid SDK tool envelope"
        );
        let result: ToolResult = serde_json::from_value(packet["data"].take())
            .map_err(|_| anyhow::anyhow!("invalid SDK tool result"))?;
        let mut data = json!({"callId":result.call_id, "status":result.status()});
        if let Some(name) = result.name {
            data["name"] = Value::String(name);
        }
        data["output"] = result.output;
        self.observe("tool.completed", &mut data)
            .map(|emit| emit.then_some(data))
    }

    pub(crate) fn observe(&mut self, kind: &str, data: &mut Value) -> Result<bool> {
        let id = data["callId"].as_str().context("missing SDK call ID")?;
        ensure!(crate::bridge::bounded(id, 512), "invalid SDK call ID");
        // Keep terminal markers. Dropping one could reopen the same card. At
        // capacity, fail rather than lose evidence of a dispatched operation.
        ensure!(
            self.calls.len() < crate::policy::tool::MAX_CALLS || self.calls.contains_key(id),
            "SDK tool tracking limit"
        );
        let call = self.calls.entry(id.to_owned()).or_default();
        if call.ended {
            return Ok(false);
        }
        match kind {
            "tool.input.ready" if !call.ready && !call.started => call.ready = true,
            "tool.started" if !call.started => call.started = true,
            "tool.completed" => call.ended = true,
            "tool.progress" => {
                let message = data["message"]
                    .as_str()
                    .context("missing SDK tool progress")?;
                if !data["completed"].is_null() || !data["total"].is_null() {
                    call.progress = None;
                    return Ok(true);
                }
                if call.progress.as_deref() == Some(message) {
                    return Ok(false);
                }
                // Do not retain arbitrary legacy progress payloads.
                call.progress = (message.len() <= 4096).then(|| message.to_owned());
                return Ok(true);
            }
            _ => return Ok(false),
        }
        if let Some(name) = call.name.as_ref() {
            data["name"] = json!(name);
        } else if let Some(name) = data["name"].as_str() {
            ensure!(crate::bridge::bounded(name, 512), "invalid SDK tool name");
            call.name = Some(name.to_owned());
        } else if call.ended {
            data["name"] = json!("tool");
        }
        if call.ended {
            call.name = None;
            call.progress = None;
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result(status: &str, errored: bool) -> Value {
        json!({"op":"tool.result", "sessionId":"s", "data":{
            "callId":"same","isError":errored,"hostStatus":status,"output":"ok"
        }})
    }

    #[test]
    fn host_disposition_survives_sdk_errors() -> Result<()> {
        for status in ["succeeded", "failed", "denied", "cancelled", "unknown"] {
            for errored in [true, false] {
                let mut tools = Tools::default();
                let data = tools.result("s", result(status, errored))?.unwrap();
                let expected = if status == "succeeded" && errored {
                    "failed"
                } else {
                    status
                };
                assert_eq!(data["status"], expected);
                assert_eq!(data["name"], "tool");
                assert!(tools.result("s", result(status, !errored))?.is_none());
            }
        }
        Ok(())
    }

    #[test]
    fn one_name_one_terminal_and_no_late_input_or_progress() -> Result<()> {
        let mut tools = Tools::default();
        let mut initial = json!({"callId":"same","name":"lookup","input":{}});
        assert!(tools.observe("tool.input.ready", &mut initial)?);
        assert!(!tools.observe("tool.input.ready", &mut initial)?);
        let mut start = json!({"callId":"same","name":"renamed"});
        assert!(tools.observe("tool.started", &mut start)?);
        assert_eq!(start["name"], "lookup");
        assert!(!tools.observe("tool.started", &mut start)?);
        let mut progress = json!({"callId":"same","message":"working"});
        assert!(tools.observe("tool.progress", &mut progress)?);
        assert!(!tools.observe("tool.progress", &mut progress)?);
        let terminal = tools.result("s", result("cancelled", true))?.unwrap();
        assert_eq!(terminal["name"], "lookup");
        assert!(!tools.observe("tool.progress", &mut progress)?);
        assert!(!tools.observe("tool.started", &mut start)?);
        assert!(tools.result("other", result("unknown", false)).is_err());
        assert!(tools.result("s", result("invalid", true)).is_err());
        Ok(())
    }
}
