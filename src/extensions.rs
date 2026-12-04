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
    path::{Path, PathBuf},
};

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
            Self::Tool { .. }
                if matches!(backend, "claude" | "acp-v1")
                    && has("mcp")
                    && policy.capabilities.iter().any(|x| x == "callback-tools")
                    && (backend != "claude" || has("approval"))
                    && !policy.mcp_servers.contains_key(HOST_SERVER) =>
            {
                Ok("host-mcp")
            }
            Self::Mcp { server, .. }
                if has("mcp")
                    && (backend != "claude" || has("approval"))
                    && (backend != "codex" || server["type"] != "sse") =>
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
fn instructions(path: &Path) -> Result<String> {
    use std::io::Read;
    skill_file(path)?;
    let mut files = std::fs::read_dir(path.parent().context("invalid skill directory")?)?;
    ensure!(
        files.next().transpose()?.is_some() && files.next().is_none(),
        "skill_requires_native_files"
    );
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
pub fn resolve(
    scope: Scope,
    spec: &mut Input,
    policy: &mut Policy,
    features: &[String],
) -> Result<Vec<String>> {
    if let Some(expected) = spec.extension_revision {
        ensure!(scope.revision == expected, "revision_conflict");
    }
    let mut relay = Vec::new();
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
                    relay.push(id.clone());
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
    Ok(relay)
}
