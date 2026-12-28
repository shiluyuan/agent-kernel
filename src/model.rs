//! Provider-neutral model routing.
//!
//! A harness owns the execution protocol and session lifecycle. A model route
//! owns the provider gateway, wire model name, and the normalized thinking
//! budget. Keeping these values separate lets a conversation move between
//! Codex, Claude, and DSH while retaining the same logical history.

use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

mod provider;
pub use provider::{ModelDeclaration, ModelProvider, ModelSnapshot};

const EFFORTS: &[&str] = &["minimal", "low", "medium", "high", "xhigh", "max"];

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ModelGateway {
    /// OpenAI-compatible or Anthropic-compatible gateway base URL.
    pub base_url: String,
    /// Protocol exposed by this gateway. LiteLLM commonly exposes both
    /// `openai-responses` and `anthropic-messages` routes over one base URL.
    #[serde(default = "default_protocol")]
    pub protocol: String,
    #[serde(default)]
    pub provider: Option<String>,
    /// Non-secret environment values to add to the harness process.
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Names of secret environment variables to inherit from the kernel host.
    #[serde(default)]
    pub inherit_env: Vec<String>,
    /// Optional credential allow-list entry. The policy must explicitly allow
    /// this credential reference before its variables are inherited.
    #[serde(default)]
    pub credential_ref: Option<String>,
    /// Optional source environment variable for a provider API key. The
    /// kernel copies it only into the short-lived harness child environment.
    #[serde(default)]
    pub api_key_env: Option<String>,
}

fn default_protocol() -> String {
    "openai-responses".into()
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ModelProfile {
    /// Wire model name sent to the selected gateway.
    pub model: String,
    /// Name of a configured model gateway.
    pub gateway: String,
    #[serde(default)]
    pub reasoning_efforts: Vec<String>,
    #[serde(default)]
    pub default_reasoning_effort: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedModel {
    pub requested: String,
    pub model: String,
    pub gateway: Option<String>,
    pub provider: Option<String>,
    pub protocol: Option<String>,
    pub reasoning_effort: Option<String>,
    pub reasoning_efforts: Vec<String>,
    pub api_key_env: Option<String>,
}

impl ModelGateway {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            self.base_url.starts_with("http://") || self.base_url.starts_with("https://"),
            "model gateway baseUrl must be an http(s) URL"
        );
        ensure!(
            !self.base_url.contains('\n') && !self.base_url.contains('\r'),
            "invalid model gateway URL"
        );
        ensure!(
            matches!(
                self.protocol.as_str(),
                "openai-responses" | "openai-chat" | "anthropic-messages"
            ),
            "unsupported model gateway protocol"
        );
        for key in self.env.keys().chain(self.inherit_env.iter()) {
            ensure!(
                !key.is_empty()
                    && key
                        .bytes()
                        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_'),
                "invalid model gateway environment name"
            );
        }
        if let Some(key) = &self.api_key_env {
            ensure!(
                !key.is_empty()
                    && key
                        .bytes()
                        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_'),
                "invalid model gateway apiKeyEnv"
            );
        }
        Ok(())
    }
}

impl ModelProfile {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            !self.model.trim().is_empty(),
            "model profile model is empty"
        );
        for value in &self.reasoning_efforts {
            validate_effort(value)?;
        }
        if let Some(value) = &self.default_reasoning_effort {
            validate_effort(value)?;
            ensure!(
                self.reasoning_efforts.is_empty() || self.reasoning_efforts.contains(value),
                "default reasoning effort is not supported by model profile"
            );
        }
        Ok(())
    }
}

pub fn validate_effort(value: &str) -> Result<()> {
    ensure!(EFFORTS.contains(&value), "unsupported reasoningEffort");
    Ok(())
}

pub fn resolve(
    profiles: &BTreeMap<String, ModelProfile>,
    gateways: &BTreeMap<String, ModelGateway>,
    model_ref: Option<&str>,
    provider_ref: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
) -> Result<Option<ResolvedModel>> {
    let requested = model_ref.or(model);
    let Some(requested) = requested else {
        ensure!(effort.is_none(), "reasoningEffort requires a model");
        return Ok(None);
    };
    ensure!(!requested.trim().is_empty(), "model reference is empty");
    let profile = profiles.get(requested);
    let wire_model = profile.map(|p| p.model.as_str()).unwrap_or(requested);
    if let Some(p) = profile {
        p.validate()?;
    }
    let gateway_name = provider_ref.or_else(|| profile.map(|p| p.gateway.as_str()));
    let gateway = gateway_name
        .map(|name| {
            gateways
                .get(name)
                .ok_or_else(|| anyhow::anyhow!("unknown model gateway: {name}"))
        })
        .transpose()?;
    if let Some(g) = gateway {
        g.validate()?;
    }
    let resolved_effort =
        effort.or_else(|| profile.and_then(|p| p.default_reasoning_effort.as_deref()));
    if let Some(value) = resolved_effort {
        validate_effort(value)?;
        if let Some(p) = profile {
            ensure!(
                p.reasoning_efforts.is_empty() || p.reasoning_efforts.iter().any(|v| v == value),
                "reasoningEffort is not supported by model profile"
            );
        }
    }
    Ok(Some(ResolvedModel {
        requested: requested.to_owned(),
        model: wire_model.to_owned(),
        gateway: gateway_name.map(str::to_owned),
        provider: gateway.and_then(|g| g.provider.clone()),
        protocol: gateway.map(|g| g.protocol.clone()),
        reasoning_effort: resolved_effort.map(str::to_owned),
        reasoning_efforts: profile
            .map(|p| p.reasoning_efforts.clone())
            .unwrap_or_default(),
        api_key_env: gateway.and_then(|g| g.api_key_env.clone()),
    }))
}

