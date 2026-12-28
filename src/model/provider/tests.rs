use super::*;
use crate::config::Input;
use serde_json::{Value, json};
use std::cell::Cell;

fn deployment() -> Config {
    let policy = json!({
        "workspaces":["repo"], "backends":["codex"],
        "modelGateways":["team"], "modelProfiles":["existing","fast","deep"],
        "credentials":["access"]
    });
    let mut config: Config = serde_json::from_value(json!({
        "workspaces":{"repo":std::env::current_dir().unwrap()},
        "backends":{"codex":{"command":std::env::current_exe().unwrap()}},
        "credentials":{"access":[]},
        "modelGateways":{
            "team":{"baseUrl":"https://team.invalid/v1","credentialRef":"access","provider":"litellm"},
            "other":{"baseUrl":"https://other.invalid/v1"}
        },
        "modelProfiles":{"existing":{"model":"old","gateway":"team"}},
        "policies":{"owner":policy,"shared":policy,"open":policy,"restricted":policy}
    })).unwrap();
    config.policies.get_mut("shared").unwrap().model_profiles = vec!["fast".into()];
    let open = config.policies.get_mut("open").unwrap();
    open.model_gateways.clear();
    open.model_profiles.clear();
    config
        .policies
        .get_mut("restricted")
        .unwrap()
        .model_gateways = vec!["other".into()];
    config
}

fn spec(policy: &str, model: &str) -> Input {
    serde_json::from_value(json!({
        "backend":"codex","workspaceRef":"repo","policyRef":policy,"modelRef":model,
        "executionId":"e","epoch":"1","runId":"r","sessionId":"s",
        "requiredCapabilities":[],"input":"review"
    }))
    .unwrap()
}

fn snapshot() -> ModelSnapshot {
    serde_json::from_value(json!({"models":[
        {"modelRef":"fast","model":"team/fast:2","reasoningEfforts":["low","medium"],"defaultReasoningEffort":"low"},
        {"modelRef":"deep","model":"team/deep","reasoningEfforts":["high"]}
    ]})).unwrap()
}

struct Inventory(Cell<usize>);
impl ModelProvider for Inventory {
    fn snapshot(&self) -> Result<ModelSnapshot> {
        self.0.set(self.0.get() + 1);
        Ok(snapshot())
    }
}

#[test]
fn import_once_then_use_the_normal_catalog_preview_and_launch() {
    let mut config = deployment();
    let source = Inventory(Cell::default());
    let untouched = config.clone();
    config
        .register_model_provider("owner", "team", &source)
        .unwrap();
    assert_eq!(untouched.model_profiles.len(), 1);
    assert_eq!(config.model_profiles.len(), 3);
    let catalog = config.catalog("owner", "repo").unwrap();
    assert_eq!(
        catalog["models"]["profiles"]["fast"]["reasoningEfforts"],
        json!(["low", "medium"])
    );
    let mut run = spec("owner", "fast");
    let preview = config.preview(run.clone());
    assert_eq!(preview["modelRef"], "fast");
    assert_eq!(preview["providerRef"], "team");
    assert_eq!(preview["reasoningEffort"], "low");
    assert!(!preview.to_string().contains("team.invalid"));
    let launch = config.prepare(run.clone()).unwrap();
    assert_eq!(
        launch.program.env["OPENAI_BASE_URL"],
        "https://team.invalid/v1"
    );
    assert_eq!(launch.spec.model.as_deref(), Some("team/fast:2"));
    assert_eq!(launch.spec.reasoning_effort.as_deref(), Some("low"));
    run.reasoning_effort = Some("high".into());
    assert_eq!(
        config.preview(run.clone())["reason"],
        "reasoning_effort_unsupported"
    );
    assert!(config.prepare(run.clone()).is_err());
    run.reasoning_effort = Some("medium".into());
    run.provider_ref = Some("other".into());
    assert_eq!(config.preview(run.clone())["reason"], "model_denied");
    assert!(config.prepare(run).is_err());
    // Subsequent admission rechecks the deployment's current credential grant.
    config
        .policies
        .get_mut("owner")
        .unwrap()
        .credentials
        .clear();
    assert_eq!(
        config.preview(spec("owner", "deep"))["reason"],
        "credential_denied"
    );
    assert_eq!(source.0.get(), 1);
}

