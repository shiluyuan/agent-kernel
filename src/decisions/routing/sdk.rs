//! SDK policy is stateless. Never send an SDK packet, environment, prompt,
//! model ID or tool payload across this boundary. The worker applies the
//! same public error and approval contracts even for older SDK bridges.
use super::{Deserialize, Result, Value, json, validate_efforts};

pub(crate) const CLAUDE_ERRORS: &[&str] = &[
    "authentication_failed",
    "oauth_org_not_allowed",
    "account_on_hold",
    "verification_required",
    "billing_error",
    "rate_limit",
    "overloaded",
    "invalid_request",
    "model_not_found",
    "server_error",
    "max_output_tokens",
    "cloud_credential_error",
];

pub(crate) fn mcp_options() -> Value {
    json!([
        {"id":"allow","label":"Allow once","effect":"allow","scope":"once"},
        {"id":"deny","label":"Deny","effect":"deny","scope":"once"}
    ])
}

pub(super) fn claude() -> Value {
    json!({
        "options": {
            "settingSources": [], "tools": [], "mcpServersDelivery": "initialize",
            "strictMcpConfig": true, "includePartialMessages": true,
            "permissionMode": "default", "persistSession": true
        },
        "approval": mcp_options(),
        "errors": CLAUDE_ERRORS,
        "usage": ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"],
        // Only these packet members are read by the local scalar projection.
        "activity": {
            "tool_progress": {
                "required":"callId",
                "fields": {
                    "callId":["tool_use_id", "field"],
                    "description":["description", "label"],
                    "toolName":["tool_name", "label"],
                    "elapsedSeconds":["elapsed_time_seconds", "seconds"]
                }
            },
            "task_started": {
                "required":"taskId",
                "fields": {
                    "taskId":["task_id","field"],
                    "agentId":["subagent_type","field"],
                    "background":["is_backgrounded","flag"]
                }
            },
            "task_progress": {
                "required":"taskId",
                "fields": {
                    "taskId":["task_id","field"],
                    "callId":["tool_use_id","field"],
                    "description":["description","label"],
                    "lastToolName":["last_tool_name","label"]
                }
            },
            "task_notification": {
                "required":"taskId",
                "fields": {"taskId":["task_id","field"], "status":["status","tag"]}
            }
        }
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Dsh {
    pooled: bool,
    steering: bool,
    responses: bool,
    endpoint: bool,
    key: bool,
    model: bool,
    efforts: Vec<String>,
    stream: bool,
    injection: bool,
    tools: bool,
    interaction: bool,
    prompt: bool,
    image: bool,
}

pub(super) fn dsh(arg: Value) -> Result<Value> {
    let d: Dsh = serde_json::from_value(arg)?;
    if d.pooled && d.steering {
        return Ok(json!({"error":"Steering requires an ephemeral execution"}));
    }
    let mut patches = vec!["policy"];
    let mut options = json!({"profile":"sdk-minimal"});
    let mut env = json!({"AGENT_KERNEL_DSH_IMAGE": if d.image { "1" } else { "0" }});
    if d.responses {
        if d.endpoint || !d.key || !d.model {
            return Ok(
                json!({"error":"DSH Responses requires a single gateway, API key and explicit model"}),
            );
        }
        validate_efforts(None, &d.efforts)?;
        // This adapter name is independent of the selected model gateway.
        options["provider"] = json!("kernel-gateway");
        let mut levels = json!({});
        for effort in &d.efforts {
            levels[effort] = json!(effort);
        }
        env["AGENT_KERNEL_DSH_REASONING_EFFORTS_JSON"] = if d.efforts.is_empty() {
            json!("false")
        } else {
            Value::String(levels.to_string())
        };
        patches.push("responses");
    } else if d.endpoint {
        patches.push("endpoint");
    }
    if d.interaction {
        patches.push("questions");
    }
    let hosted = d.pooled || d.stream || d.injection || d.tools;
    if hosted {
        patches.push("host");
    }
    if d.prompt {
        patches.push("prompt");
    }
    Ok(json!({
        "patches": patches, "hosted": hosted, "options": options, "env": env,
        "activity": ["turn/start", "turn/end", "step/start", "step/end"]
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flags() -> Value {
        json!({
            "pooled":false, "steering":false, "responses":false, "endpoint":false,
            "key":false, "model":false, "efforts":[], "stream":false,
            "injection":false, "tools":false, "interaction":false,
            "prompt":false, "image":false
        })
    }

    #[test]
    fn dsh_is_minimal_unless_a_feature_needs_the_host() {
        assert_eq!(dsh(flags()).unwrap()["patches"], json!(["policy"]));
        for feature in ["pooled", "stream", "injection", "tools"] {
            let mut arg = flags();
            arg[feature] = json!(true);
            arg["endpoint"] = json!(true);
            let plan = dsh(arg).unwrap();
            assert_eq!(plan["patches"], json!(["policy", "endpoint", "host"]));
            assert!(plan["options"].get("provider").is_none());
        }
    }

    #[test]
    fn responses_requires_one_route_and_supported_efforts() {
        let mut arg = flags();
        for key in [
            "responses",
            "key",
            "model",
            "interaction",
            "pooled",
            "prompt",
        ] {
            arg[key] = json!(true);
        }
        let plan = dsh(arg.clone()).unwrap();
        assert_eq!(
            plan["patches"],
            json!(["policy", "responses", "questions", "host", "prompt"])
        );
        assert_eq!(plan["options"]["provider"], "kernel-gateway");
        let env = "AGENT_KERNEL_DSH_REASONING_EFFORTS_JSON";
        assert_eq!(plan["env"][env], "false");
        for field in ["key", "model", "steering", "endpoint"] {
            let mut bad = arg.clone();
            bad[field] = json!(arg[field] == false);
            assert!(dsh(bad).unwrap()["error"].is_string());
        }
        arg["efforts"] = json!(["low", "high"]);
        let levels: Value =
            serde_json::from_str(dsh(arg.clone()).unwrap()["env"][env].as_str().unwrap()).unwrap();
        assert_eq!(levels, json!({"low":"low", "high":"high"}));
        arg["efforts"] = json!(["invalid"]);
        assert!(dsh(arg).is_err());
    }
}
