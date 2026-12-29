use super::effort::validate_effort;
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Debug, Default, PartialEq, Eq, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Protocol {
    #[default]
    #[serde(alias = "openai-responses")]
    Responses,
    #[serde(alias = "openai-chat")]
    ChatCompletions,
    #[serde(alias = "anthropic-messages")]
    Messages,
}
#[derive(Clone, Copy, Serialize, Deserialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Auth {
    Bearer,
    XApiKey,
}

/// A trusted host binds this selection once per turn. No credential material
/// is parsed, stored or returned by the protocol engine.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Route {
    pub model: String,
    pub protocol: Protocol,
    pub max_tokens: u64,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub thinking_mode: Option<String>,
    #[serde(default)]
    pub official_openai: bool,
    #[serde(default = "strict")]
    pub strict_tools: bool,
    #[serde(default)]
    pub allow_done: bool,
}
fn strict() -> bool {
    true
}
impl Route {
    pub fn new(model: impl Into<String>, protocol: Protocol, max_tokens: u64) -> Self {
        Self {
            model: model.into(),
            protocol,
            max_tokens,
            effort: None,
            thinking_mode: None,
            official_openai: false,
            strict_tools: true,
            allow_done: false,
        }
    }
    /// Bind the output of [crate::model::resolve] without passing gateway URLs,
    /// credential references or environment names to the protocol adapter.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn from_resolved(model: &crate::model::ResolvedModel, max_tokens: u64) -> Result<Self> {
        let name = model
            .protocol
            .as_deref()
            .context("missing gateway protocol")?;
        let protocol = serde_json::from_value(Value::from(name))?;
        let mut route = Self::new(&model.model, protocol, max_tokens);
        route.effort = model.reasoning_effort.clone();
        route.validate()?;
        Ok(route)
    }

    pub fn validate(&self) -> Result<()> {
        ensure!(
            !self.model.trim().is_empty() && self.max_tokens > 0 && self.max_tokens < 1 << 53,
            "invalid provider route"
        );
        if let Some(e) = &self.effort {
            validate_effort(e)?
        }
        if let Some(m) = self.thinking_mode.as_deref() {
            ensure!(
                self.protocol == Protocol::Messages && matches!(m, "adaptive" | "budget"),
                "invalid thinking mode"
            );
        }
        Ok(())
    }
    pub(super) fn bind(&self, body: &mut Value, tools: &[Value]) -> Result<()> {
        self.validate()?;
        ensure!(
            body["model"] == self.model && body["stream"] == true,
            "unexpected model or stream mode"
        );
        let key = if self.protocol == Protocol::Messages {
            "max_tokens"
        } else {
            "max_output_tokens"
        };
        let limit = if body[key].is_null() && self.protocol != Protocol::Messages {
            self.max_tokens
        } else {
            body[key]
                .as_u64()
                .filter(|n| *n > 0 && *n < 1 << 53)
                .context("invalid token limit")?
                .min(self.max_tokens)
        };
        body[key] = limit.into();
        if self.protocol == Protocol::Responses {
            body["tools"] = Value::Array(tools.to_vec());
            if let Some(effort) = &self.effort {
                if !body["reasoning"].is_object() {
                    body["reasoning"] = json!({});
                }
                body["reasoning"]["effort"] = effort.clone().into();
            }
        }
        Ok(())
    }
}

impl Protocol {
    pub fn path(self) -> &'static str {
        match self {
            Self::Responses => "responses",
            Self::ChatCompletions => "chat/completions",
            Self::Messages => "messages",
        }
    }
    pub fn transport(self, origin: &str, auth: Option<Auth>) -> Result<Value> {
        let messages = self == Self::Messages;
        let auth = auth.unwrap_or(if messages && origin == "https://api.anthropic.com" {
            Auth::XApiKey
        } else {
            Auth::Bearer
        });
        ensure!(
            messages || auth == Auth::Bearer,
            "invalid protocol authentication"
        );
        let mut headers = json!({"content-type":"application/json"});
        if messages {
            headers["anthropic-version"] = "2023-06-01".into();
        }
        Ok(
            json!({"path":self.path(),"auth":auth,"headers":headers,"officialOpenai":origin=="https://api.openai.com"}),
        )
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[test]
fn resolved_profile_drives_wire_request_without_credentials() -> Result<()> {
    let model = crate::model::resolve(
        &serde_json::from_value(json!({"quick":{
            "model":"wire-id", "gateway":"local", "reasoningEfforts":["low","high"],
            "defaultReasoningEffort":"low"
        }}))?,
        &serde_json::from_value(json!({"local":{
            "baseUrl":"https://relay.example/v1", "protocol":"openai-chat",
            "apiKeyEnv":"RELAY_SECRET"
        }}))?,
        Some("quick"),
        None,
        None,
        None,
    )?
    .unwrap();
    let route = Route::from_resolved(&model, 512)?;
    assert_eq!(route.protocol, Protocol::ChatCompletions);
    assert!(!serde_json::to_string(&route)?.contains("RELAY_SECRET"));
    let mut gateway = super::Gateway::new(route)?;
    let body = gateway.prepare(
        json!({"model":"wire-id","input":"test","stream":true,"max_output_tokens":4096}),
        vec![],
        "",
        false,
    )?;
    assert_eq!(body["reasoning_effort"], "low");
    assert_eq!(body["max_tokens"], 512);
    Ok(())
}
