use agent_kernel::{
    config::Config,
    driver::{
        probe::{Probes, Status},
        registry::{Binding, Registry, Release},
    },
    protocol::{DRIVERS, driver},
};
use agent_kernel_host::{
    capability::{Decision, preflight},
    profile::{Profile, executable_sha256},
};
use anyhow::Result;
use serde_json::{Value, json};
use std::{fs, os::unix::fs::PermissionsExt, path::Path, time::Duration};

fn deploy(dir: &Path, backend: &str, response: Value) -> Result<(Config, Binding, Release)> {
    let peer = dir.join("peer");
    let log = dir.join("probe-frames");
    let script = format!(
        r#"#!/bin/sh
[ -z "$SECRET" ] && [ "$HOME" = "$TMPDIR" ] || exit 9
IFS= read -r frame || exit 10
printf '%s\n' "$frame" >> "$1"
{}
"#,
        if response.is_null() {
            "exec sleep 10".to_owned()
        } else {
            format!("printf '%s\\n' '{response}'")
        }
    );
    fs::write(&peer, script)?;
    fs::set_permissions(&peer, fs::Permissions::from_mode(0o700))?;
    let program =
        json!({"command":peer,"args":[log],"env":{"SECRET":"do-not-leak"},"inheritEnv":["HOME"]});
    let config = serde_json::from_value(json!({
        "workspaces":{"ws":dir},"policies":{"p":{"backends":[backend],"workspaces":["ws"],"capabilities":["stream","native-resume","image-input"],"acpAgents":["peer"],"bridgeAgents":["peer"]}},
        "backends":{(backend):program},"acpAgents":{"peer":program},
        "bridgeAgents":{"peer":{"program":program,"capabilities":["stream"]}}
    }))?;
    let binding = Binding {
        id: "instance".into(),
        backend: backend.into(),
        agent_ref: matches!(backend, "acp-v1" | "acp-v2" | "bridge-v1").then(|| "peer".into()),
        identity_domain: "domain-a".into(),
        workspace_ref: "ws".into(),
        policy_ref: "p".into(),
        policy_revision: "p1".into(),
        credential_revision: "c1".into(),
        binding_revision: "b1".into(),
        route_id: "r1".into(),
    };
    let release = Release {
        engine_version: "1.0".into(),
        executable_sha256: executable_sha256(&peer)?,
        driver_version: "v1".into(),
        bridge_version: Some("1".into()),
    };
    Ok((config, binding, release))
}

fn ack(backend: &str) -> Value {
    match backend {
        "acp-v1" => {
            json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":false,"unknown":true,"promptCapabilities":{"image":true}}}})
        }
        "acp-v2" => {
            json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":2,"info":{"version":"1.0","name":"peer"},"capabilities":{"session":{}}}})
        }
        "codex" => json!({"id":1,"result":{"userAgent":"fixture"}}),
        _ => json!({"op":"ready","version":1,"sessionId":"s"}),
    }
}

#[tokio::test]
async fn discovery_is_passive_and_all_compiled_adapters_use_input_free_hello() -> Result<()> {
    let probes = Probes::new(2, Duration::from_secs(5), executable_sha256)?;
    for d in DRIVERS {
        let dir = tempfile::tempdir()?;
        let (cfg, b, release) = deploy(dir.path(), d.backend, ack(d.backend))?;
        let mut index = Registry::default();
        if driver(d.backend).is_none() {
            assert_eq!(d.backend, "acp-v2");
            assert!(index.register(&cfg, b, release).is_err());
            continue;
        }
        let instance = index.register(&cfg, b.clone(), release.clone())?;
        assert!(index.catalog("domain-b", "ws").is_empty());
        assert!(index.catalog("domain-a", "other").is_empty());
        let rows = json!(index.catalog("domain-a", "ws"));
        assert_eq!(rows[0]["installed"], true);
        assert!(!rows.to_string().contains("do-not-leak"));
        assert!(!rows.to_string().contains(dir.path().to_str().unwrap()));
        let log = dir.path().join("probe-frames");
        assert!(!log.exists());
        let (first, second) = tokio::join!(probes.check(&instance), probes.check(&instance));
        assert_eq!(first.status, Status::Ready, "{}", d.backend);
        assert_eq!(first.revision, second.revision);
        let recorded = fs::read_to_string(&log)?;
        assert_eq!(recorded.lines().count(), 1);
        let frame: Value = serde_json::from_str(&recorded)?;
        assert!(frame["method"] == "initialize" || frame["op"] == "prepare");
        assert!(frame.get("input").is_none());
        assert!(frame.get("systemPrompt").is_none());
        let mut invalid = b.clone();
        invalid.policy_ref = "forbidden".into();
        assert!(index.register(&cfg, invalid, release.clone()).is_err());
        assert!(instance.active());
        let broken = json!({"id":77,"result":{"userAgent":"fixture"}});
        let (cfg, b, release) = deploy(dir.path(), d.backend, broken)?;
        let bad = index.register(&cfg, b, release)?;
        assert_eq!(probes.check(&bad).await.status, Status::InvalidReply);
        assert!(!first.current(&bad));
        assert!(!instance.active());
    }
    Ok(())
}

