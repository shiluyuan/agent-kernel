//! Import model declarations into a trusted deployment before serving requests.
use super::ModelProfile;
use crate::config::Config;
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// A trusted host adapter supplies one complete snapshot per registration.
/// The kernel never calls the adapter during preview, launch or retry. A
/// provider receives neither the deployment configuration nor its credentials.
pub trait ModelProvider {
    fn snapshot(&self) -> Result<ModelSnapshot>;
}

/// A JSON-compatible provider, useful for preloaded or offline inventories.
/// A list, rather than a map, preserves duplicate names for conflict detection.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ModelSnapshot {
    pub models: Vec<ModelDeclaration>,
}

impl ModelProvider for ModelSnapshot {
    fn snapshot(&self) -> Result<ModelSnapshot> {
        Ok(self.clone())
    }
}

/// Public model names and supported reasoning efforts only. The embedding
/// host supplies the gateway separately and retains its transport settings.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ModelDeclaration {
    pub model_ref: String,
    pub model: String,
    #[serde(default)]
    pub reasoning_efforts: Vec<String>,
    #[serde(default)]
    pub default_reasoning_effort: Option<String>,
}

// Match public model references. Wire IDs may additionally have a provider
// namespace (for example, "team/review-v2"), but never a URL or path prefix.
fn identifier(name: &str) -> bool {
    name.as_bytes()
        .first()
        .is_some_and(u8::is_ascii_alphanumeric)
        && name.len() <= 512
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.' | b':' | b'@'))
}

impl Config {
    /// Register a complete provider snapshot in this Config's **global** model
    /// catalog. The named policy authorizes the import. It is not a visibility
    /// boundary. All policies retain their existing allow-lists, including
    /// empty lists that allow all configured entries. Use independent Config
    /// snapshots when two deployments must not share the same model catalog.
    ///
    /// The selected gateway must already be present and permitted. No policy,
    /// credential, environment setting or gateway is created or modified.
    /// A failed import leaves the catalog unchanged, including on name conflicts.
    ///
    /// ```
    /// use agent_kernel::{config::{Config, Input}, model::ModelSnapshot};
    /// use serde_json::json;
    /// # fn main() -> anyhow::Result<()> {
    /// // A self-contained deployment for admission only. No engine is spawned.
    /// let mut config: Config = serde_json::from_value(json!({
    ///     "workspaces":{"repo":std::env::current_dir()?},
    ///     "backends":{"codex":{"command":std::env::current_exe()?}},
    ///     "modelGateways":{"team":{"baseUrl":"https://gateway.example.invalid/v1"}},
    ///     "policies":{"review":{"workspaces":["repo"],"backends":["codex"],
    ///         "modelGateways":["team"],"modelProfiles":["fast"]}}
    /// }))?;
    /// let inventory: ModelSnapshot = serde_json::from_value(json!({"models":[{
    ///     "modelRef":"fast","model":"team/review-v2",
    ///     "reasoningEfforts":["low","medium"],"defaultReasoningEffort":"low"
    /// }]}))?;
    /// config.register_model_provider("review", "team", &inventory)?;
    /// let spec: Input = serde_json::from_value(json!({
    ///     "backend":"codex","modelRef":"fast","workspaceRef":"repo","policyRef":"review",
    ///     "executionId":"e","epoch":"1","runId":"r","sessionId":"s",
    ///     "requiredCapabilities":[],"input":"Review this change"
    /// }))?;
    /// assert_eq!(config.preview(spec.clone())["reasoningEffort"], "low");
    /// assert_eq!(config.prepare(spec)?.spec.model.as_deref(), Some("team/review-v2"));
    /// # Ok(())
    /// # }
    /// ```
    pub fn register_model_provider(
        &mut self,
        policy_ref: &str,
        gateway_ref: &str,
        provider: &dyn ModelProvider,
    ) -> Result<()> {
        let policy = self.policies.get(policy_ref).context("unknown policyRef")?;
        ensure!(identifier(gateway_ref), "invalid model gateway reference");
        let gateway = self
            .model_gateways
            .get(gateway_ref)
            .context("unknown model gateway")?;
        ensure!(
            policy.model_gateways.is_empty()
                || policy.model_gateways.iter().any(|name| name == gateway_ref),
            "model gateway not permitted"
        );
        gateway.validate()?;
        if let Some(credential) = &gateway.credential_ref {
            ensure!(
                policy.credentials.contains(credential),
                "model gateway credentialRef not permitted"
            );
            ensure!(
                self.credentials.contains_key(credential),
                "unknown credentialRef"
            );
        }

        let snapshot = provider.snapshot()?;
        ensure!(!snapshot.models.is_empty(), "empty model snapshot");
        let mut staged = BTreeMap::new();
        for declaration in snapshot.models {
            let name = declaration.model_ref;
            ensure!(identifier(&name), "invalid model reference");
            ensure!(
                policy.model_profiles.is_empty() || policy.model_profiles.contains(&name),
                "model profile not permitted"
            );
            ensure!(
                !self.model_profiles.contains_key(&name) && !staged.contains_key(&name),
                "model profile already exists"
            );
            ensure!(
                declaration.model.len() <= 512
                    && !declaration.model.contains(":/")
                    && declaration.model.split('/').all(identifier),
                "invalid provider model identifier"
            );
            let profile = ModelProfile {
                model: declaration.model,
                gateway: gateway_ref.to_owned(),
                reasoning_efforts: declaration.reasoning_efforts,
                default_reasoning_effort: declaration.default_reasoning_effort,
            };
            profile.validate()?;
            let mut seen = BTreeSet::new();
            ensure!(
                profile
                    .reasoning_efforts
                    .iter()
                    .all(|value| seen.insert(value)),
                "duplicate reasoning effort"
            );
            staged.insert(name, profile);
        }
        // No fallible validation or adapter code after this point. The
        // exclusive Config borrow prevents a concurrent reader seeing a prefix.
        self.model_profiles.append(&mut staged);
        Ok(())
    }
}

#[cfg(test)]
mod tests;