pub fn catalog_for_policy(
    profiles: &BTreeMap<String, ModelProfile>,
    gateways: &BTreeMap<String, ModelGateway>,
    profile_allow: &[String],
    gateway_allow: &[String],
) -> serde_json::Value {
    let gateways = gateways
        .iter()
        .filter(|(name, _)| {
            gateway_allow.is_empty()
                || gateway_allow
                    .iter()
                    .any(|allowed| allowed.as_str() == name.as_str())
        })
        .map(|(name, gateway)| {
            (
                name.clone(),
                serde_json::json!({
                    "protocol": gateway.protocol,
                    "provider": gateway.provider,
                    "baseUrl": gateway.base_url,
                }),
            )
        })
        .collect::<serde_json::Map<_, _>>();
    let profiles = profiles
        .iter()
        .filter(|(name, profile)| {
            (profile_allow.is_empty()
                || profile_allow
                    .iter()
                    .any(|allowed| allowed.as_str() == name.as_str()))
                && (gateway_allow.is_empty()
                    || gateway_allow
                        .iter()
                        .any(|allowed| allowed == &profile.gateway))
        })
        .map(|(name, profile)| {
            (
                name.clone(),
                serde_json::json!({
                    "model": profile.model,
                    "gateway": profile.gateway,
                    "reasoningEfforts": profile.reasoning_efforts,
                    "defaultReasoningEffort": profile.default_reasoning_effort,
                }),
            )
        })
        .collect::<serde_json::Map<_, _>>();
    serde_json::json!({"gateways": gateways, "profiles": profiles})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gateway(protocol: &str) -> ModelGateway {
        ModelGateway {
            base_url: "https://llm.example.test/v1".into(),
            protocol: protocol.into(),
            provider: Some("kernel-gateway".into()),
            env: BTreeMap::new(),
            inherit_env: vec!["LITELLM_API_KEY".into()],
            credential_ref: Some("llm-key".into()),
            api_key_env: Some("LITELLM_API_KEY".into()),
        }
    }

    fn profile() -> ModelProfile {
        ModelProfile {
            model: "deepseek-v4-flash".into(),
            gateway: "litellm".into(),
            reasoning_efforts: vec!["low".into(), "medium".into(), "high".into()],
            default_reasoning_effort: Some("medium".into()),
        }
    }

    #[test]
    fn resolves_profile_and_default_effort_without_exposing_credentials() {
        let profiles = BTreeMap::from([(String::from("deepseek"), profile())]);
        let gateways = BTreeMap::from([(String::from("litellm"), gateway("openai-responses"))]);
        let resolved = resolve(&profiles, &gateways, Some("deepseek"), None, None, None)
            .expect("profile resolves")
            .expect("route exists");
        assert_eq!(resolved.model, "deepseek-v4-flash");
        assert_eq!(resolved.gateway.as_deref(), Some("litellm"));
        assert_eq!(resolved.protocol.as_deref(), Some("openai-responses"));
        assert_eq!(resolved.reasoning_effort.as_deref(), Some("medium"));
        let value = catalog_for_policy(&profiles, &gateways, &[], &[]);
        assert!(value.to_string().contains("https://llm.example.test/v1"));
        assert!(!value.to_string().contains("LITELLM_API_KEY"));
        assert!(!value.to_string().contains("llm-key"));
    }

    #[test]
    fn provider_override_and_effort_are_validated() {
        let profiles = BTreeMap::from([(String::from("deepseek"), profile())]);
        let gateways = BTreeMap::from([
            (String::from("litellm"), gateway("openai-responses")),
            (String::from("anthropic"), gateway("anthropic-messages")),
        ]);
        let resolved = resolve(
            &profiles,
            &gateways,
            Some("deepseek"),
            Some("anthropic"),
            None,
            Some("high"),
        )
        .expect("override resolves")
        .expect("route exists");
        assert_eq!(resolved.gateway.as_deref(), Some("anthropic"));
        assert_eq!(resolved.reasoning_effort.as_deref(), Some("high"));
        let error = resolve(
            &profiles,
            &gateways,
            Some("deepseek"),
            None,
            None,
            Some("turbo"),
        )
        .expect_err("unknown effort must fail");
        assert!(error.to_string().contains("unsupported reasoningEffort"));
    }

    #[test]
    fn raw_model_remains_compatible_without_a_gateway() {
        let profiles = BTreeMap::<String, ModelProfile>::new();
        let gateways = BTreeMap::<String, ModelGateway>::new();
        let resolved = resolve(&profiles, &gateways, None, None, Some("gpt-5.6-luna"), None)
            .expect("raw model resolves")
            .expect("route exists");
        assert_eq!(resolved.model, "gpt-5.6-luna");
        assert!(resolved.gateway.is_none());
    }
}
