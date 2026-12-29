//! Profiles are created by trusted deployment code. They are intentionally
//! not deserializable from an app manifest, command line or peer frame.
use crate::capability::{Evidence, Policy, Proof, Route, known, supported};
use agent_kernel::{
    driver::{
        probe::{Report, Status},
        registry::Instance,
    },
    protocol::driver,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, path::Path, sync::Arc};

/// For Probes::new. Read with bounded memory, including large native executables.
pub fn executable_sha256(path: &Path) -> std::io::Result<[u8; 32]> {
    let mut hash = Sha256::new();
    std::io::copy(&mut std::fs::File::open(path)?, &mut hash)?;
    Ok(hash.finalize().into())
}

#[derive(Clone)]
pub struct Profile {
    pub id: String,
    pub backend: String,
    pub agent_ref: Option<String>,
    pub identity_domain: String,
    pub workspace_ref: String,
    pub policy_ref: Option<String>,
    pub model_ref: Option<String>,
    pub provider_ref: Option<String>,
    pub reasoning_effort: Option<String>,
    pub revision: String,
    pub binding_revision: String,
    pub extension_revision: String,
    pub driver_revision: String,
    pub policy_revision: String,
    pub credential_revision: String,
    pub probe_revision: String,
    grants: BTreeMap<String, Evidence>,
    registration: Option<(Arc<Instance>, Report)>,
}

impl Profile {
    /// Starts without any grants. A single atomic deployment revision may
    /// cover multiple components. Override these when independently versioned.
    pub fn new(
        id: &str,
        backend: &str,
        identity_domain: &str,
        workspace_ref: &str,
        revision: &str,
    ) -> Result<Self> {
        let result = Self {
            id: id.into(),
            backend: backend.into(),
            identity_domain: identity_domain.into(),
            workspace_ref: workspace_ref.into(),
            agent_ref: None,
            policy_ref: None,
            model_ref: None,
            provider_ref: None,
            reasoning_effort: None,
            revision: revision.into(),
            binding_revision: revision.into(),
            extension_revision: revision.into(),
            driver_revision: revision.into(),
            policy_revision: revision.into(),
            credential_revision: revision.into(),
            probe_revision: revision.into(),
            grants: BTreeMap::new(),
            registration: None,
        };
        result.validate()?;
        Ok(result)
    }

    /// Resolve a trusted, immutable registration. A successful protocol
    /// handshake is not evidence for undeclared or untested model abilities.
    pub fn from_probe(
        id: &str,
        revision: &str,
        instance: Arc<Instance>,
        report: &Report,
    ) -> Result<Self> {
        ensure!(
            report.current(&instance) && report.status == Status::Ready,
            "probe_required"
        );
        let b = instance.binding();
        let mut p = Self::new(
            id,
            &b.backend,
            &b.identity_domain,
            &b.workspace_ref,
            revision,
        )?;
        p.agent_ref = b.agent_ref.clone();
        p.policy_ref = Some(b.policy_ref.clone());
        p.policy_revision = b.policy_revision.clone();
        p.binding_revision = b.binding_revision.clone();
        p.credential_revision = b.credential_revision.clone();
        p.driver_revision = instance.release().driver_version.clone();
        p.probe_revision = report.revision.clone();
        for feature in instance.declared() {
            let proof = if report.negative.contains(feature) {
                Proof::No
            } else if report.positive.contains(feature) {
                Proof::Yes
            } else {
                Proof::Unknown
            };
            p.grant(feature, Route::Native, proof)?;
        }
        p.registration = Some((instance, report.clone()));
        Ok(p)
    }

    pub(crate) fn current(&self) -> bool {
        self.registration.as_ref().is_none_or(|(instance, report)| {
            let b = instance.binding();
            report.current(instance)
                && self.backend == b.backend
                && self.agent_ref == b.agent_ref
                && self.identity_domain == b.identity_domain
                && self.workspace_ref == b.workspace_ref
                && self.policy_ref.as_ref() == Some(&b.policy_ref)
                && self.policy_revision == b.policy_revision
                && self.credential_revision == b.credential_revision
                && self.binding_revision == b.binding_revision
                && self.driver_revision == instance.release().driver_version
        })
    }

    pub(crate) fn validate(&self) -> Result<()> {
        ensure!(driver(&self.backend).is_some(), "backend_unavailable");
        for reference in [
            &self.id,
            &self.identity_domain,
            &self.workspace_ref,
            &self.revision,
            &self.binding_revision,
            &self.extension_revision,
            &self.driver_revision,
            &self.policy_revision,
            &self.credential_revision,
            &self.probe_revision,
        ]
        .into_iter()
        .chain(self.agent_ref.iter())
        .chain(self.policy_ref.iter())
        .chain(self.model_ref.iter())
        .chain(self.provider_ref.iter())
        .chain(self.reasoning_effort.iter())
        {
            ensure!(
                !reference.trim().is_empty()
                    && reference.len() <= 512
                    && !reference.contains(char::is_control),
                "invalid deployment reference"
            );
        }
        ensure!(
            self.agent_ref.is_none()
                || matches!(self.backend.as_str(), "acp-v1" | "acp-v2" | "bridge-v1"),
            "unexpected agentRef"
        );
        Ok(())
    }

