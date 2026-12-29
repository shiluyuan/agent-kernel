use agent_kernel_host::{capability::*, profile::Profile};
use anyhow::Result;
use serde_json::{Value, json};

fn profile(backend: &str) -> Result<Profile> {
    let mut p = Profile::new("demo", backend, "tenant-private", "workspace:one", "r1")?;
    p.policy_ref = Some("read".into());
    p.grant_native(&["stream"])?;
    Ok(p)
}

#[test]
fn all_design_vectors() -> Result<()> {
    let sample: Value =
        serde_json::from_str(include_str!("../../../docs/drivers/capability-cases.json"))?;
    let cases = sample["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 16);
    for case in cases {
        let c = &case["context"];
        let item = decide(
            c["backend"].as_str().unwrap(),
            c["feature"].as_str().unwrap(),
            serde_json::from_value(c["need"].clone())?,
            Evidence {
                route: serde_json::from_value(c["route"].clone())?,
                proof: serde_json::from_value(c["proof"].clone())?,
                policy: serde_json::from_value(c["policy"].clone())?,
            },
            c["revision"] == "changed",
        );
        let result = json!(item);
        for (key, value) in case["expect"].as_object().unwrap() {
            assert_eq!(&result[key], value, "{}: {result}", case["id"]);
        }
    }
    Ok(())
}

#[test]
fn actual_input_overrides_preference_and_unsupported_role_is_blocked() -> Result<()> {
    let image = ["image-input".into()];
    let mut p = profile("acp-v1")?;
    p.grant("image-input", Route::Native, Proof::Unknown)?;
    assert!(preflight(&p, "d", &image, &image, &[], None).is_err());
    let preferred = preflight(&p, "d", &[], &image, &[], None)?;
    assert_eq!(preferred.decision, Decision::Degraded);
    let actual = preflight(&p, "d", &[], &image, &image, None)?;
    assert_eq!(actual.decision, Decision::ProbeRequired);
    assert!(actual.ensure_ready().is_err());
    p.grant_native(&["system-prompt"])?;
    let blocked = preflight(&p, "d", &["system-prompt".into()], &image, &image, None)?;
    assert_eq!(blocked.decision, Decision::UnsupportedCapability);
    assert!(blocked.worker_requirements().is_err());
    assert!(
        blocked
            .ensure_ready()
            .unwrap_err()
            .to_string()
            .contains("system-prompt")
    );
    let schema = serde_json::from_str(include_str!(
        "../../../docs/contracts/capability-report.schema.json"
    ))?;
    let validator = jsonschema::validator_for(&schema)?;
    for result in [preferred, actual, blocked] {
        let mut value = json!(result);
        assert!(!value.to_string().contains("tenant-private"));
        assert!(validator.is_valid(&value));
        value["canSendBusinessInput"] = json!(!result.can_send_business_input);
        assert!(!validator.is_valid(&value));
    }
    Ok(())
}

#[test]
fn revocation_narrowing_and_every_binding_change_fence_old_preflights() -> Result<()> {
    let mut p = profile("codex")?;
    p.grant_native(&["approval"])?;
    let hard = ["approval".into()];
    let report = preflight(&p, "d", &hard, &[], &[], None)?;
    report.ensure_ready()?;
    for i in 0..11 {
        let mut q = p.clone();
        match i {
            0 => q.extension_revision.push('2'),
            1 => q.credential_revision.push('2'),
            2 => q.binding_revision.push('2'),
            3 => q.policy_revision.push('2'),
            4 => q.probe_revision.push('2'),
            5 => q.driver_revision.push('2'),
            6 => q.model_ref = Some("m".into()),
            7 => q.identity_domain.push('2'),
            8 => q.workspace_ref.push('2'),
            9 => q.revision.push('2'),
            _ => q.deny("approval")?,
        }
        let current = preflight(&q, "d", &hard, &[], &[], Some(&report))?;
        assert_eq!(current.decision, Decision::RevisionChanged);
        assert!(current.ensure_ready().is_err());
    }
    assert_eq!(
        preflight(&p, "d2", &hard, &[], &[], Some(&report))?.decision,
        Decision::RevisionChanged
    );
    p.narrow(&["stream".into()], "p2")?;
    p.narrow(&["approval".into(), "stream".into()], "p3")?;
    assert_eq!(
        preflight(&p, "d", &hard, &[], &[], None)?.decision,
        Decision::UnsupportedCapability
    );
    p.deny("approval")?;
    assert_eq!(
        preflight(&p, "d", &hard, &[], &[], None)?.decision,
        Decision::PolicyDenied
    );
    Ok(())
}

#[test]
fn selections_require_authorization_and_only_worker_dependencies_cross_v1() -> Result<()> {
    let mut p = profile("acp-v1")?;
    p.agent_ref = Some("fixture".into());
    p.grant_native(&["mcp"])?;
    p.grant("callback-tools", Route::HostMcp, Proof::Yes)?;
    p.grant("controlled-delegation", Route::Managed, Proof::Yes)?;
    p.grant("instructions-skill", Route::InstructionsOnly, Proof::Yes)?;
    let report = preflight(
        &p,
        "d",
        &[],
        &[],
        &[
            "controlled-delegation".into(),
            "stream".into(),
            "instructions-skill".into(),
            "callback-tools".into(),
        ],
        None,
    )?;
    assert_eq!(report.worker_requirements()?, ["mcp", "stream"]);
    assert_eq!(
        p.worker_fields()?,
        json!({"backend":"acp-v1","agentRef":"fixture","policyRef":"read","workspaceRef":"workspace:one"})
    );
    let mut q = profile("codex")?;
    q.grant_native(&["steer"])?;
    let stream = ["stream".into()];
    assert_eq!(
        select(&[&p, &q], "d", &stream, &["steer".into()], &[])?
            .0
            .backend,
        "codex"
    );
    assert_eq!(
        select(&[&p, &q], "d", &stream, &[], &[])?.0.backend,
        "acp-v1"
    );
    p.deny("stream")?;
    assert!(select(&[&p, &q], "d", &stream, &[], &[]).is_err());
    p.identity_domain = "another".into();
    assert!(select(&[&q, &p], "d", &stream, &[], &[]).is_err());
    Ok(())
}

#[test]
fn claude_callbacks_require_both_relay_dependencies() -> Result<()> {
    let mut p = profile("claude")?;
    p.grant("callback-tools", Route::HostMcp, Proof::Yes)?;
    let report = |q: &Profile| preflight(q, "d", &[], &[], &["callback-tools".into()], None);
    p.grant_native(&["mcp"])?;
    assert_eq!(report(&p)?.decision, Decision::PolicyDenied);
    p.grant_native(&["approval"])?;
    assert_eq!(report(&p)?.worker_requirements()?, ["approval", "mcp"]);
    p.deny("mcp")?;
    assert_eq!(report(&p)?.decision, Decision::PolicyDenied);
    Ok(())
}
