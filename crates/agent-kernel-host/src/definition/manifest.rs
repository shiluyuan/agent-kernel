use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeSet, sync::LazyLock};
use yaml_rust2::scanner::{Scanner, Token, TokenType};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Manifest {
    pub api_version: String,
    pub id: String,
    pub version: String,
    pub profile_ref: String,
    #[serde(default)]
    pub requires: Vec<String>,
    #[serde(default)]
    pub prefers: Vec<String>,
    #[serde(default)]
    pub tools: Vec<String>,
    #[serde(default)]
    pub mcp_refs: Vec<String>,
    #[serde(default)]
    pub skills: Vec<Skill>,
    #[serde(default)]
    pub hooks: Vec<Hook>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation: Option<Delegation>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Hook {
    pub event: String,
    pub handler_ref: String,
    pub timeout_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Skill {
    pub id: String,
    pub delivery: String,
    pub required_tools: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Delegation {
    pub mode: String,
    pub limits: Limits,
    pub children: Vec<Child>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Child {
    pub id: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_ref: Option<String>,
    pub tools: Vec<String>,
    pub skills: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Limits {
    pub max_depth: u32,
    pub max_children: u32,
    pub max_parallel: u32,
    pub timeout_ms: u64,
    pub token_budget: u64,
    #[serde(default = "admission")]
    pub budget_mode: String,
}

fn admission() -> String {
    "admission".into()
}

static SCHEMA: LazyLock<jsonschema::Validator> = LazyLock::new(|| {
    let schema: Value = serde_json::from_str(include_str!(
        "../../../../docs/contracts/agent-app.schema.json"
    ))
    .expect("bundled manifest schema");
    jsonschema::validator_for(&schema).expect("valid bundled schema")
});

/// Scan before deserialization. Alias expansion and implicit merge semantics
/// are not part of this format. serde_yaml::Value rejects duplicate map keys.
fn parse_yaml(raw: &str) -> Result<Value> {
    ensure!(
        raw.len() <= super::FILE_BYTES && !raw.contains('\0'),
        "INVALID_DEFINITION agent.yaml size or NUL"
    );
    let mut scanner = Scanner::new(raw.chars());
    let mut depth = 0_usize;
    for Token(mark, kind) in scanner.by_ref() {
        match kind {
            TokenType::Alias(_)
            | TokenType::Anchor(_)
            | TokenType::Tag(..)
            | TokenType::TagDirective(..)
            | TokenType::VersionDirective(..) => bail!(
                "INVALID_DEFINITION agent.yaml line {} tags and aliases forbidden",
                mark.line()
            ),
            TokenType::BlockMappingStart
            | TokenType::BlockSequenceStart
            | TokenType::FlowSequenceStart
            | TokenType::FlowMappingStart => {
                depth += 1;
                ensure!(
                    depth <= 12,
                    "INVALID_DEFINITION agent.yaml nesting too deep"
                );
            }
            TokenType::BlockEnd | TokenType::FlowMappingEnd | TokenType::FlowSequenceEnd => {
                depth = depth.saturating_sub(1)
            }
            _ => {}
        }
    }
    ensure!(
        scanner.get_error().is_none(),
        "INVALID_DEFINITION agent.yaml syntax"
    );
    let parsed: serde_yaml::Value = serde_yaml::from_str(raw).map_err(|e| {
        let line = e.location().map(|l| l.line()).unwrap_or(1);
        anyhow::anyhow!("INVALID_DEFINITION agent.yaml line {line} invalid syntax or duplicate key")
    })?;
    serde_json::to_value(parsed)
        .context("INVALID_DEFINITION agent.yaml expected JSON-compatible data")
}

impl Manifest {
    pub(super) fn parse(raw: &str) -> Result<Self> {
        Self::validate(parse_yaml(raw)?)
    }

    pub(super) fn validate(value: Value) -> Result<Self> {
        ensure!(
            serde_json::to_vec(&value)?.len() <= super::FILE_BYTES,
            "INVALID_DEFINITION agent.yaml too large"
        );
        if let Err(err) = SCHEMA.validate(&value) {
            // Do not include arbitrary supplied values in CLI and remote diagnostics.
            bail!(
                "INVALID_DEFINITION agent.yaml{} failed {}",
                err.instance_path(),
                err.schema_path()
            );
        }
        let m: Self =
            serde_json::from_value(value).context("INVALID_DEFINITION agent.yaml field type")?;
        ensure!(m.version.len() <= 64, "INVALID_DEFINITION version");
        for feature in &m.requires {
            ensure!(
                !m.prefers.contains(feature),
                "INVALID_DEFINITION requires and prefers overlap at {feature}"
            );
        }
        let mut ids = BTreeSet::new();
        for skill in &m.skills {
            ensure!(
                ids.insert(&skill.id),
                "INVALID_DEFINITION duplicate skills.id {}",
                skill.id
            );
            ensure_tools(skill, &m.tools)?;
        }
        let mut hooks = BTreeSet::new();
        for hook in &m.hooks {
            ensure!(
                hooks.insert((&hook.event, &hook.handler_ref)),
                "INVALID_DEFINITION duplicate hooks.handlerRef {}",
                hook.handler_ref
            );
        }
        if let Some(d) = &m.delegation {
            ensure!(
                d.limits.max_parallel <= d.limits.max_children,
                "INVALID_DEFINITION delegation.limits.maxParallel exceeds maxChildren"
            );
            let mut roles = BTreeSet::new();
            for child in &d.children {
                ensure!(
                    child.id != "primary" && child.id != m.id && roles.insert(&child.id),
                    "INVALID_DEFINITION cyclic or duplicate delegation.children.id {}",
                    child.id
                );
                ensure!(
                    !child.description.trim().is_empty(),
                    "INVALID_DEFINITION empty role description"
                );
                for tool in &child.tools {
                    ensure!(
                        m.tools.contains(tool),
                        "POLICY_DENIED child {} undeclared tool {tool}",
                        child.id
                    );
                }
                for id in &child.skills {
                    let skill = m.skills.iter().find(|s| &s.id == id).with_context(|| {
                        format!("POLICY_DENIED child {} undeclared skill {id}", child.id)
                    })?;
                    ensure_tools(skill, &child.tools)?;
                }
            }
        }
        Ok(m)
    }
}

fn ensure_tools(skill: &Skill, tools: &[String]) -> Result<()> {
    for name in &skill.required_tools {
        ensure!(
            tools.contains(name),
            "SKILL_DEPENDENCY_MISSING skills.{} requires tool {name}",
            skill.id
        );
    }
    Ok(())
}
