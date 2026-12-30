//! The adapter reads only the listed scalars from a native SDK object. Its
//! per-execution settlement instance then resolves aliases, bounds and types.
//! Session IDs, user content, child transcripts and tool payloads stay local.
use anyhow::{Result, bail};
use serde_json::{Value, json};

pub(crate) const USAGE: &[&str] = &[
    "input_tokens",
    "output_tokens",
    "cache_read_input_tokens",
    "cache_creation_input_tokens",
];

pub(crate) fn claude() -> Value {
    json!({
        "tool_progress": ["tool_use_id","description","tool_name","elapsed_time_seconds"],
        "task_started": ["task_id","subagent_type","is_backgrounded"],
        "task_progress": ["task_id","tool_use_id","description","last_tool_name"],
        "task_notification": ["task_id","status"]
    })
}

pub(crate) fn dsh() -> Value {
    let child = ["childSessionId", "childId", "agentId", "id", "status"];
    json!({"session.status":["status","state"],"subagent.started":child,"subagent.finished":child})
}

pub(crate) fn dsh_events() -> Value {
    let activity = [
        "turnId", "turn", "stepId", "step", "title", "name", "label", "status", "reason", "outcome",
    ];
    json!({
        "step/start":activity, "step/end":activity, "turn/start":activity, "turn/end":activity
    })
}

const MAX_SAFE: u64 = (1 << 53) - 1;
fn string(value: &Value, limit: usize) -> Option<&str> {
    value.as_str().filter(|s| {
        !s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
            .is_empty()
            && s.encode_utf16().count() <= limit
    })
}

pub(super) fn tag(value: &Value) -> Option<&str> {
    (!value.is_null()).then(|| string(value, 64).unwrap_or("unknown"))
}

fn field(value: &Value) -> Option<&str> {
    string(value, 512)
}

fn identifier(value: &Value) -> Option<String> {
    value
        .as_u64()
        .filter(|n| *n <= MAX_SAFE)
        .map(|n| n.to_string())
        .or_else(|| field(value).map(str::to_owned))
}

fn first<'a>(data: &'a Value, keys: &[&str]) -> &'a Value {
    keys.iter()
        .map(|key| &data[*key])
        .find(|v| !v.is_null())
        .unwrap_or(&Value::Null)
}

pub(super) fn notice(op: &str, arg: &Value) -> Result<Value> {
    let kind = arg[0].as_str().unwrap_or_default();
    let d = &arg[1];
    let task = field(&d["task_id"]);
    let call = field(&d["tool_use_id"]);
    let status = tag(&d["status"]);
    let mut result = match (op, kind) {
        ("claude.notice", "tool_progress") if call.is_some() => {
            let seconds = d["elapsed_time_seconds"]
                .as_f64()
                .filter(|n| *n >= 0.0 && *n <= MAX_SAFE as f64)
                .map(|n| n.round() as u64);
            json!({"callId":call, "description":field(&d["description"]), "toolName":field(&d["tool_name"]), "elapsedSeconds":seconds})
        }
        ("claude.notice", "task_started") if task.is_some() => {
            json!({"taskId":task, "agentId":field(&d["subagent_type"]), "background":(d["is_backgrounded"]==true).then_some(true)})
        }
        ("claude.notice", "task_progress") if task.is_some() => {
            json!({"taskId":task,"callId":call,"description":field(&d["description"]),"lastToolName":field(&d["last_tool_name"])})
        }
        ("claude.notice", "task_notification") if task.is_some() => {
            json!({"taskId":task,"status":status})
        }
        ("dsh.notice", "session.status") => json!({"status":status.or_else(|| tag(&d["state"]))}),
        ("dsh.notice", "subagent.started" | "subagent.finished") => {
            let Some(child) = field(first(d, &["childSessionId", "childId", "agentId", "id"]))
            else {
                return Ok(Value::Null);
            };
            json!({"childId":child,"status":status})
        }
        ("dsh.notice", "step/start" | "step/end" | "turn/start" | "turn/end") => {
            let turn = first(d, &["turnId", "turn"]);
            if !turn.is_null() && identifier(turn).is_none() {
                return Ok(Value::Null);
            }
            let title = ["title", "name", "label"]
                .iter()
                .find_map(|key| field(&d[*key]));
            json!({"turn":identifier(turn),"step":identifier(first(d,&["stepId","step"])),
                "title":title,"status":status,"reason":tag(&d["reason"]),"outcome":tag(&d["outcome"])})
        }
        _ => return Ok(Value::Null),
    };
    let Some(fields) = result.as_object_mut() else {
        bail!("invalid activity projection")
    };
    fields.retain(|_, v| !v.is_null());
    Ok(result)
}

pub(super) fn claude_result(arg: &Value) -> Value {
    let mut usage = json!({});
    for key in USAGE {
        if let Some(n) = arg["usage"][*key].as_u64().filter(|n| *n <= MAX_SAFE) {
            usage[*key] = n.into();
        }
    }
    let mut result = json!({
        "claudeSubtype":tag(&arg["subtype"]).unwrap_or("unknown"),
        "isError":arg["isError"] == true,
        "usage":usage
    });
    if let Some(reason) = tag(&arg["stopReason"]) {
        result["stopReason"] = reason.into();
    }
    result
}