#[tokio::test]
async fn handshake_narrows_grants_and_rotation_fences_old_turns() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (cfg, mut b, release) = deploy(dir.path(), "acp-v1", ack("acp-v1"))?;
    let mut index = Registry::default();
    let first = index.register(&cfg, b.clone(), release.clone())?;
    let probes = Probes::new(1, Duration::from_secs(5), executable_sha256)?;
    let report = probes.check(&first).await;
    assert_eq!(report.positive, ["image-input"]);
    assert_eq!(report.negative, ["native-resume"]);
    let mut profile = Profile::from_probe("test", "r", first.clone(), &report)?;
    assert!(profile.grant_native(&["stream", "native-resume"]).is_err());
    assert!(profile.grant_native(&["system-prompt"]).is_err());
    let check = |name: &str| preflight(&profile, "d", &[name.to_string()], &[], &[], None);
    assert_eq!(check("stream")?.decision, Decision::ProbeRequired);
    assert_eq!(
        check("native-resume")?.decision,
        Decision::UnsupportedCapability
    );
    assert_eq!(check("image-input")?.decision, Decision::Ok);
    b.identity_domain = "domain-b".into();
    let other = index.register(&cfg, b.clone(), release.clone())?;
    assert!(Profile::from_probe("test", "r", other.clone(), &report).is_err());
    assert_ne!(probes.check(&other).await.revision, report.revision);
    b.identity_domain = "domain-a".into();
    b.credential_revision = "c2".into();
    let rotated = index.register(&cfg, b, release)?;
    assert!(other.active());
    assert_eq!(check("image-input")?.decision, Decision::RevisionChanged);
    assert_eq!(probes.check(&first).await.status, Status::Revoked);
    let current = probes.check(&rotated).await;
    assert_eq!(current.status, Status::Ready);
    let mut a = Profile::from_probe("demo", "v1", rotated.clone(), &current)?;
    let mut replacement = rotated.binding().clone();
    replacement.route_id = "another-route".into();
    let second = index.register(&cfg, replacement, rotated.release().clone())?;
    let next = probes.check(&second).await;
    let mut b = Profile::from_probe("demo", "v1", second.clone(), &next)?;
    for p in [&mut a, &mut b] {
        p.narrow(&["image-input".into()], "same-worker-preview")?;
    }
    let previous = preflight(&a, "d", &[], &[], &[], None)?;
    let latest = preflight(&b, "d", &[], &[], &[], Some(&previous))?;
    assert_eq!(latest.decision, Decision::RevisionChanged);
    assert_ne!(previous.revisions.fingerprint, latest.revisions.fingerprint);
    let (rotated, current) = (second, next);
    fs::write(dir.path().join("peer"), "#!/bin/sh\nexit 2\n")?;
    assert_eq!(probes.check(&rotated).await.status, Status::VersionChanged);
    assert!(!current.current(&rotated));
    fs::remove_file(dir.path().join("peer"))?;
    assert_eq!(
        probes.check(&rotated).await.status,
        Status::MissingDependency
    );
    index.revoke("domain-a", "instance");
    assert!(!rotated.active());
    Ok(())
}

