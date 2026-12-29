//! Untrusted app declarations. File, code and SDK definitions pass through
//! the same schema, dependency checks and canonical revision calculation.
mod bundle;
mod files;
mod manifest;
pub use bundle::{
    authorize_resources, export_agent_bundle, hash_agent_bundle, normalize_agent_bundle,
};
pub use manifest::{Child, Delegation, Hook, Limits, Manifest, Skill};

use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

const FILE_BYTES: usize = 64 * 1024;
const APP_BYTES: usize = 2 * 1024 * 1024;
const HOST_FEATURES: &[&str] = &[
    "instructions-skill",
    "controlled-delegation",
    "native-delegation",
    "hard-budget",
];

#[derive(Clone)]
pub struct AgentDefinition {
    manifest: Manifest,
    files: BTreeMap<String, String>,
    app_digest: String,
}

impl AgentDefinition {
    pub fn load(root: impl AsRef<Path>) -> Result<Self> {
        let (manifest, files) = files::load(root.as_ref())?;
        Self::compile(manifest, files)
    }

    /// Files are supplied as body text, never opened by path. An absent or
    /// additional path (including any unregistered resource) is an error.
    pub fn from_parts(manifest: Value, files: BTreeMap<String, String>) -> Result<Self> {
        Self::compile(Manifest::validate(manifest)?, files)
    }

    pub fn from_manifest(manifest: &Manifest, files: BTreeMap<String, String>) -> Result<Self> {
        Self::from_parts(serde_json::to_value(manifest)?, files)
    }

    fn compile(m: Manifest, mut files: BTreeMap<String, String>) -> Result<Self> {
        let mut expected = BTreeSet::from(["AGENTS.md".to_owned()]);
        if let Some(d) = &m.delegation {
            expected.extend(
                d.children
                    .iter()
                    .map(|child| format!("agents/{}/AGENTS.md", child.id)),
            );
        }
        for s in &m.skills {
            if s.delivery == "instructions-only" {
                expected.insert(format!("skills/{}/SKILL.md", s.id));
            }
        }
        ensure!(
            files.len() == expected.len(),
            "INVALID_DEFINITION missing or unregistered file"
        );
        let mut size = serde_json::to_vec(&m)?.len();
        ensure!(
            size <= FILE_BYTES,
            "INVALID_DEFINITION agent.yaml too large"
        );
        for name in &expected {
            let body = files
                .get_mut(name)
                .with_context(|| format!("INVALID_DEFINITION missing {name}"))?;
            ensure!(
                body.len() <= FILE_BYTES && !body.contains('\0') && !body.trim().is_empty(),
                "INVALID_DEFINITION invalid {name}"
            );
            *body = body.replace("\r\n", "\n").replace('\r', "\n");
            size += body.len();
        }
        ensure!(size <= APP_BYTES, "INVALID_DEFINITION app exceeds 2 MiB");
        let app_digest = crate::store::digest(&json!({"manifest":m,"files":files}))?;
        Ok(Self {
            manifest: m,
            files,
            app_digest,
        })
    }

    pub fn app_digest(&self) -> &str {
        &self.app_digest
    }
    pub fn manifest(&self) -> &Manifest {
        &self.manifest
    }

    /// Public offline view. Never include role instructions, skill text or
    /// machine locations. Effective grants and routes require a live profile.
    pub fn plan(&self) -> Value {
        let m = self.manifest();
        let admission = m
            .delegation
            .as_ref()
            .is_some_and(|d| d.limits.budget_mode == "admission");
        let roles:Vec<_> = m.delegation.iter().flat_map(|d| d.children.iter()).map(|c|json!({
            "id":c.id, "profileRef":c.profile_ref.as_ref().unwrap_or(&m.profile_ref),"tools":c.tools,"skills":c.skills,
        })).collect();
        json!({
            "id":m.id,"version":m.version,"appDigest":self.app_digest(),"profileRef":m.profile_ref,
            "loopbackOnly":m.profile_ref == "local-demo","requires":self.requirements(),"prefers":m.prefers,
            "tools":m.tools,"skills":m.skills,"mcpRefs":m.mcp_refs,"hooks":m.hooks,"roles":roles,
            "delegation":m.delegation.as_ref().map(|d|json!({"mode":d.mode,"limits":d.limits})),
            "warnings":if admission {vec!["in_flight_requests_may_exceed_estimate"]} else {vec![]}
        })
    }

    pub fn role(&self, role: Option<&str>) -> Result<Option<&Child>> {
        let Some(id) = role else {
            return Ok(None);
        };
        let child = self
            .manifest
            .delegation
            .as_ref()
            .and_then(|d| d.children.iter().find(|c| c.id == id))
            .context("POLICY_DENIED unknown child role")?;
        Ok(Some(child))
    }

    pub fn tools_for(&self, role: Option<&str>) -> Result<&[String]> {
        Ok(self.role(role)?.map_or(&self.manifest.tools, |c| &c.tools))
    }

