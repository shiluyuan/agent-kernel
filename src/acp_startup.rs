//! ACP v1 replays old turns during session/load. Only session metadata can
//! contribute to this run before the host confirms the native binding.
use super::protocol_error;
use crate::acp_options::{commands, settings};
use agent_client_protocol::{Agent, Error, JsonRpcRequest, Result, v1::ConnectionTo};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::{Mutex, oneshot};

pub(super) type State = Arc<Mutex<Startup>>;

#[derive(Default)]
pub(super) struct Startup {
    pub(super) active: Option<String>,
    target: Option<String>,
    overflow: bool,
    pending: Vec<(String, Value)>,
    bytes: usize,
}

impl Startup {
    // Don't wait on the prompt channel while the SDK is dispatching a replay.
    // New sessions have no known ID yet. Buffer only bounded metadata, then
    // filter by the ID in the response. A foreign session never becomes live.
    pub(super) fn receive(&mut self, id: String, update: &Value) -> Result<bool> {
        if let Some(active) = &self.active {
            return Ok(*active == id);
        }
        if self.overflow || self.target.as_ref().is_some_and(|owner| *owner != id) {
            return Ok(false);
        }
        if is_metadata(update) {
            self.bytes += id.len() + serde_json::to_vec(update).map_err(protocol_error)?.len();
            if self.pending.len() >= 128 || self.bytes > crate::wire::FRAME_LIMIT {
                // The SDK can log notification-handler errors and continue.
                // Keep a sticky failure checked on every pre-prompt boundary.
                self.overflow = true;
                return Ok(false);
            }
            self.pending.push((id, update.clone()));
        }
        Ok(false)
    }

    fn take(&mut self) -> Vec<(String, Value)> {
        self.bytes = 0;
        std::mem::take(&mut self.pending)
    }

    pub(super) fn collect(&mut self, id: &str, options: &mut Options) -> Result<()> {
        if self.overflow {
            return Err(Error::invalid_params().data("ACP startup metadata overflow"));
        }
        self.target = Some(id.to_owned());
        options.apply(id, self.take());
        Ok(())
    }
}

pub(super) fn is_metadata(update: &Value) -> bool {
    matches!(
        update["sessionUpdate"].as_str(),
        Some("available_commands_update" | "config_option_update" | "current_mode_update")
    )
}

pub(super) fn available(settings: &Value) -> bool {
    ["models", "modes", "commands"].iter().any(|key| {
        settings[*key]
            .as_array()
            .is_some_and(|items| !items.is_empty())
    })
}

pub(super) struct Options {
    raw: Value,
    current_mode: Option<Value>,
    commands: Option<Value>,
}

impl Options {
    pub(super) fn new() -> Self {
        Self {
            raw: json!({}),
            current_mode: None,
            commands: None,
        }
    }

    pub(super) fn config(&self, category: &str) -> Option<&Value> {
        self.raw["configOptions"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|o| o["category"] == category && o["type"] == "select")
    }

    // Validate against the native catalog. The host preview is capped at
    // 256 entries and cannot be used to reject a valid later item.
    pub(super) fn offers(&self, category: &str, value: &str) -> bool {
        if let Some(config) = self.config(category) {
            return config["options"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|entry| {
                    entry["value"] == value
                        || entry["options"]
                            .as_array()
                            .is_some_and(|group| group.iter().any(|child| child["value"] == value))
                });
        }
        category == "mode"
            && self.raw["modes"]["availableModes"]
                .as_array()
                .is_some_and(|modes| modes.iter().any(|m| m["id"] == value))
    }

    pub(super) fn snapshot(&self) -> Value {
        let mut value = settings(&self.raw);
        if let Some(mode) = &self.current_mode {
            value["currentModeId"] = mode.clone();
        }
        if let Some(commands) = &self.commands {
            value["commands"] = commands.clone();
        }
        value
    }

    fn merge(&mut self, data: &Value) {
        if data["configOptions"].is_array() {
            self.raw["configOptions"] = data["configOptions"].clone();
            if self.config("mode").is_some() {
                self.current_mode = None;
            }
        }
        if data["modes"].is_object() {
            self.raw["modes"] = data["modes"].clone();
            self.current_mode = None;
        }
    }

    fn apply(&mut self, id: &str, pending: Vec<(String, Value)>) {
        for (owner, update) in pending {
            if owner != id {
                continue;
            }
            match update["sessionUpdate"].as_str() {
                Some("available_commands_update") => {
                    self.commands = Some(commands(&update)["commands"].take());
                }
                Some("current_mode_update") => self.set_mode(update["currentModeId"].clone()),
                Some("config_option_update") => self.merge(&update),
                _ => {}
            }
        }
    }

    pub(super) fn set_mode(&mut self, mode: Value) {
        self.current_mode = Some(mode);
    }

    // Snapshot queued metadata inside the ordered SDK callback. A notification
    // immediately following a reply must take precedence over that reply.
    pub(super) async fn request<R: JsonRpcRequest>(
        &mut self,
        conn: &ConnectionTo<Agent>,
        state: &State,
        id: Option<&str>,
        request: R,
    ) -> Result<String>
    where
        R::Response: serde::Serialize,
    {
        if let Some(id) = id {
            state.lock().await.collect(id, self)?;
        }
        let (tx, rx) = oneshot::channel();
        let startup = state.clone();
        conn.prepare_request(request)
            .on_receiving_result(move |result| async move {
                let _ = tx.send((result, startup.lock().await.take()));
                Ok(())
            })?;
        let (response, pending) = rx.await.map_err(protocol_error)?;
        let data = serde_json::to_value(response?).map_err(protocol_error)?;
        let id = id
            .or_else(|| data["sessionId"].as_str())
            .ok_or_else(|| Error::invalid_params().data("missing ACP session ID"))?;
        self.apply(id, pending);
        self.merge(&data);
        state.lock().await.collect(id, self)?;
        Ok(id.to_owned())
    }
}
