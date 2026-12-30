//! Host-independent workspace service contract. Route on a closed table, never
//! an arbitrary user-supplied property. Authorization itself stays on the host
//! and must be run anew for each guard, including after an asynchronous read.
use crate::policy::context::{context_summary_bytes, valid_history_limit};
use serde_json::{Value, json};

pub fn contract() -> Value {
    let mut routes = json!({});
    let mut group = |target: &str, scope: &str, post: bool, names: &[&str]| {
        for name in names {
            routes[name] = json!({"target":target,"scope":scope,"post":post,"method":name});
        }
    };
    group(
        "workspace",
        "directory",
        true,
        &["listSessions", "readDirectoryChanges", "pendingRequests"],
    );
    group("workspace", "owner", false, &["updateGroup"]);
    group(
        "workspace",
        "session",
        false,
        &["updateSessionView", "markRead"],
    );
    group(
        "workspace",
        "session",
        true,
        &["listQuestions", "readTurnWindow", "readRunDetails"],
    );
    group(
        "results",
        "session",
        true,
        &["readResult", "previewAnswerShare", "delivery"],
    );
    group(
        "results",
        "session",
        false,
        &["createAnswerShare", "revokeShare"],
    );
    group("results", "share", true, &["readShare", "readSharedFile"]);
    group("context", "owner", false, &["listMemories", "changeMemory"]);
    group(
        "operations",
        "session",
        true,
        &["listAnswerVersions", "getReceipt"],
    );
    group(
        "operations",
        "session",
        false,
        &[
            "applyPromptInjection",
            "reorderQueuedTurn",
            "cancelQueuedTurn",
        ],
    );
    let supervisor = crate::decisions::ledger::observer::supervisor();
    if let Some(entries) = supervisor.as_object() {
        for name in entries.keys() {
            group("supervisor", "session", true, &[name]);
        }
    }
    for name in [
        "submitTurn",
        "submitControl",
        "injectPrompt",
        "readPromptInjections",
        "describeSession",
    ] {
        group(name, "session", name == "describeSession", &[name]);
    }
    routes["listAnswerVersions"]["history"] = true.into();
    routes["getReceipt"]["method"] = "receipt".into();
    for (name, method, ids) in [
        ("reorderQueuedTurn", "reorderQueued", vec!["queueRequestId"]),
        ("cancelQueuedTurn", "cancelQueued", vec!["queueRequestId"]),
        (
            "applyPromptInjection",
            "applyPromptInjection",
            vec!["runId", "clientRequestId"],
        ),
    ] {
        routes[name]["method"] = method.into();
        routes[name]["ids"] = ids.into();
    }
    for name in ["previewAnswerShare", "createAnswerShare"] {
        routes[name]["files"] = true.into();
    }
    json!({
        "routes":routes,
        "private":["ownerId","actorId","authEpoch","workspaceId","visibleSessionIds"],
        "controls":["approve","answer"], "dispatch":super::host::controls(),
        "prepare":["skills","references","required","expectedConfigRevision"],
        "recheck":["configRevision","modelId"],
        "sessionFields":["skills","references"],
        "resume":["resume","readTurnWindow"],
        "retry":["BUSY","CLOSED"],
        "reject":["CONFLICT","DENIED","UNSUPPORTED","INVALID_INPUT","NOT_FOUND"],
        "controlMs":60000,"cleanupMs":30000,
        "maxShareFiles":100,"maxInputBytes":65536,"maxSession":super::host::SESSION_LIMIT
    })
}

pub fn options(arg: &Value) -> bool {
    let Some(poll) = arg["poll"].as_u64() else {
        return false;
    };
    let Some(queue) = arg["queue"].as_u64() else {
        return false;
    };
    let Some(now) = arg["now"].as_u64() else {
        return false;
    };
    (20..=i32::MAX as u64).contains(&poll)
        && (1000..=((1u64 << 53) - 1).saturating_sub(now)).contains(&queue)
}

