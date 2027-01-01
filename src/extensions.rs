//! Managed definitions are separate from fixed deployment policy and selected explicitly per run.
use crate::{
    config::{Input, Policy, Tool, ToolBinding},
    extension_store::Scope,
};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};

mod relay;

const SKILL_CONTENT_LIMIT: usize = 64 * 1024;
const SKILL_INDEX_LIMIT: usize = 8 * 1024;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Export {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Definition {
    Prompt {
        id: String,
        description: String,
        parts: Vec<crate::prompt::Part>,
    },
    Tool {
        id: String,
        description: String,
        input_schema: Value,
    },
    Mcp {
        id: String,
        description: String,
        server: Value,
        tools: Vec<Export>,
    },
    Skill {
        id: String,
        description: String,
        path: PathBuf,
        #[serde(default)]
        instructions_only: bool,
        #[serde(default)]
        required_tools: Vec<String>,
    },
}
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum Mutation {
    Put {
        definition: Definition,
    },
    SetEnabled {
        id: String,
        enabled: bool,
        #[serde(default, rename = "stopActive")]
        stop_active: bool,
    },
    SetBotDefaults {
        #[serde(rename = "botRef")]
        bot_ref: String,
        extensions: Vec<String>,
    },
    Remove {
        id: String,
    },
}
pub const HOST_SERVER: &str = "kernel_host";
fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
impl Definition {
    pub fn id(&self) -> &str {
        match self {
            Self::Prompt { id, .. }
            | Self::Tool { id, .. }
            | Self::Mcp { id, .. }
            | Self::Skill { id, .. } => id,
        }
    }
    pub(crate) fn names(&self) -> Vec<&str> {
        match self {
            Self::Tool { id, .. } => vec![id],
            Self::Mcp { tools, .. } => tools.iter().map(|t| t.name.as_str()).collect(),
            Self::Skill { .. } | Self::Prompt { .. } => vec![],
        }
    }
    pub(crate) fn description(&self) -> &str {
        match self {
            Self::Prompt { description, .. }
            | Self::Tool { description, .. }
            | Self::Mcp { description, .. }
            | Self::Skill { description, .. } => description,
        }
    }
    pub fn check_overlap(&self, other: &Self) -> Result<()> {
        let old = other.names();
        ensure!(
            !self
                .names()
                .iter()
                .any(|n| old.contains(n) || *n == other.id())
                && !old.contains(&self.id()),
            "duplicate exported tool name"
        );
        Ok(())
    }
    pub fn validate(&self, p: &Policy) -> Result<()> {
        let id = self.id();
        ensure!(
            valid_name(id) && id != HOST_SERVER,
            "invalid or reserved extension id"
        );
        ensure!(
            !p.tools.contains_key(id)
                && !p.mcp_servers.contains_key(id)
                && !p.skills.contains_key(id),
            "fixed policy owns extension name"
        );
        ensure!(
            !self.description().trim().is_empty() && self.description().len() <= 4096,
            "invalid description"
        );
        let mut seen = BTreeSet::new();
        for n in self.names() {
            ensure!(
                valid_name(n) && seen.insert(n) && !p.tools.contains_key(n),
                "invalid or conflicting exported tool"
            );
        }
        let schema = |s: &Value| -> Result<()> {
            ensure!(s["type"] == "object", "tool schema must describe an object");
            jsonschema::validator_for(s)
                .map_err(|_| anyhow::anyhow!("invalid tool input schema"))?;
            Ok(())
        };
        match self {
            Self::Prompt { parts, .. } => crate::prompt::validate(parts)?,
            Self::Tool { input_schema, .. } => schema(input_schema)?,
            Self::Mcp { server, tools, .. } => {
                ensure!(
                    !tools.is_empty() && tools.len() <= 64,
                    "invalid MCP export count"
                );
                crate::mcp::validate_descriptor(server)?;
                for t in tools {
                    ensure!(!t.description.trim().is_empty(), "missing tool description");
                    schema(&t.input_schema)?;
                }
            }
            Self::Skill {
                path,
                required_tools,
                ..
            } => {
                skill_file(path)?;
                ensure!(
                    required_tools.len() <= 64 && required_tools.iter().all(|s| valid_name(s)),
                    "invalid required tool"
                );
            }
        }
        Ok(())
    }
    pub(crate) fn route(
        &self,
        backend: &str,
        cap: &[String],
        policy: &Policy,
    ) -> Result<&'static str> {
        let has = |s: &str| cap.iter().any(|x| x == s);
        match self {
            Self::Prompt { .. } => Ok("user-prompt"),
            Self::Tool { .. } if has("callback-tools") => Ok("callback"),
            Self::Tool { .. } if can_relay(backend, cap, policy) => Ok("host-mcp"),
            Self::Mcp { server, .. }
                if has("mcp")
                    && (!crate::harness::mcp_requires_approval(backend) || has("approval"))
                    && (crate::harness::mcp_behavior(backend).is_ok_and(|behavior| {
                        behavior.supports_sse || server["type"] != "sse"
                    })) =>
            {
                Ok("mcp")
            }
            Self::Skill { .. } if has("skills") => Ok("native-skill"),
            Self::Skill {
                path,
                instructions_only: true,
                ..
            } if policy.capabilities.iter().any(|c| c == "skills") => {
                instructions(path)?;
                Ok("instructions")
            }
            _ => bail!("unsupported_by_engine_or_policy"),
        }
    }
}
fn can_relay(backend: &str, cap: &[String], policy: &Policy) -> bool {
    let has = |s: &str| cap.iter().any(|x| x == s);
    crate::harness::supports_host_mcp(backend)
        && has("mcp")
        && policy.capabilities.iter().any(|x| x == "callback-tools")
        && (!crate::harness::mcp_requires_approval(backend) || has("approval"))
        && !policy.mcp_servers.contains_key(HOST_SERVER)
}

