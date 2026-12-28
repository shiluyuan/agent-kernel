use crate::{
    config::{Config, Policy},
    extension_store,
    extensions::Definition,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
impl Config {
    pub fn extension_policy(&self, p: &str, w: &str) -> Result<&Policy> {
        let policy = self.policies.get(p).context("unknown policyRef")?;
        ensure!(
            policy.workspaces.iter().any(|v| v == w)
                && self
                    .workspaces
                    .get(w)
                    .is_some_and(|v| v.is_absolute() && v.is_dir()),
            "policy denies workspace"
        );
        ensure!(
            policy
                .extension_registry
                .as_ref()
                .is_some_and(|p| p.is_absolute() && p.file_name().is_some()),
            "registry not configured"
        );
        Ok(policy)
    }
    pub fn extension_list(&self, p: &Value) -> Result<Value> {
        let (pr, w) = (
            p["policyRef"].as_str().unwrap(),
            p["workspaceRef"].as_str().unwrap(),
        );
        let policy = self.extension_policy(pr, w)?;
        let backends = self.catalog(pr, w)?;
        let b = backends["backends"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["backend"] == p["backend"] && b.get("agentRef") == p.get("agentRef"))
            .context("backend not permitted")?;
        let cap: Vec<String> = serde_json::from_value(b["capabilities"].clone())?;
        let backend = p["backend"].as_str().unwrap();
        let scope = extension_store::read(policy.extension_registry.as_ref().unwrap(), pr, w)?;
        let mut routes = BTreeMap::new();
        for (id, e) in &scope.entries {
            let route = if b["available"] != true {
                Err(anyhow::anyhow!("engine_unavailable"))
            } else {
                e.definition
                    .validate(policy)
                    .and_then(|()| e.definition.route(backend, &cap, policy))
            };
            routes.insert(id, route);
        }
        let ready: BTreeSet<_> = scope
            .entries
            .iter()
            .filter(|(id, e)| e.enabled && routes[*id].is_ok())
            .flat_map(|(_, e)| e.definition.names())
            .collect();
        let mut items = Vec::new();
        for (id, e) in &scope.entries {
            let (kind, requires): (&str, &[String]) = match &e.definition {
                Definition::Prompt { .. } if p["includePrompts"] != true => continue,
                Definition::Prompt { .. } => ("prompt", &[]),
                Definition::Tool { .. } => ("tool", &[]),
                Definition::Mcp { .. } => ("mcp", &[]),
                Definition::Skill { required_tools, .. } => ("skill", required_tools),
            };
            let mut item = json!({
                "id": id, "kind": kind, "description": e.definition.description(),
                "enabled": e.enabled, "available": false,
                "requiredTools": requires, "tools": e.definition.names()
            });
            if let Definition::Skill { path, .. } = &e.definition
                && let Ok(index) = crate::extensions::skill_index(path)
            {
                item["skillIndex"] = index;
            }
            if let Definition::Prompt { parts, .. } = &e.definition {
                item["parameters"] = json!(crate::prompt::parameters(parts));
            }
            match &routes[id] {
                Err(err) => item["reason"] = json!(err.to_string()),
                Ok(route) => {
                    item["route"] = json!(route);
                    if !e.enabled {
                        item["reason"] = json!("disabled");
                    } else if requires.iter().any(|n| {
                        !ready.contains(n.as_str())
                            && !fixed_tool_available(policy, &cap, backend, n)
                    }) {
                        item["reason"] = json!("required_tool_unavailable");
                    } else {
                        item["available"] = json!(true);
                    }
                }
            }
            items.push(item);
        }
        let mut result = json!({"revision":scope.revision,"items":items});
        if let Some(bot) = p["botRef"].as_str() {
            result["botDefaults"] = json!(scope.defaults(bot));
        }
        Ok(result)
    }

    pub fn extension_skill(&self, p: &Value) -> Result<Value> {
        let (pr, w, backend, id) = (
            p["policyRef"].as_str().context("missing policyRef")?,
            p["workspaceRef"].as_str().context("missing workspaceRef")?,
            p["backend"].as_str().context("missing backend")?,
            p["id"].as_str().context("missing skill id")?,
        );
        let policy = self.extension_policy(pr, w)?;
        let catalog = self.catalog(pr, w)?;
        let backend_info = catalog["backends"]
            .as_array()
            .context("invalid backend catalog")?
            .iter()
            .find(|b| b["backend"] == backend && b.get("agentRef") == p.get("agentRef"))
            .context("backend not permitted")?;
        let capabilities: Vec<String> =
            serde_json::from_value(backend_info["capabilities"].clone())?;
        let scope = extension_store::read(policy.extension_registry.as_ref().unwrap(), pr, w)?;
        let expected = p["revision"].as_u64().context("missing skill revision")?;
        ensure!(scope.revision == expected, "revision_conflict");
        let entry = scope.entries.get(id).context("unknown extension")?;
        ensure!(entry.enabled, "extension_disabled");
        let Definition::Skill {
            path, description, ..
        } = &entry.definition
        else {
            anyhow::bail!("extension is not a skill");
        };
        entry.definition.validate(policy)?;
        let route = entry.definition.route(backend, &capabilities, policy)?;
        let index = crate::extensions::skill_index(path)?;
        let content = crate::extensions::skill_content(path, p["reference"].as_str())?;
        Ok(json!({
            "revision": scope.revision,
            "id": id,
            "description": description,
            "route": route,
            "index": index,
            "reference": content["reference"],
            "content": content["content"],
            "bytes": content["bytes"],
        }))
    }
}
fn fixed_tool_available(p: &Policy, caps: &[String], backend: &str, n: &str) -> bool {
    if p.admit_tool(n, caps).is_err() {
        return false;
    }
    p.tools.get(n).is_some_and(|t| {
        if let Some(s) = &t.mcp_server {
            caps.iter().any(|x| x == "mcp")
                && p.mcp_servers
                    .get(s)
                    .is_some_and(|v| backend != "codex" || v["type"] != "sse")
                && (backend != "claude" || caps.iter().any(|x| x == "approval"))
        } else {
            caps.iter().any(|x| x == "callback-tools")
        }
    })
}
