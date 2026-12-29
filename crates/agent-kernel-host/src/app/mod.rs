//! Embedded bindings for a single trusted identity domain. The application
//! manifest cannot create a callback, authorize a tool or choose a program.
mod dispatch;
mod worker;
use crate::{
    capability::{self, CapabilityReport},
    definition::AgentDefinition,
    hooks::{Audit, Callback},
    profile::Profile,
    store::digest,
};
use anyhow::{Context, Result, ensure};
pub use dispatch::Invocation;
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    future::Future,
    sync::{Arc, Mutex, RwLock},
};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolSpec {
    pub id: String,
    pub revision: String,
    pub input_schema: Value,
    pub output_schema: Value,
    pub timeout_ms: u64,
    pub max_output_bytes: usize,
    pub write: bool,
    pub permissions: Vec<String>,
}

impl ToolSpec {
    pub fn read_only(id: &str) -> Self {
        Self {
            id: id.into(),
            revision: "1".into(),
            input_schema: json!({"type":"object"}),
            output_schema: json!(true),
            timeout_ms: 10_000,
            max_output_bytes: 64 * 1024,
            write: false,
            permissions: Vec::new(),
        }
    }
}

struct Tool {
    spec: ToolSpec,
    input: jsonschema::Validator,
    output: jsonschema::Validator,
    callback: Callback,
}

type Policy = Arc<dyn Fn(&str, &Value) -> bool + Send + Sync>;

pub struct AppBuilder {
    definition: AgentDefinition,
    profiles: BTreeMap<String, Profile>,
    tools: BTreeMap<String, Tool>,
    mcp: BTreeMap<String, String>,
    hooks: BTreeMap<String, Callback>,
    skills: BTreeSet<String>,
    permissions: BTreeSet<String>,
    policy: Option<Policy>,
}

impl AppBuilder {
    pub fn new(definition: AgentDefinition) -> Self {
        Self {
            definition,
            profiles: BTreeMap::new(),
            tools: BTreeMap::new(),
            mcp: BTreeMap::new(),
            hooks: BTreeMap::new(),
            skills: BTreeSet::new(),
            permissions: BTreeSet::new(),
            policy: None,
        }
    }

    pub fn profile(&mut self, profile: Profile) -> Result<&mut Self> {
        profile.validate()?;
        ensure!(
            !self.profiles.contains_key(&profile.id),
            "DUPLICATE_PROFILE {}",
            profile.id
        );
        self.profiles.insert(profile.id.clone(), profile);
        Ok(self)
    }

    pub fn allow_skill(&mut self, id: &str) -> Result<&mut Self> {
        ensure!(
            self.definition.manifest().skills.iter().any(|s| s.id == id),
            "POLICY_DENIED undeclared skill {id}"
        );
        ensure!(self.skills.insert(id.into()), "DUPLICATE_BINDING {id}");
        Ok(self)
    }

    pub fn grant(&mut self, permission: &str) -> &mut Self {
        self.permissions.insert(permission.into());
        self
    }

