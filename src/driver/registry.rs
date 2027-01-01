//! A registration is a snapshot of one authorized deployment in Worker
//! configuration. Replacing it also replaces its probe slot, even if names
//! are reused. The registry never launches processes during discovery.
use crate::{
    catalog::executable,
    config::{Config, Program},
};
use anyhow::{Context, Result, ensure};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::sync::Mutex;
use uuid::Uuid;

#[derive(Clone)]
pub struct Release {
    pub engine_version: String,
    pub executable_sha256: [u8; 32],
    pub driver_version: String,
    pub bridge_version: Option<String>,
}

/// Trusted references only. Route and revision fields are cache boundaries,
/// not permissions inherited from another instance with the same name.
#[derive(Clone)]
pub struct Binding {
    pub id: String,
    pub backend: String,
    pub agent_ref: Option<String>,
    pub identity_domain: String,
    pub workspace_ref: String,
    pub policy_ref: String,
    pub policy_revision: String,
    pub credential_revision: String,
    pub binding_revision: String,
    pub route_id: String,
}

pub struct Instance {
    binding: Binding,
    release: Release,
    declared: Vec<String>,
    pub(super) program: Program,
    pub(super) generation: Uuid,
    pub(super) slot: Mutex<Option<super::probe::Report>>,
    active: AtomicBool,
}

impl Instance {
    pub fn binding(&self) -> &Binding {
        &self.binding
    }
    pub fn release(&self) -> &Release {
        &self.release
    }
    pub fn declared(&self) -> &[String] {
        &self.declared
    }
    pub fn active(&self) -> bool {
        self.active.load(Ordering::Acquire)
    }
    pub fn executable(&self) -> &Path {
        &self.program.command
    }
}

/// Public, passive information. Excludes command, environment, account,
/// permissions, absolute paths and credentials. Installed is not certified.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry<'a> {
    pub id: &'a str,
    pub backend: &'a str,
    pub installed: bool,
    pub engine_version: &'a str,
    pub os: &'static str,
    pub arch: &'static str,
    pub declared: &'a [String],
}

#[derive(Default)]
pub struct Registry {
    entries: BTreeMap<(String, String), Arc<Instance>>,
}

impl Registry {
    /// A failed registration leaves the old snapshot untouched. Revoke an
    /// authorization separately if it must not survive a failed upgrade.
    pub fn register(
        &mut self,
        config: &Config,
        binding: Binding,
        release: Release,
    ) -> Result<Arc<Instance>> {
        let b = &binding;
        for field in [
            &b.id,
            &b.backend,
            &b.identity_domain,
            &b.workspace_ref,
            &b.policy_ref,
            &b.policy_revision,
            &b.credential_revision,
            &b.binding_revision,
            &b.route_id,
            &release.engine_version,
            &release.driver_version,
        ]
        .into_iter()
        .chain(b.agent_ref.iter())
        .chain(release.bridge_version.iter())
        {
            ensure!(
                !field.trim().is_empty() && field.len() <= 512 && !field.contains(char::is_control),
                "invalid driver registration reference"
            );
        }
        // Use the same policy, workspace, named-agent and bridge filters as
        // kernel.catalog. Neither the index nor the report is a launch plan.
        let catalog = config.catalog(&b.policy_ref, &b.workspace_ref)?;
        let row = catalog["backends"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["backend"] == b.backend && v["agentRef"].as_str() == b.agent_ref.as_deref())
            .context("driver instance not authorized")?;
        let source = crate::harness::program_source(&b.backend)?;
        let program = match (source, b.agent_ref.as_ref()) {
            (crate::harness::ProgramSource::BridgeAgent, Some(name)) => {
                config.bridge_agents.get(name).map(|v| &v.program)
            }
            (crate::harness::ProgramSource::AcpAgent, Some(name)) => config.acp_agents.get(name),
            // ACP agentRef is an optional named override. Keep the legacy
            // backend executable path valid when no named agent is selected.
            (crate::harness::ProgramSource::AcpAgent, None)
            | (crate::harness::ProgramSource::Backend, None) => config.backends.get(&b.backend),
            _ => None,
        }
        .context("driver program not configured")?;
        ensure!(
            program.command.is_absolute(),
            "driver program must use an absolute path"
        );
        if crate::harness::requires_bridge_version(&b.backend)? {
            ensure!(release.bridge_version.is_some(), "missing bridge version");
        }
        let declared = serde_json::from_value(row["capabilities"].clone())?;
        let key = (b.identity_domain.clone(), b.id.clone());
        let instance = Arc::new(Instance {
            program: program.clone(),
            binding,
            release,
            declared,
            slot: Mutex::new(None),
            generation: Uuid::new_v4(),
            active: AtomicBool::new(true),
        });
        if let Some(old) = self.entries.insert(key, instance.clone()) {
            old.active.store(false, Ordering::Release);
        }
        Ok(instance)
    }

    pub fn revoke(&mut self, domain: &str, id: &str) {
        if let Some(old) = self.entries.remove(&(domain.into(), id.into())) {
            old.active.store(false, Ordering::Release);
        }
    }

    pub fn catalog(&self, domain: &str, workspace_ref: &str) -> Vec<Entry<'_>> {
        self.entries
            .values()
            .filter(|i| {
                i.binding.identity_domain == domain && i.binding.workspace_ref == workspace_ref
            })
            .map(|i| Entry {
                id: &i.binding.id,
                backend: &i.binding.backend,
                installed: executable(i.executable()),
                engine_version: &i.release.engine_version,
                os: std::env::consts::OS,
                arch: std::env::consts::ARCH,
                declared: &i.declared,
            })
            .collect()
    }
}
