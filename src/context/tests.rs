use super::*;
use crate::{config::Config, wire};

fn spec() -> Value {
    json!({
        "executionId":"e", "runId":"r", "epoch":"1", "sessionId":"s",
        "workspaceRef":"repo", "policyRef":"default", "backend":"codex", "model":"m",
        "input":"下一步", "requiredCapabilities":[],
        "contextPlan":{
            "actorId":"alice", "bindingRevision":"config1", "historyRevision":"v2",
            "budget":{"maxTokens":8192, "reserveTokens":256},
            "turns":[
                {"id":"t1","user":"a path \"p\"","assistant":"one"},
                {"id":"t2","user":"read","assistant":"two 中","agentId":"bot",
                 "tools":[{"callId":"c","name":"read","status":"succeeded",
                           "input":{"key":"p"},"output":"historical data"}]}
            ]
        }
    })
}

fn previous() -> Value {
    json!({
        "nativeSessionId":"secret-thread", "actorId":"alice", "sessionId":"s",
        "bindingRevision":"config1","historyRevision":"v2","throughTurnId":"t2",
        "contextTokens":300, "workspaceRef":"repo","policyRef":"default",
        "backend":"codex","model":"m"
    })
}

fn plan(v: &Value) -> Result<Selection> {
    let i: Input = serde_json::from_value(v.clone())?;
    i.context_plan
        .as_ref()
        .unwrap()
        .select(&i, true, None, None)
}

fn config(allow_resume: bool) -> Config {
    serde_json::from_value(json!({
        "workspaces":{"repo":std::env::temp_dir()},
        "policies":{"default":{"backends":["codex"], "workspaces":["repo"],
         "capabilities":if allow_resume {vec!["native-resume"]} else {vec![]}}},
        "backends":{"codex":{"command":std::env::current_exe().unwrap()}}
    }))
    .unwrap()
}

#[test]
fn exact_binding_resumes_once_and_unsupported_native_falls_back_to_replay() {
    let mut v = spec();
    v["contextPlan"]["previous"] = previous();
    let i: Input = serde_json::from_value(v.clone()).unwrap();
    let launch = config(true).prepare(i.clone()).unwrap();
    assert_eq!(
        launch.spec.native_session_id.as_deref(),
        Some("secret-thread")
    );
    assert!(launch.spec.history.is_empty() && launch.spec.context_plan.is_none());
    assert_eq!(launch.spec.input, "下一步");
    let report = launch.context_report.unwrap();
    assert_eq!(report.action, Action::Resume);
    assert_eq!(report.input_tokens, 300 + "下一步".len());
    assert!(!json!(report).to_string().contains("secret-thread"));
    let fallback = config(false).prepare(i).unwrap();
    assert!(fallback.spec.native_session_id.is_none());
    assert_eq!(
        fallback.context_report.unwrap().reason,
        "native_unavailable"
    );
    assert!(fallback.spec.input.contains("historical data"));
}

#[test]
fn changing_route_or_budget_never_sends_previous_native_identity() {
    for (field, value, reason) in [
        ("model", json!("other"), "route_changed"),
        ("backend", json!("claude"), "route_changed"),
        ("providerRef", json!("gateway"), "route_changed"),
        ("modelRef", json!("profile"), "route_changed"),
        ("reasoningEffort", json!("high"), "route_changed"),
        ("agentRef", json!("delegate"), "route_changed"),
        ("extensionRevision", json!(1), "binding_changed"),
        ("credentialRef", json!("key2"), "binding_changed"),
        ("bindingRevision", json!("config2"), "binding_changed"),
        ("contextTokens", json!(8192), "native_budget"),
        ("contextTokens", Value::Null, "native_budget"),
    ] {
        let mut v = spec();
        v["contextPlan"]["previous"] = previous();
        v["contextPlan"]["previous"][field] = value;
        let plan = plan(&v).unwrap();
        assert_eq!(plan.report.action, Action::Replay, "{field}");
        assert_eq!(plan.report.reason, reason, "{field}");
        assert_eq!(plan.history.len(), 6);
        assert!(plan.native_session_id.is_none());
    }
}

#[test]
fn foreign_identity_is_an_error_even_for_explicit_fork() {
    for field in [
        "actorId",
        "workspaceRef",
        "sessionId",
        "botRef",
        "policyRef",
    ] {
        let mut v = spec();
        v["contextPlan"]["previous"] = previous();
        v["contextPlan"]["previous"][field] = json!("someone-else");
        v["contextPlan"]["forkAtTurnId"] = json!("t1");
        assert_eq!(
            plan(&v).err().unwrap().to_string(),
            "context_scope_mismatch"
        );
    }
}

#[test]
fn new_revision_or_new_tip_forks_and_drops_native_id() {
    for field in ["historyRevision", "throughTurnId"] {
        let mut v = spec();
        v["contextPlan"]["previous"] = previous();
        v["contextPlan"]["previous"][field] = json!("prior");
        let result = plan(&v).unwrap();
        assert_eq!(result.report.action, Action::Fork);
        assert_eq!(result.report.reason, "history_changed");
        assert!(result.native_session_id.is_none());
        assert_eq!(result.history.len(), 6);
    }
}

