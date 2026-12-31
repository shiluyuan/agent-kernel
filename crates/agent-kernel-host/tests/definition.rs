use agent_kernel_host::definition::*;
use anyhow::Result;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs, path::Path};

const HELLO: &str = include_str!("../../../examples/apps/hello/agent.yaml");
const GEWU: &str = include_str!("../../../examples/apps/gewu/agent.yaml");

#[test]
fn node_bundle_v1_golden_exports_and_hashes() -> Result<()> {
    // Generated independently by bindings/node/src/agent-bundle.mts.
    let mut b: Value = serde_json::from_str(include_str!("fixtures/current-bundle.json"))?;
    let compare = |v: &Value, expected: &str, compact: &str, pretty: &str| -> Result<()> {
        assert_eq!(hash_agent_bundle(v)?, expected);
        for (mode, hash) in [(false, compact), (true, pretty)] {
            let data = export_agent_bundle(v, mode)?;
            assert_eq!(format!("{:x}", Sha256::digest(data.as_bytes())), hash);
            assert_eq!(
                serde_json::from_str::<Value>(&data)?,
                normalize_agent_bundle(v)?
            );
        }
        Ok(())
    };
    compare(
        &b,
        "9684aafab15af1852ee640c7e74db30bd866b02db127dfc8cae17d0c00feebf4",
        "9b99914e2d8662657c4502def86e5fc7f1ee880e95f57876f7f62615159bc4f0",
        "f123eb0b1b68fd1d5ecebe13858335ca015048bd4327f9fbb2025c8faf8a9488",
    )?;
    b["description"] = json!("A");
    b["capabilities"] = json!({"tools":[{"name":"read","transport":"callback"}]});
    b["resources"] = json!([{"kind":"custom","ref":"foo","revision":"2"}]);
    b["triggers"] = json!([{"enabled":true,"type":"manual","ref":"t"}]);
    b["events"] = json!({"detail":"compact"});
    b["permissions"] = json!({"allow":["read"]});
    b["compatibility"] = json!({"kernel":">=0.8.0"});
    compare(
        &b,
        "73cd4e325eb537fe171bb5f00363136dfdc792bcd403141fa117672ff28ba04a",
        "2e6363d7d4db37d69b6f860b06ae348827077702b1a68414877324147387ef10",
        "f7732b6fdeb0951cedb3f684528f2108ed61c8b26dbb050f541bf0af65da4cad",
    )?;
    authorize_resources(&b, &b["resources"])?;
    assert!(authorize_resources(&b, &json!([])).is_err());
    assert!(
        authorize_resources(&b, &json!([{"kind":"custom","ref":"foo","revision":"1"}])).is_err()
    );
    b["resources"][0]["access"] = json!("read_write");
    assert!(
        authorize_resources(&b, &json!([{"kind":"custom","ref":"foo","revision":"2"}])).is_err()
    );
    for r in [
        "file:///tmp",
        "/data",
        "../x",
        "C:\\f",
        "apiKey",
        "passWord",
        "token",
        "http://h",
    ] {
        b["resources"][0]["ref"] = json!(r);
        assert!(normalize_agent_bundle(&b).is_err());
    }
    b["resources"] = json!([]);
    b["triggers"][0]["enabled"] = json!(null);
    assert!(normalize_agent_bundle(&b).is_err());
    b["triggers"] = json!([]);
    b["profile"]["command"] = json!("x");
    assert!(normalize_agent_bundle(&b).is_err());
    Ok(())
}

#[test]
fn normalized_sources_and_body_only_change_app_revision() -> Result<()> {
    let d = AgentDefinition::load("../../examples/apps/hello")?;
    let text = include_str!("../../../examples/apps/hello/AGENTS.md").replace('\n', "\r\n");
    let files = BTreeMap::from([("AGENTS.md".to_string(), text)]);
    let m = json!({"version":"1.0.0","id":"hello","profileRef":"local-demo","apiVersion":"agent.app/v1"});
    let sdk = AgentDefinition::from_parts(m, files.clone())?;
    let rust = AgentDefinition::from_manifest(d.manifest(), files)?;
    assert_eq!(d.app_digest(), sdk.app_digest());
    assert_eq!(d.app_digest(), rust.app_digest());
    assert!(!d.plan().to_string().contains("文档助手"));
    assert_eq!(d.requirements(), ["stream"]);
    let changed = AgentDefinition::from_manifest(
        d.manifest(),
        BTreeMap::from([("AGENTS.md".into(), "new".into())]),
    )?;
    assert_ne!(d.app_digest(), changed.app_digest());
    let profile =
        json!({"backend":"bridge-v1","agentRef":"demo","workspaceRef":"local","policyRef":"read"});
    let mcp = BTreeMap::new();
    assert_eq!(
        d.bundle(&profile, &mcp, None)?,
        changed.bundle(&profile, &mcp, None)?
    );
    assert_eq!(d.materialize(&profile, &mcp, None, "hi")?["input"], "hi");
    Ok(())
}