pub fn budget(arg: &Value) -> Option<usize> {
    let get = |name: &str| usize::try_from(arg[name].as_u64()?).ok();
    let (bytes, messages, limit) = (get("maxBytes")?, get("maxMessages")?, get("memoryLimit")?);
    let summary = if arg.get("summaryBytes").is_none() {
        context_summary_bytes(bytes)
    } else {
        get("summaryBytes")?
    };
    (bytes >= 512
        && messages >= 3
        && valid_history_limit(bytes, messages)
        && (32..=bytes / 3).contains(&summary)
        && limit <= 32)
        .then_some(summary)
}

/// Retain whole notes only. Truncating a negation can reverse a preference.
pub fn notes(bytes: usize, messages: usize, costs: &[usize]) -> Vec<usize> {
    let mut room = (bytes / 3).saturating_sub(2);
    let mut selected = Vec::new();
    for (slot, &cost) in costs.iter().enumerate() {
        if selected.len() >= messages / 3 {
            break;
        }
        if cost <= room {
            selected.push(slot);
            room -= cost;
        }
    }
    selected
}

pub fn go() -> Value {
    let mut endpoints = Vec::new();
    for family in ["inference", "zen"] {
        for provider in ["", "openai/", "anthropic/"] {
            endpoints.push(json!({"path":format!("/{family}/go/{provider}v1"),"responses":provider!="anthropic/"}));
        }
    }
    json!({
        "origin":"https://opencode.ai","endpoints":endpoints,
        "loopback":["127.0.0.1","localhost","[::1]"],
        "goHeader":"x-opencode-session","localHeader":"x-ark-session",
        "timeout":90000,"requestBytes":1048576,"maxCooldown":86400000,
        "route":{"protocol":"responses","maxTokens":(1u64<<53)-1,"allowDone":true}
    })
}

/// The host can count tokens with a model-specific tokenizer. Only counts
/// enter this function. A summary is dropped before the newest complete pair.
pub fn token_step(arg: &Value) -> Value {
    use crate::policy::context::context_token_action;
    let num =
        |key: &str| usize::try_from(arg[key].as_u64().unwrap_or_default()).unwrap_or(usize::MAX);
    let (turns, summary) = (num("keptTurns"), num("summarizedTurns"));
    let omitted = arg["omittedTurns"].as_u64().unwrap_or_default();
    let action = context_token_action(
        arg["allowance"].as_f64().unwrap_or(0.0),
        arg["used"].as_f64().unwrap_or(0.0),
        turns,
        u32::from(summary > 0),
    );
    let (kept, summarized, dropped) = match action {
        0 => return Value::Null,
        1 => (turns, 0, summary),
        2 => (turns.saturating_sub(1), summary, 1),
        _ => return json!({"error":"Required input and memory exceed token budget"}),
    };
    json!({
        "remove":action,
        "stats":{"keptTurns":kept,"summarizedTurns":summarized,"omittedTurns":omitted.saturating_add(dropped as u64)}
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn result_and_directory_reads_are_fenced() {
        let contract = contract();
        let routes = &contract["routes"];
        for method in [
            "readShare",
            "readSharedFile",
            "listAnswerVersions",
            "pendingRequests",
            "readTurnWindow",
            "previewAnswerShare",
        ] {
            assert_eq!(routes[method]["post"], true);
        }
        assert_eq!(routes["readShare"]["scope"], "share");
        assert_eq!(routes["pendingRequests"]["scope"], "directory");
        assert_eq!(routes["listAnswerVersions"]["history"], true);
        assert_eq!(routes["reviewSkill"]["target"], "supervisor");
        assert_eq!(routes["reviewSkill"]["post"], true);
        assert!(routes.get("constructor").is_none());
    }
    #[test]
    fn budgets_select_complete_notes_only() {
        assert_eq!(
            budget(&json!({"maxBytes":512,"maxMessages":3,"memoryLimit":0})),
            Some(128)
        );
        assert_eq!(
            budget(&json!({"maxBytes":512,"maxMessages":3,"memoryLimit":33})),
            None
        );
        assert_eq!(notes(600, 6, &[199, 100, 98, 0]), [1, 2]);
    }
}