    fn capabilities(&self, child: Option<&Child>, mcp: &BTreeMap<String, String>) -> Vec<String> {
        let m = self.manifest();
        let mut required: BTreeSet<_> = m.requires.iter().cloned().collect();
        required.insert("stream".into());
        let profile = child
            .and_then(|c| c.profile_ref.as_ref())
            .unwrap_or(&m.profile_ref);
        if profile != "local-demo" {
            required.insert("system-prompt".into());
        }
        if child.is_none() && !m.mcp_refs.is_empty() {
            required.insert("mcp".into());
        }
        for name in child.map_or(&m.tools, |c| &c.tools) {
            required.insert(
                if mcp.contains_key(name) {
                    "mcp"
                } else {
                    "callback-tools"
                }
                .into(),
            );
        }
        for s in m
            .skills
            .iter()
            .filter(|s| child.is_none_or(|c| c.skills.contains(&s.id)))
        {
            required.insert(
                if s.delivery == "native-required" {
                    "skills"
                } else {
                    "instructions-skill"
                }
                .into(),
            );
        }
        if let Some(d) = &m.delegation {
            if child.is_none() {
                if d.mode == "managed" {
                    required.insert("controlled-delegation".into());
                    required.insert("callback-tools".into());
                } else {
                    required.insert("native-delegation".into());
                }
            }
            if d.limits.budget_mode == "hard" {
                required.insert("hard-budget".into());
            }
        }
        required.into_iter().collect()
    }

    /// Before deployment resolves the MCP inventory, assume unbound tools
    /// require callbacks. Use requirements_for for actual admission.
    pub fn requirements(&self) -> Vec<String> {
        self.capabilities(None, &BTreeMap::new())
    }

    pub fn requirements_for(
        &self,
        mcp: &BTreeMap<String, String>,
        role: Option<&str>,
    ) -> Result<Vec<String>> {
        let child = self.role(role)?;
        for name in self.tools_for(role)? {
            if let Some(server) = mcp.get(name) {
                ensure!(
                    self.manifest.mcp_refs.contains(server),
                    "POLICY_DENIED undeclared MCP binding for {name}"
                );
            }
        }
        if child.is_none() {
            for server in &self.manifest.mcp_refs {
                ensure!(
                    self.manifest
                        .tools
                        .iter()
                        .any(|name| mcp.get(name) == Some(server)),
                    "BINDING_MISSING mcpRefs.{server}"
                );
            }
        }
        Ok(self.capabilities(child, mcp))
    }

    /// The calling deployment selects and verifies the referenced profile,
    /// including any role override. mcp maps authorized tool names to
    /// restricted endpoints. Never pass a whole unfiltered server as a grant.
    pub fn bundle(
        &self,
        profile: &Value,
        mcp: &BTreeMap<String, String>,
        role: Option<&str>,
    ) -> Result<Value> {
        let m = self.manifest();
        let child = self.role(role)?;
        ensure!(profile.is_object(), "INVALID_PROFILE");
        let mut profile = profile.clone();
        let mut required = if profile["requiredCapabilities"].is_null() {
            Vec::new()
        } else {
            serde_json::from_value::<Vec<String>>(profile["requiredCapabilities"].clone())?
        };
        for feature in self.requirements_for(mcp, role)? {
            if !HOST_FEATURES.contains(&feature.as_str()) && !required.contains(&feature) {
                required.push(feature);
            }
        }
        ensure!(
            !required.iter().any(|s| HOST_FEATURES.contains(&s.as_str())),
            "INVALID_PROFILE Host feature on v1 wire"
        );
        profile["requiredCapabilities"] = json!(required);
        let tools = self.tools_for(role)?.iter().map(|name|json!({"name":name,"transport":if mcp.contains_key(name) {"mcp"} else {"callback"}})).collect::<Vec<_>>();
        let skills = m
            .skills
            .iter()
            .filter(|s| {
                s.delivery == "native-required" && child.is_none_or(|c| c.skills.contains(&s.id))
            })
            .map(|s| &s.id)
            .collect::<Vec<_>>();
        let id = role.unwrap_or(&m.id);
        normalize_agent_bundle(&json!({
            "kind":"agent-kernel.agent-bundle","schemaVersion":"agent.bundle/v1",
            "id":id,"version":m.version,"displayName":id,"profile":profile,
            "capabilities":{"tools":tools,"skills":skills},
        }))
    }

    /// v1 execution fields only. The host supplies the authenticated session
    /// and fresh execution identity. No prior history or tool pairs are copied.
    pub fn materialize(
        &self,
        profile: &Value,
        mcp: &BTreeMap<String, String>,
        role: Option<&str>,
        input: &str,
    ) -> Result<Value> {
        let child = self.role(role)?;
        let bundle = self.bundle(profile, mcp, role)?;
        let mut spec = bundle["profile"].clone();
        for field in ["tools", "skills", "extensions"] {
            spec[field] = bundle["capabilities"][field].clone();
        }
        let system = spec["requiredCapabilities"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f == "system-prompt");
        if system {
            let key = role.map_or_else(|| "AGENTS.md".into(), |r| format!("agents/{r}/AGENTS.md"));
            spec["systemPrompt"] = json!(self.files[&key]);
        }
        let mut hints = Vec::new();
        for s in &self.manifest.skills {
            if s.delivery == "instructions-only" && child.is_none_or(|c| c.skills.contains(&s.id)) {
                let path = format!("skills/{}/SKILL.md", s.id);
                hints.push(json!({"source":path,"text":self.files[&path]}));
            }
        }
        spec["input"] = if hints.is_empty() {
            json!(input)
        } else {
            json!(serde_json::to_string(
                &json!({"skillReferences":hints,"userInput":input})
            )?)
        };
        Ok(spec)
    }
}
