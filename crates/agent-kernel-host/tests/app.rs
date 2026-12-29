use agent_kernel_host::{
    app::{AppBuilder, AppSlot, Invocation, ToolSpec},
    capability::{Proof, Route},
    definition::AgentDefinition,
    hooks::decide,
    profile::Profile,
    receipts::Effect,
    store::SqliteStore,
    turn::Lease,
};
use anyhow::Result;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

fn profile() -> Result<Profile> {
    let mut p = Profile::new("analytics-readonly", "codex", "a", "demo", "1")?;
    p.policy_ref = Some("demo-read".into());
    p.grant_native(&["stream", "callback-tools", "system-prompt", "mcp"])?;
    p.grant("controlled-delegation", Route::Managed, Proof::Yes)?;
    p.grant("instructions-skill", Route::InstructionsOnly, Proof::Yes)?;
    Ok(p)
}

fn app(hooks: Value, body: &str) -> Result<AppBuilder> {
    let m = json!({"apiVersion":"agent.app/v1","id":"assistant","version":"1.0.0",
        "profileRef":"analytics-readonly","tools":["read"],"hooks":hooks});
    let d = AgentDefinition::from_parts(m, BTreeMap::from([("AGENTS.md".into(), body.into())]))?;
    let mut b = AppBuilder::new(d);
    b.profile(profile()?)?;
    Ok(b)
}

#[tokio::test]
async fn gewu_scoped_tools_mcp_and_revocation() -> Result<()> {
    let d = AgentDefinition::load("../../examples/apps/gewu")?;
    let missing = AppBuilder::new(d.clone())
        .build()
        .err()
        .unwrap()
        .to_string();
    assert!(missing.contains("BINDING_MISSING tools.query_metrics"));
    let mut b = AppBuilder::new(d);
    let counter = Arc::new(AtomicUsize::new(0));
    let c = counter.clone();
    b.profile(profile()?)?
        .allow_skill("attribution")?
        .tool(ToolSpec::read_only("query_metrics"), move |args| {
            c.fetch_add(1, Ordering::SeqCst);
            async move { Ok(args) }
        })?
        .mcp_tool(
            "metrics-catalog",
            ToolSpec::read_only("lookup_definition"),
            |_| async { Ok(json!("definition")) },
        )?
        .hook("confirm_scope", |_| async {
            Ok(json!({"decision":"allow"}))
        })?;
    assert!(
        b.tool(ToolSpec::read_only("query_metrics"), |v| async { Ok(v) })
            .is_err()
    );
    let a = b.build()?;
    let lease = Lease::new("o", "s", "r");
    let reviewer = a.worker_spec(&lease, Some("reviewer"), "check", None)?;
    assert_eq!(
        reviewer["tools"],
        json!([{"name":"lookup_definition","transport":"callback"}])
    );
    assert!(
        reviewer["requiredCapabilities"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f == "callback-tools")
    );
    let root = a.worker_spec(&lease, None, "analyze", None)?;
    let tools = root["tools"].as_array().unwrap();
    assert!(tools.iter().all(|t| t["transport"] == "callback"));
    assert!(tools.iter().any(|t| t["name"] == "delegate"));
    assert!(tools.iter().any(|t| t["name"] == "wait"));
    assert!(
        a.invoke("a", Some("reviewer"), "query_metrics", json!({}))
            .await
            .is_err()
    );
    assert_eq!(counter.load(Ordering::SeqCst), 0);
    for _ in 0..2 {
        a.invoke("b", Some("analyst"), "query_metrics", json!({}))
            .await?;
    }
    assert_eq!(counter.load(Ordering::SeqCst), 1);
    assert_eq!(a.audit().len(), 1);
    assert!(
        a.invoke("b", Some("analyst"), "query_metrics", json!({"id":1}))
            .await
            .is_err()
    );
    assert_eq!(
        a.invoke("c", Some("reviewer"), "lookup_definition", json!({}))
            .await?,
        "definition"
    );
    let mut updated = profile()?;
    updated.deny("callback-tools")?;
    a.refresh_profile(updated)?;
    assert!(
        a.invoke("b", Some("analyst"), "query_metrics", json!({}))
            .await
            .unwrap_err()
            .to_string()
            .contains("PROFILE_REVISION_CHANGED")
    );
    assert_eq!(counter.load(Ordering::SeqCst), 1);
    Ok(())
}