fn skill_file(path: &Path) -> Result<()> {
    ensure!(
        path.is_absolute()
            && path.file_name().is_some_and(|n| n == "SKILL.md")
            && path.canonicalize().ok().as_deref() == Some(path)
            && path.is_file(),
        "skill_file_unavailable"
    );
    Ok(())
}

/// Return bounded, path-free metadata for a Skill. The full file is never read
/// while building an extension inventory.
pub fn skill_index(path: &Path) -> Result<Value> {
    skill_file(path)?;
    let metadata = fs::metadata(path)?;
    let mut references = Vec::new();
    let refs = path
        .parent()
        .context("invalid skill directory")?
        .join("references");
    if refs.is_dir() {
        for entry in fs::read_dir(&refs)? {
            let entry = entry?;
            let candidate = entry.path();
            if !candidate.is_file() || candidate.is_symlink() {
                continue;
            }
            let canonical = candidate.canonicalize()?;
            ensure!(
                canonical.starts_with(path.parent().unwrap()),
                "skill reference escaped root"
            );
            let relative = candidate
                .strip_prefix(path.parent().unwrap())
                .context("invalid skill reference")?
                .to_string_lossy()
                .replace('\\', "/");
            if relative.len() <= 256 {
                references.push(relative);
            }
            ensure!(references.len() <= 64, "too many skill references");
        }
    }
    references.sort();
    let version = read_frontmatter(path, "version")?.unwrap_or_else(|| "unversioned".into());
    Ok(json!({
        "version": version,
        "bytes": metadata.len(),
        "contentAvailable": metadata.len() <= SKILL_CONTENT_LIMIT as u64,
        "references": references,
        "maxBytes": SKILL_CONTENT_LIMIT,
    }))
}

/// Load one explicitly selected Skill document with a strict size and path
/// boundary. Callers receive content and metadata, never the host filesystem
/// path.
pub fn skill_content(path: &Path, reference: Option<&str>) -> Result<Value> {
    skill_file(path)?;
    let reference = reference.unwrap_or("SKILL.md");
    ensure!(
        !reference.is_empty()
            && reference.len() <= 256
            && !reference.starts_with('/')
            && !reference.contains('\\')
            && !reference
                .split('/')
                .any(|part| part.is_empty() || part == "." || part == ".."),
        "invalid skill reference"
    );
    ensure!(
        reference == "SKILL.md" || reference.starts_with("references/"),
        "skill reference not allowed"
    );
    let root = path
        .parent()
        .context("invalid skill directory")?
        .canonicalize()?;
    let candidate = root.join(reference);
    let canonical = candidate.canonicalize()?;
    ensure!(
        canonical.starts_with(&root) && canonical.is_file(),
        "skill reference unavailable"
    );
    let bytes = fs::metadata(&canonical)?.len();
    ensure!(
        bytes <= SKILL_CONTENT_LIMIT as u64,
        "skill content exceeds 64 KiB"
    );
    let content = fs::read_to_string(&canonical)?;
    ensure!(!content.trim().is_empty(), "skill content is empty");
    Ok(json!({
        "reference": reference,
        "content": content,
        "bytes": content.len(),
    }))
}

