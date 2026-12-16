use crate::session::Session;
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

// Codex sends a form without an item ID. Correlate it only with an unambiguous,
// in-flight MCP call from this exact thread and turn. Never grant persistence.
#[derive(Default)]
pub(super) struct PendingCalls {
    active: BTreeMap<String, Value>,
    claimed: BTreeSet<String>,
}

impl PendingCalls {
    pub fn observe(&mut self, item: &Value, ended: bool) -> Result<()> {
        if item["type"] != "mcpToolCall" {
            return Ok(());
        }
        let Some(id) = item["id"].as_str().filter(|s| !s.is_empty()) else {
            return Ok(());
        };
        if ended {
            self.active.remove(id);
        } else {
            ensure!(self.active.len() < 64, "too many active MCP calls");
            ensure!(
                !self.active.contains_key(id) && !self.claimed.contains(id),
                "duplicate MCP call id"
            );
            self.active.insert(id.to_owned(), item.clone());
        }
        Ok(())
    }

    pub fn take(&mut self, p: &Value) -> Option<String> {
        let meta = &p["_meta"];
        if p["mode"] != "form"
            || meta["codex_approval_kind"] != "mcp_tool_call"
            || p["requestedSchema"] != json!({"type":"object","properties":{}})
            || !p["environmentId"].is_null()
            || !meta["tool_params"].is_object()
        {
            return None;
        }
        let server = p["serverName"].as_str()?;
        let name = meta["tool_name"].as_str()?;
        let mut matches = self.active.iter().filter(|(_, item)| {
            item["server"] == server
                && item["tool"] == name
                && item["environmentId"].is_null()
                && item["arguments"] == meta["tool_params"]
        });
        let (id, _) = matches.next()?;
        if matches.next().is_some() {
            return None;
        }
        let id = id.clone();
        // Keep the call visible until completion, including while a user considers it.
        // Bound the per-turn replay guard even for a misbehaving peer.
        if self.claimed.len() >= 4096 || !self.claimed.insert(id.clone()) {
            return None;
        }
        Some(id)
    }

    pub fn revalidate(&self, id: &str, reply: &mut Value, cancelling: bool) {
        if reply["result"]["action"] == "accept"
            && (cancelling || !self.active.contains_key(id) || !self.claimed.contains(id))
        {
            reply["result"] = json!({"action":"decline","content":null});
        }
    }
}

pub(super) async fn answer(
    s: &Session,
    req: &str,
    p: &Value,
    call_id: Option<&str>,
) -> Result<Value> {
    let decline = json!({"action":"decline","content":null});
    let Some(call_id) = call_id else {
        return Ok(decline);
    };
    let launch = s.launch();
    let name = p["_meta"]["tool_name"].as_str().unwrap_or_default();
    let server = p["serverName"].as_str().unwrap_or_default();
    let authorized = launch
        .spec
        .tools
        .iter()
        .any(|b| b.transport == "mcp" && b.name == name)
        && launch
            .policy
            .tools
            .get(name)
            .and_then(|t| t.mcp_server.as_deref())
            == Some(server);
    if !authorized || !s.enabled("approval") || !s.enabled("mcp") {
        return Ok(decline);
    }
    let choice = s
        .ask(
            "approval",
            json!({
                "requestId":req, "callId":call_id,
                "title":format!("mcp__{server}__{name}"),
                "options":[
                    {"id":"allow","label":"Allow once","effect":"allow","scope":"once"},
                    {"id":"deny","label":"Deny","effect":"deny","scope":"once"}
                ]
            }),
        )
        .await?;
    if choice["optionId"] == "allow" && !s.cancelling() {
        return Ok(json!({"action":"accept","content":{}}));
    }
    Ok(decline)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn approval_expires_when_the_item_ends_before_the_reply_is_sent() {
        let mut calls = PendingCalls::default();
        let item =
            json!({"type":"mcpToolCall","id":"a","server":"local","tool":"lookup","arguments":{}});
        let form = json!({"serverName":"local","mode":"form","requestedSchema":{"type":"object","properties":{}},
            "_meta":{"codex_approval_kind":"mcp_tool_call","tool_name":"lookup","tool_params":{}}});
        calls.observe(&item, false).unwrap();
        let id = calls.take(&form).unwrap();
        assert!(calls.observe(&item, false).is_err());
        let mut granted = json!({"id":7,"result":{"action":"accept","content":{}}});
        calls.revalidate(&id, &mut granted, false);
        assert_eq!(granted["result"]["action"], "accept");
        let mut cancelled = granted.clone();
        calls.revalidate(&id, &mut cancelled, true);
        assert_eq!(cancelled["result"]["action"], "decline");
        calls.observe(&item, true).unwrap();
        assert!(calls.observe(&item, false).is_err());
        calls.revalidate(&id, &mut granted, false);
        assert_eq!(
            granted,
            json!({"id":7,"result":{"action":"decline","content":null}})
        );
    }

    #[test]
    fn only_a_unique_matching_active_call_can_be_confirmed_once() {
        let mut calls = PendingCalls::default();
        let mut item = json!({"type":"mcpToolCall","id":"a","server":"local","tool":"lookup","arguments":{"q":1}});
        let form = json!({"serverName":"local","mode":"form","requestedSchema":{"type":"object","properties":{}},
            "_meta":{"codex_approval_kind":"mcp_tool_call","tool_name":"lookup","tool_params":{"q":1}}});
        assert!(calls.take(&form).is_none());
        calls.observe(&item, false).unwrap();
        for (path, value) in [
            ("/mode", json!("url")),
            ("/serverName", json!("other")),
            ("/_meta/tool_name", json!("write")),
            ("/_meta/tool_params/q", json!(2)),
            ("/_meta/codex_approval_kind", json!("other")),
            (
                "/requestedSchema/properties",
                json!({"token":{"type":"string"}}),
            ),
        ] {
            let mut other = form.clone();
            *other.pointer_mut(path).unwrap() = value;
            assert!(calls.take(&other).is_none());
        }
        item["id"] = json!("b");
        calls.observe(&item, false).unwrap();
        assert!(calls.take(&form).is_none());
        calls.observe(&item, true).unwrap();
        assert_eq!(calls.take(&form).as_deref(), Some("a"));
        assert!(calls.take(&form).is_none());
    }
}