#[test]
fn branch_point_excludes_later_messages_and_summary() {
    let mut v = spec();
    v["contextPlan"]["forkAtTurnId"] = json!("t1");
    v["contextPlan"]["summary"] =
        json!({"throughTurnId":"t2","historyRevision":"v2","text":"future"});
    let result = plan(&v).unwrap();
    assert_eq!(result.report.action, Action::Fork);
    assert_eq!(result.report.kept_turns, 1);
    assert_eq!(result.history.len(), 2);
    assert_eq!(result.history[1].content, "one");
    v["contextPlan"]["forkAtTurnId"] = json!("missing");
    assert_eq!(plan(&v).err().unwrap().to_string(), "context_unknown_fork");
}

#[test]
fn tool_pairs_fit_whole_or_not_at_all_and_stale_digests_are_ignored() {
    let mut v = spec();
    v["contextPlan"]["budget"]["maxMessages"] = json!(5);
    v["contextPlan"]["summary"] =
        json!({"throughTurnId":"t1","historyRevision":"v2","text":"digest"});
    let result = plan(&v).unwrap();
    assert_eq!(result.report.kept_turns, 1);
    assert_eq!(result.report.summarized_turns, 1);
    assert_eq!(result.report.omitted_turns, 0);
    assert_eq!(result.history.len(), 5);
    assert!(result.history[0].content.contains("digest"));
    assert_eq!(result.history[1].role, "user");
    assert!(result.history[2].content.contains("tool call"));
    assert!(result.history[3].content.contains("tool result"));
    assert_eq!(result.history[4].agent_id.as_deref(), Some("bot"));
    v["contextPlan"]["summary"]["historyRevision"] = json!("old");
    let stale = plan(&v).unwrap();
    assert_eq!(stale.history.len(), 4);
    assert_eq!(stale.report.omitted_turns, 1);
    assert_eq!(stale.report.summarized_turns, 0);
    v["contextPlan"]["budget"]["maxMessages"] = json!(3);
    let small = plan(&v).unwrap();
    assert!(small.history.is_empty());
    assert_eq!(small.report.omitted_turns, 2);
}

#[test]
fn escaped_json_counts_utf8_bytes_and_reserves_output_and_required_input() {
    let mut v = spec();
    v["systemPrompt"] = json!("规则");
    v["attachments"] = json!([{"kind":"text","label":"L","text":"abc"}]);
    v["contextPlan"]["budget"]["overheadTokens"] = json!(11);
    let result = plan(&v).unwrap();
    let encoded = serde_json::to_string(&result.history).unwrap();
    assert_eq!(result.report.history_bytes, encoded.len());
    let cost = render(&encoded, "下一步").len() + "规则".len() + "L\nabc".len() + 11;
    assert_eq!(result.report.input_tokens, cost);
    v["contextPlan"]["budget"]["maxTokens"] = json!(cost + 256);
    assert_eq!(plan(&v).unwrap().history.len(), 6);
    v["contextPlan"]["budget"]["maxTokens"] = json!(cost + 255);
    assert_eq!(plan(&v).unwrap().history.len(), 4);
    v["contextPlan"]["budget"]["maxTokens"] = json!(8192);
    v["contextPlan"]["budget"]["maxHistoryBytes"] = json!(encoded.len() - 1);
    assert_eq!(plan(&v).unwrap().history.len(), 4);
    v["contextPlan"]["budget"]["maxTokens"] = json!(260);
    assert_eq!(
        plan(&v).err().unwrap().to_string(),
        "context_budget_exceeded"
    );
    v["contextPlan"]["budget"]["maxTokens"] = json!(256);
    assert_eq!(
        plan(&v).err().unwrap().to_string(),
        "context_invalid_budget"
    );
}

#[test]
fn custom_counter_sees_complete_final_input() {
    let i: Input = serde_json::from_value(spec()).unwrap();
    let count = |s: &str| s.chars().count();
    let plan = i.context_plan.as_ref().unwrap();
    let result = plan.select(&i, false, None, Some(&count)).unwrap();
    let encoded = serde_json::to_string(&result.history).unwrap();
    assert_eq!(
        result.report.input_tokens,
        count(&render(&encoded, &i.input))
    );
    assert_eq!(result.report.token_counter, "custom");
    let too_large = plan.select(&i, false, None, Some(&|_| usize::MAX));
    assert_eq!(
        too_large.err().unwrap().to_string(),
        "context_budget_exceeded"
    );
}