#[tokio::test]
async fn reauthorize_mutation_deny_and_timeout_before_any_tool() -> Result<()> {
    for mode in ["deny", "modify", "timeout", "malformed", "approve"] {
        let mut b = app(
            json!([{"event":"PreToolUse","handlerRef":"check","timeoutMs":10},
            {"event":"PreToolUse","handlerRef":"after","timeoutMs":100}]),
            "trusted",
        )?;
        let calls = Arc::new(AtomicUsize::new(0));
        let c = calls.clone();
        b.policy(|_, args| args["ok"] == true)
            .tool(ToolSpec::read_only("read"), move |v| {
                c.fetch_add(1, Ordering::SeqCst);
                async { Ok(v) }
            })?
            .hook("after", |_| async { Ok(json!({"decision":"allow"})) })?
            .hook("check", move |_| async move {
                if mode == "timeout" {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
                if mode == "modify" {
                    return Ok(json!({"decision":"modify","arguments":{"ok":false}}));
                }
                Ok(json!({"decision":mode}))
            })?;
        let a = b.build()?;
        assert!(
            a.invoke("x", None, "read", json!({"ok":true}))
                .await
                .is_err()
        );
        if mode != "approve" {
            assert_eq!(a.audit().len(), 1);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }
    for reply in [
        json!({"decision":"allow","secret":"x"}),
        json!({"decision":"deny"}),
        json!({"decision":"modify","arguments":{}}),
    ] {
        assert!(decide("PostToolUse", reply).is_err());
    }
    Ok(())
}

#[tokio::test]
async fn template_once_observation_failure_does_not_overwrite_receipt() -> Result<()> {
    let mut b = app(
        json!([{"event":"UserPromptSubmit","handlerRef":"submit","timeoutMs":100},
        {"event":"PostToolUse","handlerRef":"observe","timeoutMs":100}]),
        "trusted",
    )?;
    b.hook("submit", |args| async move {
        assert_eq!(args["input"], "user: {{secret}}");
        Ok(json!({"decision":"allow"}))
    })?
    .hook("observe", |_| async { Ok(json!({"decision":"deny"})) })?
    .tool(ToolSpec::read_only("read"), |_| async {
        Ok(json!({"ref":"proof"}))
    })?;
    let a = b.build()?;
    let template = serde_json::from_value::<Vec<agent_kernel::prompt::Part>>(
        json!(["user: ",{"parameter":"v"}]),
    )?;
    assert_eq!(
        a.submit_template(
            "q",
            &template,
            &BTreeMap::from([("v".into(), "{{secret}}".into())])
        )
        .await?,
        "user: {{secret}}"
    );
    for _ in 0..2 {
        assert_eq!(
            a.invoke("t", None, "read", json!({})).await?["ref"],
            "proof"
        );
    }
    assert_eq!(a.audit().len(), 2);
    assert_eq!(a.audit()[1].outcome, "failed");
    Ok(())
}

#[test]
fn failed_reload_keeps_the_prior_snapshot() -> Result<()> {
    let mut slot = AppSlot::default();
    let create = |body: &str| -> Result<AppBuilder> {
        let mut b = app(json!([]), body)?;
        b.tool(ToolSpec::read_only("read"), |v| async { Ok(v) })?;
        Ok(b)
    };
    let published = slot.install(create("role")?)?;
    assert!(slot.install(create("other")?).is_err());
    assert!(slot.install(app(json!([]), "role")?).is_err());
    assert_eq!(slot.current().unwrap().revision(), published.revision());
    published.revoke();
    assert!(slot.current().unwrap().check(None).is_err());
    Ok(())
}

#[tokio::test]
async fn write_requires_durable_intent_and_reconciles_timeouts_without_redelivery() -> Result<()> {
    let mut spec = ToolSpec::read_only("read");
    spec.write = true;
    spec.timeout_ms = 20;
    let calls = Arc::new(AtomicUsize::new(0));
    let c = calls.clone();
    let mut b = app(json!([]), "role")?;
    b.policy(|_, _| true).tool(spec, move |args| {
        c.fetch_add(1, Ordering::SeqCst);
        async move {
            assert_eq!(args["effectId"], "booking");
            tokio::time::sleep(Duration::from_secs(1)).await;
            Ok(json!(true))
        }
    })?;
    let a = b.build()?;
    assert!(a.invoke("x", None, "read", json!({})).await.is_err());
    let store = SqliteStore::open(":memory:").await?;
    let l = Lease::new("o", "s", "r");
    store.begin(&l, "r", &json!("start")).await?;
    let effect = Effect {
        effect_id: "booking".into(),
        authorization: "p1".into(),
        boundary: "orders".into(),
        target: "order".into(),
    };
    for _ in 0..2 {
        let call = Invocation {
            request_id: "w",
            role: None,
            name: "read",
            arguments: json!({}),
        };
        assert_eq!(
            a.invoke_durable(&store, &l, call, Some(&effect))
                .await
                .unwrap_err()
                .to_string(),
            "EFFECT_UNKNOWN"
        );
    }
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        store.tool_receipt(&l, "w").await?.unwrap().status,
        "unknown"
    );
    Ok(())
}

#[test]
fn private_children_cannot_request_unreachable_claude_approvals() -> Result<()> {
    let mut p = Profile::new("analytics-readonly", "claude", "a", "demo", "1")?;
    p.policy_ref = Some("read".into());
    p.grant_native(&["stream", "system-prompt", "mcp", "approval"])?;
    p.grant("callback-tools", Route::HostMcp, Proof::Yes)?;
    p.grant("controlled-delegation", Route::Managed, Proof::Yes)?;
    p.grant("instructions-skill", Route::InstructionsOnly, Proof::Yes)?;
    let mut b = AppBuilder::new(AgentDefinition::load("../../examples/apps/gewu")?);
    b.profile(p)?
        .allow_skill("attribution")?
        .tool(ToolSpec::read_only("query_metrics"), |v| async { Ok(v) })?
        .mcp_tool(
            "metrics-catalog",
            ToolSpec::read_only("lookup_definition"),
            |v| async { Ok(v) },
        )?
        .hook("confirm_scope", |_| async {
            Ok(json!({"decision":"allow"}))
        })?;
    assert_eq!(
        b.build().err().unwrap().to_string(),
        "UNSUPPORTED_CAPABILITY child tool approval"
    );
    Ok(())
}