fn read_frontmatter(path: &Path, key: &str) -> Result<Option<String>> {
    use std::io::Read;
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(SKILL_INDEX_LIMIT as u64)
        .read_to_end(&mut bytes)?;
    let text = String::from_utf8(bytes).context("skill metadata is not UTF-8")?;
    let mut lines = text.lines();
    if lines.next() != Some("---") {
        return Ok(None);
    }
    for line in lines {
        if line == "---" {
            break;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.trim() == key
        {
            let value = value.trim().trim_matches(|c| c == '\"' || c == '\'');
            if !value.is_empty() && value.len() <= 64 {
                return Ok(Some(value.to_string()));
            }
        }
    }
    Ok(None)
}
fn instructions(path: &Path) -> Result<String> {
    use std::io::Read;
    skill_file(path)?;
    let root = path.parent().context("invalid skill directory")?;
    for entry in std::fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name();
        if name == "SKILL.md" {
            continue;
        }
        ensure!(
            name == "references" && entry.file_type()?.is_dir(),
            "skill_requires_native_files"
        );
    }
    let mut text = String::new();
    std::fs::File::open(path)?
        .take(65537)
        .read_to_string(&mut text)?;
    ensure!(
        !text.trim().is_empty() && text.len() <= 65536,
        "invalid_skill_instructions"
    );
    Ok(text)
}
#[derive(Default)]
pub(crate) struct Resolution {
    pub revision: Option<u64>,
    pub routes: Vec<(String, &'static str)>,
    pub relay: Vec<String>,
}

pub(crate) fn resolve(
    scope: Scope,
    spec: &mut Input,
    policy: &mut Policy,
    features: &[String],
) -> Result<Resolution> {
    if let Some(expected) = spec.extension_revision {
        ensure!(scope.revision == expected, "revision_conflict");
    }
    let mut resolution = Resolution {
        revision: Some(scope.revision),
        ..Default::default()
    };
    let mut needed = Vec::new();
    let mut texts = Vec::new();
    let mut prompts = Vec::new();
    let mut prompt_bytes = 0;
    for id in spec.extensions.as_deref().unwrap_or_default() {
        let entry = scope.entries.get(id).context("unknown extension")?;
        ensure!(entry.enabled, "extension_disabled");
        let def = &entry.definition;
        def.validate(policy)?;
        let route = def.route(&spec.backend, features, policy)?;
        resolution.routes.push((id.clone(), route));
        ensure!(
            !spec.prompt_values.contains_key(id) || matches!(def, Definition::Prompt { .. }),
            "unexpected_prompt_values"
        );
        match def {
            Definition::Prompt { parts, .. } => {
                let text = crate::prompt::render(parts, spec.prompt_values.get(id))?;
                prompt_bytes += text.len();
                ensure!(prompt_bytes <= 256 * 1024, "combined_prompt_limit");
                prompts.push(text);
            }
            Definition::Tool {
                id,
                description,
                input_schema,
            } => {
                let proxied = route == "host-mcp";
                if proxied {
                    resolution.relay.push(id.clone());
                }
                policy.tools.insert(
                    id.clone(),
                    Tool {
                        description: description.clone(),
                        input_schema: input_schema.clone(),
                        mcp_server: proxied.then(|| HOST_SERVER.into()),
                    },
                );
                spec.tools.push(ToolBinding {
                    name: id.clone(),
                    transport: if proxied { "mcp" } else { "callback" }.into(),
                });
            }
            Definition::Mcp {
                id, server, tools, ..
            } => {
                let mut server = server.clone();
                server["exportedTools"] = json!(def.names());
                policy.mcp_servers.insert(id.clone(), server);
                for t in tools {
                    policy.tools.insert(
                        t.name.clone(),
                        Tool {
                            description: t.description.clone(),
                            input_schema: t.input_schema.clone(),
                            mcp_server: Some(id.clone()),
                        },
                    );
                    spec.tools.push(ToolBinding {
                        name: t.name.clone(),
                        transport: "mcp".into(),
                    });
                }
            }
            Definition::Skill {
                id,
                path,
                required_tools,
                ..
            } => {
                needed.extend(required_tools.iter().cloned());
                if route == "native-skill" {
                    policy.skills.insert(id.clone(), path.clone());
                    spec.skills.push(id.clone());
                } else {
                    texts.push(json!({"skill":id,"instructions":instructions(path)?}));
                }
            }
        }
    }
    for n in needed {
        ensure!(
            spec.tools.iter().any(|t| t.name == n),
            "required_tool_not_selected"
        );
    }
    if !prompts.is_empty() {
        prompts.push(std::mem::take(&mut spec.input));
        spec.input = prompts.join("\n\n");
    }
    if !texts.is_empty() {
        let data = serde_json::to_string(&texts)?;
        ensure!(
            data.len() <= 256 * 1024,
            "combined skill instructions exceed limit"
        );
        spec.input = format!(
            "Selected skill instructions (JSON):\n{data}\n\nUser request:\n{}",
            spec.input
        );
    }
    Ok(resolution)
}
