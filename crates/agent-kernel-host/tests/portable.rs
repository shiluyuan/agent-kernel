use agent_kernel::config::Input;
use agent_kernel_host::{
    app::{AppBuilder, ResolvedApp, ToolSpec},
    capability::{Proof, Route},
    definition::AgentDefinition,
    portable::{Grant, Record, Snapshot, transcript_to_history},
    profile::Profile,
    turn::Lease,
};
use anyhow::Result;
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/portable-v1.json")).unwrap()
}

fn app(backend: &str) -> Result<ResolvedApp> {
    let mut p = Profile::new("runtime", backend, "org-a", "demo", "r1")?;
    p.policy_ref = Some("read".into());
    p.grant_native(&["stream", "system-prompt"])?;
    let mut builder = AppBuilder::new(AgentDefinition::from_parts(
        json!({"apiVersion":"agent.app/v1","id":"demo","version":"1.0.0","profileRef":"runtime"}),
        BTreeMap::from([("AGENTS.md".into(), "New role".into())]),
    )?);
    builder.profile(p)?;
    builder.build()
}

fn grant(app: &ResolvedApp) -> Grant {
    Grant {
        owner: "owner".into(),
        actor: "actor".into(),
        session: "conversation".into(),
        domain: "org-a".into(),
        history_revision: "h1".into(),
        target_revision: app.revision().into(),
        visible: (0..8).map(|i| i.to_string()).collect(),
    }
}