    /// Run before any hook and again on every replacement argument set.
    pub fn policy<F: Fn(&str, &Value) -> bool + Send + Sync + 'static>(
        &mut self,
        check: F,
    ) -> &mut Self {
        self.policy = Some(Arc::new(check));
        self
    }

    pub fn hook<F, Fut>(&mut self, name: &str, callback: F) -> Result<&mut Self>
    where
        F: Fn(Value) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Value>> + Send + 'static,
    {
        ensure!(!self.hooks.contains_key(name), "DUPLICATE_BINDING {name}");
        ensure!(
            self.definition
                .manifest()
                .hooks
                .iter()
                .any(|h| h.handler_ref == name),
            "POLICY_DENIED undeclared hook {name}"
        );
        self.hooks.insert(name.into(), Callback::new(callback));
        Ok(self)
    }

    pub fn tool<F, Fut>(&mut self, spec: ToolSpec, callback: F) -> Result<&mut Self>
    where
        F: Fn(Value) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Value>> + Send + 'static,
    {
        let name = spec.id.clone();
        ensure!(!self.tools.contains_key(&name), "DUPLICATE_BINDING {name}");
        ensure!(
            self.definition.manifest().tools.contains(&name),
            "POLICY_DENIED undeclared tool {name}"
        );
        ensure!(
            (1..=60_000).contains(&spec.timeout_ms)
                && (1..=512 * 1024).contains(&spec.max_output_bytes)
                && !spec.revision.trim().is_empty()
                && spec.revision.len() <= 256,
            "INVALID_TOOL {name}"
        );
        let input = jsonschema::validator_for(&spec.input_schema)
            .map_err(|_| anyhow::anyhow!("INVALID_TOOL {name}.inputSchema"))?;
        let output = jsonschema::validator_for(&spec.output_schema)
            .map_err(|_| anyhow::anyhow!("INVALID_TOOL {name}.outputSchema"))?;
        self.tools.insert(
            name,
            Tool {
                spec,
                input,
                output,
                callback: Callback::new(callback),
            },
        );
        Ok(self)
    }

    /// Adapter for one pre-authorized tool on a managed server. No ambient
    /// server capability or connection string ever reaches the application.
    pub fn mcp_tool<F, Fut>(
        &mut self,
        server: &str,
        spec: ToolSpec,
        callback: F,
    ) -> Result<&mut Self>
    where
        F: Fn(Value) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Value>> + Send + 'static,
    {
        ensure!(
            self.definition
                .manifest()
                .mcp_refs
                .iter()
                .any(|r| r == server),
            "POLICY_DENIED undeclared MCP server"
        );
        let name = spec.id.clone();
        self.tool(spec, callback)?;
        self.mcp.insert(name, server.into());
        Ok(self)
    }

    fn requirements(&self, role: Option<&str>) -> Result<Vec<String>> {
        let mut features = self.definition.requirements_for(&self.mcp, role)?;
        // Even MCP-backed bindings are exposed to the Worker as individually
        // guarded callbacks, never as an unrestricted server connection.
        if !self.definition.tools_for(role)?.is_empty()
            && !features.iter().any(|f| f == "callback-tools")
        {
            features.push("callback-tools".into());
        }
        Ok(features)
    }

    pub fn build(self) -> Result<ResolvedApp> {
        let m = self.definition.manifest();
        for name in &m.tools {
            let t = self
                .tools
                .get(name)
                .with_context(|| format!("BINDING_MISSING tools.{name}"))?;
            ensure!(
                !t.spec.write || self.policy.is_some(),
                "BINDING_MISSING write policy {name}"
            );
            for p in &t.spec.permissions {
                ensure!(
                    self.permissions.contains(p),
                    "POLICY_DENIED {name} requires {p}"
                );
            }
        }
        for h in &m.hooks {
            ensure!(
                self.hooks.contains_key(&h.handler_ref),
                "BINDING_MISSING hooks.{}",
                h.handler_ref
            );
        }
        for skill in &m.skills {
            ensure!(
                self.skills.contains(&skill.id),
                "BINDING_MISSING skills.{}",
                skill.id
            );
        }
        let domain = &self
            .profiles
            .get(&m.profile_ref)
            .with_context(|| format!("BINDING_MISSING profileRef.{}", m.profile_ref))?
            .identity_domain;
        let mut reports = BTreeMap::new();
        for role in std::iter::once(None).chain(
            m.delegation
                .iter()
                .flat_map(|d| d.children.iter().map(|c| Some(c.id.as_str()))),
        ) {
            let profile_ref = self
                .definition
                .role(role)?
                .and_then(|c| c.profile_ref.as_deref())
                .unwrap_or(&m.profile_ref);
            let profile = self
                .profiles
                .get(profile_ref)
                .with_context(|| format!("BINDING_MISSING profileRef.{profile_ref}"))?;
            ensure!(
                profile.identity_domain == *domain,
                "POLICY_DENIED cross-domain profile"
            );
            let report = capability::preflight(
                profile,
                self.definition.app_digest(),
                &m.requires,
                &m.prefers,
                &self.requirements(role)?,
                None,
            )?;
            report.ensure_ready()?;
            // Child events are private. A Claude tool approval would have no
            // authorized consumer and would hang until the child deadline.
            ensure!(
                role.is_none()
                    || profile.backend != "claude"
                    || self.definition.tools_for(role)?.is_empty(),
                "UNSUPPORTED_CAPABILITY child tool approval"
            );
            reports.insert(role.unwrap_or_default().to_string(), report);
        }
        let revision = digest(&json!([
            self.definition.app_digest(),
            reports,
            self.mcp,
            self.permissions,
            self.tools.values().map(|t| &t.spec).collect::<Vec<_>>()
        ]))?;
        Ok(ResolvedApp {
            inner: Arc::new(Snapshot {
                profiles: RwLock::new(self.profiles.clone()),
                bindings: self,
                reports,
                revision,
                replay: Mutex::default(),
                audit: Mutex::default(),
                revoked: std::sync::atomic::AtomicBool::new(false),
            }),
        })
    }
}

