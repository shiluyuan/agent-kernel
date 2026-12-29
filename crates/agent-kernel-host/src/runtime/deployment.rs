//! The operator supplies this file separately from the app directory. It is
//! never discovered from agent.yaml or populated with the caller's environment.
use super::*;
use crate::capability::{Proof, Route};
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Deployment {
    pub id: String,
    pub owner: String,
    pub config: PathBuf,
    pub backend: String,
    pub identity_domain: String,
    pub revision: String,
    pub workspace_ref: String,
    pub policy_ref: String,
    pub agent_ref: Option<String>,
    pub model_ref: Option<String>,
    pub provider_ref: Option<String>,
    pub reasoning_effort: Option<String>,
    pub grants: BTreeMap<String, Route>,
    #[serde(default)]
    pub tools: Vec<String>,
    #[serde(default)]
    pub mcp_tools: BTreeMap<String, String>,
    #[serde(default)]
    pub hooks: Vec<String>,
    #[serde(default)]
    pub skills: Vec<String>,
    #[serde(default)]
    pub child_profiles: Vec<ChildProfile>,
}

/// A second engine for a declared child. It shares the trust domain,
/// credential boundary and config of its deployment. No nested delegates.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChildProfile {
    pub id: String,
    pub backend: String,
    pub revision: String,
    pub workspace_ref: String,
    pub policy_ref: String,
    pub agent_ref: Option<String>,
    pub model_ref: Option<String>,
    pub provider_ref: Option<String>,
    pub reasoning_effort: Option<String>,
    pub grants: BTreeMap<String, Route>,
}
impl Deployment {
    pub fn resolve(&self, definition: &AgentDefinition) -> Result<(Profile, Config)> {
        ensure!(self.config.is_absolute(), "INVALID_CONFIG");
        ensure!(
            self.id != "local-demo" && definition.manifest().profile_ref == self.id,
            "PROFILE_MISMATCH"
        );
        let bytes = std::fs::read(&self.config)?;
        let config = Config::from_reader(bytes.as_slice())?;
        let mut profile = ChildProfile {
            id: self.id.clone(),
            backend: self.backend.clone(),
            revision: self.revision.clone(),
            workspace_ref: self.workspace_ref.clone(),
            policy_ref: self.policy_ref.clone(),
            agent_ref: self.agent_ref.clone(),
            model_ref: self.model_ref.clone(),
            provider_ref: self.provider_ref.clone(),
            reasoning_effort: self.reasoning_effort.clone(),
            grants: self.grants.clone(),
        }
        .resolve(&self.identity_domain)?;
        use sha2::Digest;
        profile.binding_revision = format!("{:x}", sha2::Sha256::digest(&bytes));
        Ok((profile, config))
    }

    pub(crate) fn bind_children(
        &self,
        builder: &mut AppBuilder,
        definition: &AgentDefinition,
        parent: &Profile,
    ) -> Result<()> {
        for item in &self.child_profiles {
            ensure!(
                item.id != "local-demo"
                    && item.id != parent.id
                    && definition
                        .manifest()
                        .delegation
                        .iter()
                        .flat_map(|d| &d.children)
                        .any(|c| c.profile_ref.as_ref() == Some(&item.id)),
                "PROFILE_MISMATCH"
            );
            let mut profile = item.resolve(&self.identity_domain)?;
            profile
                .binding_revision
                .clone_from(&parent.binding_revision);
            builder.profile(profile)?;
        }
        Ok(())
    }
}

impl ChildProfile {
    fn resolve(&self, domain: &str) -> Result<Profile> {
        let mut profile = Profile::new(
            &self.id,
            &self.backend,
            domain,
            &self.workspace_ref,
            &self.revision,
        )?;
        profile.policy_ref = Some(self.policy_ref.clone());
        profile.agent_ref = self.agent_ref.clone();
        profile.model_ref = self.model_ref.clone();
        profile.provider_ref = self.provider_ref.clone();
        profile.reasoning_effort = self.reasoning_effort.clone();
        for (key, route) in &self.grants {
            profile.grant(key, *route, Proof::Yes)?;
        }
        Ok(profile)
    }
}

pub fn demo(definition: &AgentDefinition) -> Result<(Profile, Config)> {
    let exe = std::env::current_exe()?;
    let bin = if exe.file_stem().is_some_and(|s| s == "agent-kernel-host") {
        exe
    } else {
        std::env::var_os("AGENT_KERNEL_HOST")
            .map(PathBuf::from)
            .context("set AGENT_KERNEL_HOST to the installed binary")?
    };
    ensure!(bin.is_absolute(), "expected absolute Host path");
    let m = definition.manifest();
    ensure!(
        m.profile_ref == "local-demo",
        "BINDING_MISSING profileRef.{}",
        m.profile_ref
    );
    ensure!(
        m.tools.is_empty()
            && m.mcp_refs.is_empty()
            && m.skills.is_empty()
            && m.hooks.is_empty()
            && m.delegation.is_none(),
        "POLICY_DENIED loopback is text only"
    );
    let mut profile = Profile::new("local-demo", "bridge-v1", "loopback", "demo", "echo-v1")?;
    profile.policy_ref = Some("demo".into());
    profile.agent_ref = Some("echo".into());
    profile.grant_native(&["stream"])?;
    let config = serde_json::from_value(json!({
        "workspaces":{"demo":std::env::temp_dir().canonicalize()?},
        "policies":{"demo":{"backends":["bridge-v1"],"workspaces":["demo"],"bridgeAgents":["echo"],"capabilities":["stream"]}},
        "backends":{},"bridgeAgents":{"echo":{"program":{"command":bin,"args":["echo-bridge"]},"capabilities":["stream"]}},
        "timeoutSeconds":20
    }))?;
    Ok((profile, config))
}