fn records() -> Vec<Record> {
    fixture()["transcript"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .map(|(i, v)| Record {
            id: i.to_string(),
            segment: v.clone(),
        })
        .collect()
}

#[test]
fn compatibility_with_old_node_portable_transcript() -> Result<()> {
    let sample = fixture();
    let history = transcript_to_history(sample["transcript"].as_array().unwrap())?;
    assert_eq!(json!(history), sample["history"]);
    assert!(
        transcript_to_history(&[json!({"kind":"message","role":"system","content":"x"})]).is_err()
    );
    assert!(
        transcript_to_history(&vec![
            json!({"kind":"message","role":"user","content":"x"});
            4097
        ])
        .is_err()
    );
    Ok(())
}

#[test]
fn target_only_scope_revocation_and_budget_checks() -> Result<()> {
    let source = app("dsh")?;
    let dest = app("codex")?;
    let grant = grant(&dest);
    let mut items = records();
    items.push(Record {
        id: "hidden".into(),
        segment: json!({"kind":"message","role":"assistant","content":"PRIVATE"}),
    });
    let snapshot = Snapshot::capture(&grant, &items)?;
    let lease = Lease::new(&grant.owner, &grant.session, "fresh");
    assert_eq!(snapshot.history_digest().len(), 64);
    assert_eq!(
        snapshot.history_digest(),
        Snapshot::capture(&grant, &records())?.history_digest()
    );
    let spec = dest.worker_spec(&lease, None, "continue", None)?;
    let prepared = snapshot.attach(&dest, &grant, &lease, &spec, 4096, 500)?;
    let text = prepared.to_string();
    assert!(text.contains("artifact://report-1") && text.contains("read_volume"));
    assert!(
        !text.contains("PRIVATE")
            && !text.contains("request-1")
            && !text.contains("nativeSessionId")
    );
    let input: Input = serde_json::from_value(prepared)?;
    assert_eq!(input.backend, "codex");
    assert!(input.native_session_id.is_none() && input.tools.is_empty());
    assert_eq!(input.history.len(), 7);
    assert_eq!(input.system_prompt.as_deref(), Some("New role"));
    assert!(
        snapshot
            .attach(&source, &grant, &lease, &spec, 4096, 500)
            .is_err()
    );
    assert!(
        snapshot
            .attach(&dest, &grant, &lease, &spec, 12, 10)
            .is_err()
    );
    let mut other = grant.clone();
    other.actor = "different".into();
    assert!(
        snapshot
            .attach(&dest, &other, &lease, &spec, 4096, 500)
            .is_err()
    );
    let mut revoked = grant.clone();
    revoked.visible.remove("1");
    assert!(
        snapshot
            .attach(&dest, &revoked, &lease, &spec, 4096, 500)
            .is_err()
    );
    assert!(Snapshot::capture(&revoked, &items).is_err());
    for key in [
        "nativeSessionId",
        "history",
        "contextPlan",
        "credentialRef",
        "modelRef",
        "systemPrompt",
        "promptValues",
        "extensions",
        "skills",
        "tools",
        "requiredCapabilities",
        "epoch",
        "executionId",
        "runId",
        "sessionId",
        "attachments",
    ] {
        let mut stale = spec.clone();
        stale[key] = json!("old");
        assert!(
            snapshot
                .attach(&dest, &grant, &lease, &stale, 4096, 500)
                .is_err()
        );
    }
    dest.revoke();
    assert!(
        snapshot
            .attach(&dest, &grant, &lease, &spec, 4096, 500)
            .is_err()
    );
    Ok(())
}

#[test]
fn unknown_and_unpaired_effects_are_not_imported() -> Result<()> {
    let g = grant(&app("codex")?);
    for fault in [json!("unknown"), json!("pending")] {
        let mut data = records();
        data[2].segment["status"] = fault;
        assert!(Snapshot::capture(&g, &data).is_err());
    }
    let mut data = records();
    data[2].segment["callId"] = json!("different");
    assert!(Snapshot::capture(&g, &data).is_err());
    Ok(())
}

#[test]
fn reassembles_target_skill_text_and_guarded_tool_transport() -> Result<()> {
    let mut p = Profile::new("runtime", "codex", "org-a", "demo", "r1")?;
    p.policy_ref = Some("read".into());
    p.grant_native(&["stream", "system-prompt", "callback-tools", "mcp"])?;
    p.grant("instructions-skill", Route::InstructionsOnly, Proof::Yes)?;
    let mut builder = AppBuilder::new(AgentDefinition::from_parts(
        json!({"apiVersion":"agent.app/v1","id":"demo","version":"1.0.0","profileRef":"runtime",
            "mcpRefs":["catalog"],"tools":["read"],
            "skills":[{"id":"review","delivery":"instructions-only","requiredTools":["read"]}]}),
        BTreeMap::from([
            ("AGENTS.md".into(), "Current role".into()),
            ("skills/review/SKILL.md".into(), "Current skill".into()),
        ]),
    )?);
    builder.profile(p)?.allow_skill("review")?.mcp_tool(
        "catalog",
        ToolSpec::read_only("read"),
        |v| async move { Ok(v) },
    )?;
    let dest = builder.build()?;
    let grant = grant(&dest);
    let lease = Lease::new(&grant.owner, &grant.session, "new");
    let snapshot = Snapshot::capture(&grant, &records())?;
    let spec = dest.worker_spec(&lease, None, "next", None)?;
    let prepared = snapshot.attach(&dest, &grant, &lease, &spec, 4096, 500)?;
    assert_eq!(
        prepared["tools"],
        json!([{"name":"read","transport":"callback"}])
    );
    assert!(
        prepared["input"]
            .as_str()
            .unwrap()
            .contains("Current skill")
    );
    let mut stale = spec.clone();
    stale["tools"][0]["transport"] = json!("mcp");
    assert!(
        snapshot
            .attach(&dest, &grant, &lease, &stale, 4096, 500)
            .is_err()
    );
    let mut stale = spec;
    stale["input"] = json!(
        stale["input"]
            .as_str()
            .unwrap()
            .replace("Current skill", "Previous skill")
    );
    assert!(
        snapshot
            .attach(&dest, &grant, &lease, &stale, 4096, 500)
            .is_err()
    );
    Ok(())
}