#[test]
fn roles_isolate_prompts_and_explicit_transport_dependencies() -> Result<()> {
    let d = AgentDefinition::load("../../examples/apps/gewu")?;
    let p = json!({"backend":"codex","workspaceRef":"local","policyRef":"read"});
    let mcp = BTreeMap::from([("lookup_definition".into(), "metrics-catalog".into())]);
    let main = d.materialize(&p, &mcp, None, "secret user words")?;
    assert!(main["systemPrompt"].as_str().unwrap().contains("格物"));
    assert!(!main["systemPrompt"].as_str().unwrap().contains("secret"));
    assert!(!main["systemPrompt"].as_str().unwrap().contains("基期为零"));
    assert!(main["input"].as_str().unwrap().contains("基期为零"));
    assert_eq!(main["skills"], json!([]));
    assert!(d.requirements().contains(&"instructions-skill".into()));
    assert!(
        !main["requiredCapabilities"]
            .to_string()
            .contains("instructions-skill")
    );
    assert!(
        !main["requiredCapabilities"]
            .to_string()
            .contains("delegation")
    );
    let analyst = d.materialize(&p, &mcp, Some("analyst"), "q")?;
    assert_eq!(
        analyst["tools"],
        json!([{"name":"query_metrics","transport":"callback"}])
    );
    let reviewer = d.materialize(&p, &mcp, Some("reviewer"), "q")?;
    assert_eq!(
        reviewer["tools"],
        json!([{"name":"lookup_definition","transport":"mcp"}])
    );
    assert_eq!(reviewer["input"], "q");
    assert!(!reviewer["systemPrompt"].as_str().unwrap().contains("格物"));
    assert!(d.materialize(&p, &mcp, Some("gewu"), "q").is_err());
    assert!(d.materialize(&p, &BTreeMap::new(), None, "q").is_err());
    Ok(())
}

#[test]
fn reject_unknown_yaml_features_and_file_escapes() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let dir = tmp.path();
    let manifest = dir.join("agent.yaml");
    fs::write(dir.join("AGENTS.md"), "assistant")?;
    for extra in [
        "id: override",
        "command: x",
        "requires: &r [stream]",
        "requires: [!custom stream]",
        "requires: !!seq [stream]",
        "requires: &v [*v]",
        "requires: [stream, stream]",
        "requires: [stream]\nprefers: [stream]",
        "mcpRefs: [../external]",
        "tools: [a]\ntools: [b]",
        "---\n{}",
        "hooks: [{event: PreToolUse, handlerRef: t, timeoutMs: 100, timeoutMs: 100}]",
    ] {
        fs::write(&manifest, format!("{HELLO}\n{extra}\n"))?;
        assert!(AgentDefinition::load(dir).is_err(), "{extra}");
    }
    fs::write(&manifest, HELLO)?;
    fs::write(dir.join("AGENTS.md"), [255, 255])?;
    assert!(AgentDefinition::load(dir).is_err());
    fs::write(dir.join("AGENTS.md"), vec![b'A'; 65537])?;
    assert!(AgentDefinition::load(dir).is_err());
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        fs::remove_file(dir.join("AGENTS.md"))?;
        symlink(
            Path::new("../../examples/apps/hello/AGENTS.md").canonicalize()?,
            dir.join("AGENTS.md"),
        )?;
        assert!(AgentDefinition::load(dir).is_err());
        fs::remove_file(dir.join("AGENTS.md"))?;
        fs::write(dir.join("AGENTS.md"), "ok")?;
        fs::write(
            &manifest,
            format!(
                "{HELLO}skills: [{{id: attribution, delivery: instructions-only, requiredTools: []}}]"
            ),
        )?;
        symlink(
            Path::new("../../examples/apps/gewu/skills").canonicalize()?,
            dir.join("skills"),
        )?;
        assert!(AgentDefinition::load(dir).is_err());
    }
    Ok(())
}

#[test]
fn reject_skill_downgrades_role_cycles_and_missing_dependencies() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    for file in [
        "AGENTS.md",
        "agent.yaml",
        "skills/attribution/SKILL.md",
        "agents/analyst/AGENTS.md",
        "agents/reviewer/AGENTS.md",
    ] {
        fs::create_dir_all(root.join(file).parent().unwrap())?;
        fs::copy(
            Path::new("../../examples/apps/gewu").join(file),
            root.join(file),
        )?;
    }
    AgentDefinition::load(root)?;
    let script = root.join("skills/attribution/script");
    fs::write(&script, "inert")?;
    assert!(AgentDefinition::load(root).is_err());
    fs::remove_file(script)?;
    for (from, to) in [
        ("id: analyst", "id: gewu"),
        ("id: reviewer", "id: analyst"),
        ("id: reviewer", "id: ../reviewer"),
        ("requiredTools: [query_metrics]", "requiredTools: [unknown]"),
        ("tools: [query_metrics]", "tools: []"),
        ("tools: [lookup_definition]", "tools: [private]"),
        ("maxDepth: 1", "maxDepth: 2"),
        ("maxParallel: 2", "maxParallel: 3"),
    ] {
        fs::write(root.join("agent.yaml"), GEWU.replace(from, to))?;
        assert!(AgentDefinition::load(root).is_err(), "{to}");
    }
    Ok(())
}