#[test]
fn imported_profiles_are_global_but_each_policy_keeps_its_own_allow_lists() {
    let mut config = deployment();
    config
        .register_model_provider("owner", "team", &snapshot())
        .unwrap();
    for (policy, name, visible) in [
        ("shared", "fast", true),
        ("shared", "deep", false),
        ("restricted", "fast", false),
        ("open", "deep", true),
    ] {
        let catalog = config.catalog(policy, "repo").unwrap();
        assert_eq!(catalog["models"]["profiles"].get(name).is_some(), visible);
        let run = spec(policy, name);
        assert_eq!(config.preview(run.clone())["valid"], visible);
        assert_eq!(config.prepare(run).is_ok(), visible);
    }
}

#[test]
fn gateway_and_credentials_must_be_configured_and_permitted_before_sampling() {
    let mut config = deployment();
    let source = Inventory(Cell::default());
    for (policy, gateway) in [
        ("missing", "team"),
        ("owner", "missing"),
        ("owner", "other"),
        ("restricted", "team"),
    ] {
        assert!(
            config
                .register_model_provider(policy, gateway, &source)
                .is_err()
        );
    }
    config.credentials.clear();
    assert!(
        config
            .register_model_provider("owner", "team", &source)
            .is_err()
    );
    config.credentials.insert("access".into(), vec![]);
    config
        .policies
        .get_mut("owner")
        .unwrap()
        .credentials
        .clear();
    assert!(
        config
            .register_model_provider("owner", "team", &source)
            .is_err()
    );
    config.model_gateways.get_mut("team").unwrap().base_url = "file:///tmp".into();
    assert!(
        config
            .register_model_provider("open", "team", &source)
            .is_err()
    );
    assert_eq!(source.0.get(), 0);
    assert_eq!(config.model_profiles.len(), 1);
}

#[test]
fn conflicts_and_invalid_tail_entries_leave_the_catalog_unchanged() {
    let mut config = deployment();
    let before = serde_json::to_value(&config.model_profiles).unwrap();
    for (key, value) in [
        ("modelRef", json!("fast")),
        ("modelRef", json!("existing")),
        ("modelRef", json!("not-allowed")),
        ("modelRef", json!("")),
        ("model", json!("https://untrusted.invalid/v1")),
        ("model", json!("../file")),
        ("model", json!("/bin/sh")),
        ("model", json!("bad\nname")),
        ("reasoningEfforts", json!(["high", "high"])),
        ("reasoningEfforts", json!(["turbo"])),
        ("defaultReasoningEffort", json!("medium")),
    ] {
        let mut value_snapshot = serde_json::to_value(snapshot()).unwrap();
        value_snapshot["models"][1][key] = value;
        let provider: ModelSnapshot = serde_json::from_value(value_snapshot).unwrap();
        assert!(
            config
                .register_model_provider("owner", "team", &provider)
                .is_err()
        );
        assert_eq!(
            serde_json::to_value(&config.model_profiles).unwrap(),
            before
        );
    }
    struct Unavailable;
    impl ModelProvider for Unavailable {
        fn snapshot(&self) -> Result<ModelSnapshot> {
            anyhow::bail!("inventory unavailable")
        }
    }
    assert!(
        config
            .register_model_provider("owner", "team", &Unavailable)
            .is_err()
    );
    assert!(
        config
            .register_model_provider("owner", "team", &ModelSnapshot { models: vec![] })
            .is_err()
    );
    assert_eq!(
        serde_json::to_value(&config.model_profiles).unwrap(),
        before
    );
}

#[test]
fn declarations_cannot_add_gateway_or_execution_settings() {
    for field in [
        "command",
        "args",
        "env",
        "inheritEnv",
        "gateway",
        "baseUrl",
        "credentialRef",
        "apiKeyEnv",
        "protocol",
        "headers",
    ] {
        let mut snapshot = serde_json::to_value(snapshot()).unwrap();
        snapshot[field] = Value::Null;
        assert!(serde_json::from_value::<ModelSnapshot>(snapshot.clone()).is_err());
        snapshot.as_object_mut().unwrap().remove(field);
        snapshot["models"][0][field] = Value::Null;
        assert!(serde_json::from_value::<ModelSnapshot>(snapshot).is_err());
    }
}