#[test]
fn rejects_ambiguous_sources_and_malformed_or_duplicate_receipts() {
    let mut v = spec();
    assert!(wire::params("run.start", &v));
    assert!(wire::params("run.preview", &v));
    v["nativeSessionId"] = json!("no");
    assert!(!wire::params("run.start", &v));
    assert_eq!(
        plan(&v).err().unwrap().to_string(),
        "context_conflicting_source"
    );
    v.as_object_mut().unwrap().remove("nativeSessionId");
    v["history"] = json!([]);
    assert!(!wire::params("run.preview", &v));
    v = spec();
    let call = v["contextPlan"]["turns"][1]["tools"][0].clone();
    v["contextPlan"]["turns"][1]["tools"] = json!([call, call]);
    assert_eq!(
        plan(&v).err().unwrap().to_string(),
        "context_invalid_tool_pair"
    );
    v["contextPlan"]["turns"][1]["tools"][0]["status"] = json!("unknown");
    assert!(!wire::params("run.start", &v));
    v = spec();
    v["contextPlan"]["turns"][1]["id"] = json!("t1");
    assert_eq!(plan(&v).err().unwrap().to_string(), "context_invalid_turn");
    v = spec();
    v["contextPlan"]["turns"] = json!([]);
    assert_eq!(plan(&v).unwrap().report.action, Action::Fresh);
}

#[test]
fn preview_and_admission_share_the_plan_and_legacy_path_is_unchanged() {
    let config = config(true);
    let mut v = spec();
    let i: Input = serde_json::from_value(v.clone()).unwrap();
    let preview = config.preview(i.clone());
    assert!(wire::result("run.preview", &preview), "{preview}");
    let launch = config.prepare(i).unwrap();
    assert_eq!(preview["contextReport"], json!(launch.context_report));
    assert_eq!(
        preview["contextReport"]["inputTokens"],
        launch.spec.input.len()
    );
    assert!(!preview.to_string().contains("historical data"));
    v.as_object_mut().unwrap().remove("contextPlan");
    v["history"] = json!([{"role":"user","content":"legacy"}]);
    let launch = config.prepare(serde_json::from_value(v).unwrap()).unwrap();
    assert!(launch.context_report.is_none());
    assert_eq!(
        launch.spec.input,
        "Earlier conversation (JSON):\n[{\"role\":\"user\",\"content\":\"legacy\"}]\n\nCurrent user message:\n下一步"
    );
}

#[test]
fn shared_pool_key_contains_actor_and_grant_generation_but_no_turn_data() {
    let config = config(true);
    let profile = |v: &Value| {
        let launch = config
            .prepare(serde_json::from_value(v.clone()).unwrap())
            .unwrap();
        crate::runtime::profile(&launch, true).unwrap()
    };
    let mut v = spec();
    let original = profile(&v);
    assert!(!original.to_string().contains("historical data"));
    v["contextPlan"]["turns"] = json!([]);
    v["contextPlan"]["historyRevision"] = json!("new");
    assert_eq!(original, profile(&v));
    v["contextPlan"]["bindingRevision"] = json!("other-grant");
    let rotated = profile(&v);
    assert_ne!(original, rotated);
    v["contextPlan"]["actorId"] = json!("other");
    assert_ne!(rotated, profile(&v));
}

#[test]
fn images_require_an_explicit_host_overhead() {
    let mut v = spec();
    v["attachments"] = json!([{"kind":"image","mediaType":"image/png","data":"iVBORw0KGgo="}]);
    assert_eq!(
        plan(&v).err().unwrap().to_string(),
        "context_missing_image_budget"
    );
    v["contextPlan"]["budget"]["overheadTokens"] = json!(123);
    let report = plan(&v).unwrap().report;
    assert_eq!(
        report.input_tokens,
        plan(&spec()).unwrap().report.input_tokens + 123
    );
}

#[test]
fn implicit_alias_and_gateway_survive_resolution_for_native_binding_checks() {
    let mut config = config(true);
    config.model_profiles = serde_json::from_value(json!({
        "first":{"model":"m","gateway":"gw1"},
        "second":{"model":"m","gateway":"gw2"}
    }))
    .unwrap();
    config.model_gateways = serde_json::from_value(json!({
        "gw1":{"baseUrl":"https://one.invalid"},
        "gw2":{"baseUrl":"https://two.invalid"}
    }))
    .unwrap();
    let mut v = spec();
    v["model"] = json!("second");
    v["contextPlan"]["previous"] = previous();
    let preview = |v: &Value| config.preview(serde_json::from_value(v.clone()).unwrap());
    assert_eq!(preview(&v)["contextReport"]["reason"], "route_changed");
    v["contextPlan"]["previous"]["modelRef"] = json!("second");
    v["contextPlan"]["previous"]["providerRef"] = json!("gw2");
    assert_eq!(preview(&v)["contextReport"]["action"], "resume");
    v["model"] = json!("first");
    assert_eq!(preview(&v)["contextReport"]["reason"], "route_changed");
    v.as_object_mut().unwrap().remove("contextPlan");
    let legacy = config.prepare(serde_json::from_value(v).unwrap()).unwrap();
    assert!(legacy.spec.model_ref.is_none() && legacy.spec.provider_ref.is_none());
}