#[tokio::test]
async fn auth_timeout_version_and_protocol_failures_are_distinct_and_sanitized() -> Result<()> {
    let probes = Probes::new(1, Duration::from_secs(5), executable_sha256)?;
    for (frame, status) in [
        (
            json!({"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"secret-url"}}),
            Status::LoginRequired,
        ),
        (
            json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":2}}),
            Status::Unsupported,
        ),
        (
            json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"version":"2.0"}}}),
            Status::VersionChanged,
        ),
        (json!(null), Status::Timeout),
    ] {
        let dir = tempfile::tempdir()?;
        let (cfg, b, release) = deploy(dir.path(), "acp-v1", frame)?;
        let mut index = Registry::default();
        let i = index.register(&cfg, b, release)?;
        let r = probes.check(&i).await;
        assert_eq!(r.status, status);
        assert!(!json!(r).to_string().contains("secret-url"));
        assert!(Profile::from_probe("test", "r", i, &r).is_err());
    }
    Ok(())
}

// An operator-provided, version-pinned executable is mandatory. Never use PATH
// discovery, demo defaults, user prompts, login, or implicit credentials.
#[tokio::test]
#[ignore = "requires an explicitly authorized KERNEL_PROBE_FILE"]
async fn authorized_instance() -> Result<()> {
    use anyhow::{Context, ensure};
    let file = std::env::var_os("KERNEL_PROBE_FILE").context("set KERNEL_PROBE_FILE")?;
    let manifest: Value = serde_json::from_reader(fs::File::open(file)?)?;
    let field =
        |name: &str| -> Result<&str> { manifest[name].as_str().context("missing probe reference") };
    let target = field("target")?;
    let plan: Value = serde_json::from_str(include_str!(
        "../../../docs/drivers/harness-certification.json"
    ))?;
    let entry = plan["targets"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["id"] == target)
        .context("unknown target")?;
    let backend = entry["backendOrTransport"]
        .as_str()
        .context("missing backend")?;
    ensure!(
        matches!(backend, "acp-v1" | "codex" | "bridge-v1" | "dsh" | "claude"),
        "unsupported target"
    );
    let path = Path::new(field("config")?);
    ensure!(path.is_absolute(), "use an absolute operator config path");
    let config = Config::from_file(path)?;
    let hex = field("executableSha256")?;
    ensure!(
        hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid executable digest"
    );
    let mut sha = [0_u8; 32];
    for (idx, byte) in sha.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[idx * 2..idx * 2 + 2], 16)?;
    }
    let binding = Binding {
        id: target.into(),
        backend: backend.into(),
        agent_ref: manifest["agentRef"].as_str().map(str::to_owned),
        identity_domain: field("identityDomain")?.into(),
        workspace_ref: field("workspaceRef")?.into(),
        policy_ref: field("policyRef")?.into(),
        policy_revision: field("policyRevision")?.into(),
        credential_revision: field("credentialRevision")?.into(),
        binding_revision: field("bindingRevision")?.into(),
        route_id: field("routeId")?.into(),
    };
    ensure!(
        !matches!(backend, "acp-v1" | "bridge-v1") || binding.agent_ref.is_some(),
        "missing agentRef"
    );
    let release = Release {
        executable_sha256: sha,
        engine_version: field("engineVersion")?.into(),
        driver_version: field("driverVersion")?.into(),
        bridge_version: manifest["bridgeVersion"].as_str().map(str::to_owned),
    };
    let mut registry = Registry::default();
    let instance = registry.register(&config, binding, release)?;
    let probe = Probes::new(1, Duration::from_secs(15), executable_sha256)?
        .check(&instance)
        .await;
    println!(
        "{}",
        json!({"target":target,"backend":backend,"platform":format!("{}-{}",std::env::consts::OS,std::env::consts::ARCH),
        "pinnedVersion":instance.release().engine_version,"driverVersion":instance.release().driver_version,"executableSha256":hex,
        "stage":"isolated-handshake","probe":probe,"modelCalls":0,"certification":"unassessed"})
    );
    ensure!(probe.status == Status::Ready, "handshake not verified");
    Ok(())
}