struct Snapshot {
    bindings: AppBuilder,
    reports: BTreeMap<String, CapabilityReport>,
    revision: String,
    profiles: RwLock<BTreeMap<String, Profile>>,
    revoked: std::sync::atomic::AtomicBool,
    replay: Mutex<BTreeMap<String, dispatch::Entry>>,
    audit: Mutex<Vec<Audit>>,
}

#[derive(Clone)]
pub struct ResolvedApp {
    inner: Arc<Snapshot>,
}

impl ResolvedApp {
    pub fn definition(&self) -> &AgentDefinition {
        &self.inner.bindings.definition
    }
    pub fn revision(&self) -> &str {
        &self.inner.revision
    }
    pub fn report(&self, role: Option<&str>) -> Result<&CapabilityReport> {
        self.definition().role(role)?;
        self.inner
            .reports
            .get(role.unwrap_or_default())
            .context("POLICY_DENIED")
    }
    pub fn revoke(&self) {
        self.inner
            .revoked
            .store(true, std::sync::atomic::Ordering::Release);
    }
    /// Updating the trusted catalog does not silently update the preflight.
    pub fn refresh_profile(&self, profile: Profile) -> Result<()> {
        profile.validate()?;
        let mut profiles = self.inner.profiles.write().unwrap();
        ensure!(profiles.contains_key(&profile.id), "PROFILE_UNKNOWN");
        profiles.insert(profile.id.clone(), profile);
        Ok(())
    }
    pub fn check(&self, role: Option<&str>) -> Result<()> {
        ensure!(
            !self
                .inner
                .revoked
                .load(std::sync::atomic::Ordering::Acquire),
            "POLICY_DENIED revoked"
        );
        let report = self.report(role)?;
        let profiles = self.inner.profiles.read().unwrap();
        let profile = &profiles[&report.profile_ref];
        let d = self.definition();
        let current = capability::preflight(
            profile,
            d.app_digest(),
            &d.manifest().requires,
            &d.manifest().prefers,
            &self.requirements(role)?,
            Some(report),
        )?;
        ensure!(
            current.revisions == report.revisions,
            "PROFILE_REVISION_CHANGED rebuild application"
        );
        current.ensure_ready()
    }
    pub fn profile(&self, role: Option<&str>) -> Result<Profile> {
        self.check(role)?;
        let report = self.report(role)?;
        Ok(self.inner.bindings.profiles[&report.profile_ref].clone())
    }
    pub fn mcp_tools(&self) -> &BTreeMap<String, String> {
        &self.inner.bindings.mcp
    }
    pub fn audit(&self) -> Vec<Audit> {
        self.inner.audit.lock().unwrap().clone()
    }
}

/// Only fully resolved snapshots can be installed. Keep version history so
/// rolling back and publishing again cannot mutate an existing version.
#[derive(Default)]
pub struct AppSlot {
    current: Option<ResolvedApp>,
    versions: BTreeMap<(String, String), String>,
}

impl AppSlot {
    pub fn current(&self) -> Option<ResolvedApp> {
        self.current.clone()
    }
    pub fn install(&mut self, builder: AppBuilder) -> Result<ResolvedApp> {
        let app = builder.build()?;
        let d = app.definition();
        let key = (d.manifest().id.clone(), d.manifest().version.clone());
        ensure!(
            self.versions.get(&key).is_none_or(|v| v == d.app_digest()),
            "VERSION_CONFLICT increment version"
        );
        self.versions.insert(key, d.app_digest().into());
        self.current = Some(app.clone());
        Ok(app)
    }
}