    /// Safe subset for a v1 run. No executable, environment, filesystem
    /// location, probe arguments or account material are available here.
    pub fn worker_fields(&self) -> Result<Value> {
        self.validate()?;
        ensure!(self.current(), "revision_changed");
        let policy = self.policy_ref.as_deref().context("missing policyRef")?;
        ensure!(
            self.backend != "bridge-v1" || self.agent_ref.is_some(),
            "missing agentRef"
        );
        let mut result =
            json!({"backend":self.backend,"workspaceRef":self.workspace_ref,"policyRef":policy});
        for (k, v) in [
            ("agentRef", &self.agent_ref),
            ("modelRef", &self.model_ref),
            ("providerRef", &self.provider_ref),
            ("reasoningEffort", &self.reasoning_effort),
        ] {
            if let Some(value) = v {
                result[k] = json!(value);
            }
        }
        Ok(result)
    }

    pub fn grant(&mut self, feature: &str, route: Route, proof: Proof) -> Result<()> {
        ensure!(known(feature), "unknown capability");
        if let Some((instance, report)) = &self.registration {
            ensure!(self.current(), "revision_changed");
            if route == Route::Native {
                ensure!(
                    instance.declared().iter().any(|f| f == feature),
                    "policy_denied"
                );
                ensure!(
                    !report.negative.iter().any(|f| f == feature) || proof == Proof::No,
                    "unsupported_capability"
                );
            }
        }
        self.grants.insert(
            feature.into(),
            Evidence {
                route,
                proof,
                policy: Policy::Allow,
            },
        );
        Ok(())
    }

    pub fn grant_native(&mut self, features: &[&str]) -> Result<()> {
        // An invalid batch must not partially elevate an existing profile.
        let mut next = self.clone();
        for feature in features {
            next.grant(feature, Route::Native, Proof::Yes)?;
        }
        self.grants = next.grants;
        Ok(())
    }

    pub fn deny(&mut self, feature: &str) -> Result<()> {
        ensure!(known(feature), "unknown capability");
        let mut evidence = self.evidence(feature);
        evidence.policy = Policy::Deny;
        self.grants.insert(feature.into(), evidence);
        Ok(())
    }

    /// Intersect a trusted grant with actual Worker capabilities. A peer
    /// announcement must never grant a capability or clear a policy denial.
    pub fn narrow(&mut self, enabled: &[String], probe_revision: &str) -> Result<()> {
        ensure!(!probe_revision.trim().is_empty(), "missing probe revision");
        self.probe_revision = probe_revision.into();
        let has = |feature: &str| enabled.iter().any(|e| e == feature);
        for (feature, grant) in &mut self.grants {
            let missing = match grant.route {
                Route::Native => !has(feature),
                Route::HostMcp => !has("mcp") || (self.backend == "claude" && !has("approval")),
                _ => false,
            };
            if missing {
                grant.proof = Proof::No;
            }
        }
        Ok(())
    }

    pub(crate) fn evidence(&self, feature: &str) -> Evidence {
        self.grants.get(feature).copied().unwrap_or_else(|| {
            let available = [
                Route::Native,
                Route::HostMcp,
                Route::Managed,
                Route::InstructionsOnly,
            ]
            .into_iter()
            .find(|r| supported(&self.backend, feature, *r));
            Evidence {
                route: available.unwrap_or(Route::Unavailable),
                proof: Proof::Unknown,
                // A missing grant denies available transports. Features with
                // no implementation report the more useful protocol limit.
                policy: if available.is_some() {
                    Policy::Deny
                } else {
                    Policy::Allow
                },
            }
        })
    }

    pub(crate) fn snapshot(&self) -> Value {
        let mut snapshot = json!([
            self.id,
            self.backend,
            self.agent_ref,
            self.identity_domain,
            self.workspace_ref,
            self.policy_ref,
            self.model_ref,
            self.provider_ref,
            self.reasoning_effort,
            self.grants
        ]);
        if let Some((instance, report)) = &self.registration {
            let binding = instance.binding();
            let release = instance.release();
            // A later Worker preflight may replace probe_revision. Keep the
            // original immutable registration and actual engine pin fenced.
            snapshot.as_array_mut().unwrap().push(json!([
                binding.id,
                binding.route_id,
                release.engine_version,
                release.bridge_version,
                release.executable_sha256,
                report.revision
            ]));
        }
        snapshot
    }
}
