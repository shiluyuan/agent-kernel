//! v1 Worker control requests. The host binds local arguments after Rust
//! selects the wire method, scope, fields and request-id policy.
use serde_json::{Value, json};

pub fn wire() -> Value {
    let initial = json!({"versions":[1], "requiredFeatures":["durable-ack"]});
    let mut optional = initial.clone();
    optional["optionalFeatures"] = json!(["tool-cancel"]);
    json!({
        "initialize":[optional,initial],
        "calls":{
            "catalog":["kernel.catalog","plain",["policyRef","workspaceRef"]],
            "getExtension":["extensions.get","scope",["id"]],
            "getSkill":["extensions.skill","query",[]],
            "listExtensions":["extensions.list","query",[]],
            "applyExtension":["extensions.apply","scope",["expectedRevision","change"]],
            "replay":["events.replay","lease",["after"],"0"],
            "steer":["run.steer","lease",["expectedTurnId","input","clientRequestId"]],
            "cancel":["run.cancel","command",["scope","clientRequestId"],"turn"],
            "injectPrompt":["run.inject","command",["input","clientRequestId"]],
            "answer":["interaction.answer","command",["requestId","answers","clientRequestId"]],
            "resolveApproval":["approval.resolve","command",["requestId","optionId","clientRequestId"]]
        },
        "route":crate::decisions::lanes::contract(),
        "inventory":super::inventory::fields(),
        "mcp":super::local::manifest(),
        "workflow":super::workflow::schema(),
        "telemetry":crate::decisions::telemetry::schema(),
        "strategies":super::pool::strategies(),
        "turnFields":["executionId","runId","epoch","input","attachments","history","nativeSessionId","requiredCapabilities"],
        "clientFields":["commitEvent","invokeTool","requestTimeoutMs","toolTimeoutMs","closeTimeoutMs"],
        "reserved":["profile","route","binary","config","env","runtimeOwnerId","runtimeActorId","runtimeRevision","runtimeSpec"],
        "startFields":["contextPlan","nativeSessionId","history"]
    })
}

pub fn timeouts(values: &Value) -> Option<&'static str> {
    for (i, limit, reason) in [
        (
            0,
            2_147_483_647,
            "requestTimeoutMs must be a positive timer duration",
        ),
        (
            1,
            2_147_483_647,
            "closeTimeoutMs must be a positive timer duration",
        ),
        (
            2,
            86_400_000,
            "toolTimeoutMs must be between 1 and 86400000",
        ),
    ] {
        if i == 2 && values.get(i).is_none() {
            continue;
        }
        if !values[i].as_u64().is_some_and(|t| (1..=limit).contains(&t)) {
            return Some(reason);
        }
    }
    None
}

pub fn continuation(arg: Value) -> Value {
    let Some(messages) = arg["roles"]
        .as_array()
        .filter(|v| v.len() <= crate::policy::context::HISTORY_MESSAGES)
    else {
        return json!({"error":"continuation history must be an array within the message limit"});
    };
    for role in messages {
        if role.is_null() {
            return json!({"error":"invalid continuation history message"});
        }
        if role != true {
            return json!({"error":"invalid continuation history role"});
        }
    }
    if !arg["bytes"]
        .as_u64()
        .is_some_and(|n| (2..=crate::policy::context::HISTORY_BYTES as u64).contains(&n))
    {
        return json!({"error":"continuation history exceeds the byte limit"});
    }
    let Ok(fields) = serde_json::from_value(arg["start"].clone()) else {
        return json!({"error":"continuation start must be an execution object"});
    };
    match crate::decisions::routing::start(fields) {
        "contextPlan" => json!({"error":"continuation history cannot include contextPlan"}),
        "nativeSessionId" => {
            json!({"code":"RUNTIME_NATIVE_RESUME_FORBIDDEN","error":"continuation must start from conversation history and cannot reuse a native session"})
        }
        "history" => json!({"error":"pass continuation history separately from start"}),
        _ => Value::Null,
    }
}
