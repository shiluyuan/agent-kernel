use super::*;
use crate::{session::fixtures::test_session, wire};
use std::{fs, path::PathBuf};

struct Registry(PathBuf);
impl Registry {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("preview-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        fs::create_dir(root.join("skill")).unwrap();
        fs::write(root.join("skill/SKILL.md"), "private instructions").unwrap();
        Self(root.canonicalize().unwrap())
    }
    fn path(&self) -> PathBuf {
        self.0.join("registry.json")
    }
    fn write(&self, revision: u64, definition: Value) {
        let entries = definition
            .as_array()
            .unwrap()
            .iter()
            .map(|def| {
                (
                    def["id"].as_str().unwrap().to_owned(),
                    json!({"enabled":true,"definition":def}),
                )
            })
            .collect::<serde_json::Map<_, _>>();
        fs::write(
            self.path(),
            json!({"version":1,"scopes":{
                "[\"p\",\"test\"]":{"revision":revision, "entries":entries,
                    "bot_defaults":{"reader":["lookup","read"]}}
            }})
            .to_string(),
        )
        .unwrap();
    }
    fn skill(&self) -> Value {
        json!({"id":"read","kind":"skill","description":"private description",
            "path":self.0.join("skill/SKILL.md"),"instructionsOnly":true,"requiredTools":["lookup"]})
    }
}
impl Drop for Registry {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn denied(config: &Config, spec: &Input, code: &str) {
    let preview = config.preview(spec.clone());
    assert!(wire::result("run.preview", &preview));
    assert_eq!(preview, json!({"valid":false,"reason":code}));
    assert!(config.prepare(spec.clone()).is_err());
}

#[test]
fn preview_checks_model_routes_without_echoing_private_input() {
    let (mut config, base, _) = test_session(1);
    let mut spec = base.launch().spec.clone();
    config.model_profiles = serde_json::from_value(json!({
        "review":{"model":"private-model","gateway":"team","defaultReasoningEffort":"medium"}
    }))
    .unwrap();
    config.model_gateways = serde_json::from_value(json!({
        "team":{"baseUrl":"https://private.invalid","apiKeyEnv":"PRIVATE_SOURCE"}
    }))
    .unwrap();
    spec.model_ref = Some("review".into());
    spec.input = "private question".into();
    let preview = config.preview(spec.clone());
    assert_eq!(preview["modelRef"], "review");
    assert_eq!(preview["providerRef"], "team");
    assert_eq!(preview["reasoningEffort"], "medium");
    assert!(preview["extensionRevision"].is_null());
    assert!(wire::result("run.preview", &preview));
    assert!(!preview.to_string().to_lowercase().contains("private"));
    spec.provider_ref = Some("private diagnostic".into());
    denied(&config, &spec, "model_unavailable");
    spec.provider_ref = None;
    spec.model_ref = Some("private name, not a profile".into());
    let preview = config.preview(spec.clone());
    assert!(preview["modelRef"].is_null());
    assert!(!preview.to_string().contains("private"));
    config.policies.get_mut("p").unwrap().model_profiles = vec!["other".into()];
    spec.model_ref = Some("review".into());
    denied(&config, &spec, "model_denied");
    spec.model = spec.model_ref.take();
    denied(&config, &spec, "model_denied");
}

#[test]
fn preview_distinguishes_callback_and_external_mcp_budgets() {
    let (mut config, base, _) = test_session(1);
    let policy = config.policies.get_mut("p").unwrap();
    policy
        .capabilities
        .extend(["callback-tools".into(), "mcp".into()]);
    policy.tool_timeout_ms = Some(100);
    policy.tools = serde_json::from_value(json!({
        "lookup":{"description":"private","inputSchema":{"type":"object"}},
        "search":{"description":"private","inputSchema":{"type":"object"},"mcpServer":"private"}
    }))
    .unwrap();
    policy.tool_descriptors = serde_json::from_value(json!({
        "lookup":{"timeoutMs":20},"search":{"timeoutMs":30}
    }))
    .unwrap();
    policy.mcp_servers.insert(
        "private".into(),
        json!({
            "type":"http","url":"https://private.invalid","headers":{"X-Service":"private"}
        }),
    );
    let mut spec = base.launch().spec.clone();
    spec.tools = serde_json::from_value(json!([
        {"name":"lookup","transport":"callback"},{"name":"search","transport":"mcp"}
    ]))
    .unwrap();
    let preview = config.preview(spec.clone());
    assert!(wire::result("run.preview", &preview));
    assert_eq!(
        preview["tools"],
        json!([
            {"name":"lookup","transport":"callback","timeoutMs":20},
            {"name":"search","transport":"mcp","timeoutMs":null}
        ])
    );
    assert!(!preview.to_string().contains("private"));
    spec.tools[0].transport = "invalid".into();
    denied(&config, &spec, "tool_transport_mismatch");
    spec.tools[0].transport = "mcp".into();
    denied(&config, &spec, "tool_transport_mismatch");
    spec.tools.remove(0);
    config
        .policies
        .get_mut("p")
        .unwrap()
        .mcp_servers
        .get_mut("private")
        .unwrap()["type"] = json!("sse");
    denied(&config, &spec, "mcp_unavailable");
}

#[test]
fn preview_resolves_bot_defaults_and_does_not_allocate_the_mcp_relay() {
    let registry = Registry::new();
    let defs = json!([
        {"kind":"tool","id":"lookup","description":"private tool","inputSchema":{"type":"object"}},
        registry.skill()
    ]);
    registry.write(9, defs.clone());
    let (mut config, base, _) = test_session(1);
    let mut spec = base.launch().spec.clone();
    spec.backend = "claude".into();
    spec.bot_ref = Some("reader".into());
    config
        .backends
        .insert("claude".into(), config.backends["codex"].clone());
    let policy = config.policies.get_mut("p").unwrap();
    policy.backends.push("claude".into());
    policy.extension_registry = Some(registry.path());
    policy
        .capabilities
        .extend(["skills".into(), "callback-tools".into(), "mcp".into()]);
    policy.tool_timeout_ms = Some(75);
    let unchanged = fs::read(registry.path()).unwrap();
    let preview = config.preview(spec.clone());
    assert!(wire::result("run.preview", &preview));
    assert_eq!(preview["extensionRevision"], 9);
    assert_eq!(
        preview["extensions"],
        json!([
            {"id":"lookup","route":"host-mcp"},{"id":"read","route":"instructions"}
        ])
    );
    assert_eq!(
        preview["tools"],
        json!([{"name":"lookup","transport":"mcp","timeoutMs":75}])
    );
    assert_eq!(preview["skills"], json!(["read"]));
    assert!(!preview.to_string().contains("private"));
    assert!(!preview.to_string().contains(registry.0.to_str().unwrap()));
    let (draft, _) = config.admit(spec.clone()).unwrap();
    assert!(draft.relay.is_none());
    assert!(draft.policy.mcp_servers["kernel_host"].get("env").is_none());
    assert_eq!(fs::read(registry.path()).unwrap(), unchanged);
    spec.extension_revision = Some(9);
    let launch = config.prepare(spec.clone()).unwrap();
    assert!(launch.relay.is_some());
    assert!(launch.policy.mcp_servers["kernel_host"]["env"]["AK_RELAY_SOCKET"].is_string());
    registry.write(10, defs);
    denied(&config, &spec, "revision_conflict");
    spec.extension_revision = None;
    spec.extensions = Some(vec!["read".into()]);
    denied(&config, &spec, "required_tool_not_selected");
    spec.extensions = Some(vec![]);
    let empty = config.preview(spec);
    assert_eq!(empty["extensions"], json!([]));
    assert_eq!(empty["extensionRevision"], 10);
}

#[test]
fn fixed_skill_dependency_uses_the_same_admission_policy_as_start() {
    let registry = Registry::new();
    registry.write(1, json!([registry.skill()]));
    let (mut config, base, _) = test_session(1);
    let mut spec = base.launch().spec.clone();
    spec.extensions = Some(vec!["read".into()]);
    spec.tools = serde_json::from_value(json!([{"name":"lookup","transport":"callback"}])).unwrap();
    let query = json!({"backend":"codex","policyRef":"p","workspaceRef":"test"});
    let policy = config.policies.get_mut("p").unwrap();
    policy.extension_registry = Some(registry.path());
    policy.capabilities = vec!["skills".into(), "callback-tools".into()];
    policy.tools = serde_json::from_value(json!({
        "lookup":{"description":"lookup","inputSchema":{"type":"object"}}
    }))
    .unwrap();
    for (mode, code) in [("deny", "tool_denied"), ("ask", "approval_required")] {
        config.policies.get_mut("p").unwrap().tool_descriptors =
            serde_json::from_value(json!({"lookup":{"policy":mode}})).unwrap();
        let entry = &config.extension_list(&query).unwrap()["items"][0];
        assert_eq!(entry["available"], false);
        assert_eq!(entry["reason"], "required_tool_unavailable");
        denied(&config, &spec, code);
    }
    config
        .policies
        .get_mut("p")
        .unwrap()
        .capabilities
        .push("approval".into());
    assert_eq!(
        config.extension_list(&query).unwrap()["items"][0]["available"],
        true
    );
    let preview = config.preview(spec.clone());
    assert_eq!(preview["skills"], json!(["read"]));
    assert_eq!(preview["extensions"][0]["route"], "native-skill");
    assert_eq!(config.prepare(spec).unwrap().skills.len(), 1);
}

#[test]
fn fixed_callbacks_use_only_explicitly_approved_claude_relay() {
    let (mut config, base, _) = test_session(1);
    let mut spec = base.launch().spec.clone();
    spec.backend = "claude".into();
    config
        .backends
        .insert("claude".into(), config.backends["codex"].clone());
    let policy = config.policies.get_mut("p").unwrap();
    policy.backends.push("claude".into());
    policy
        .capabilities
        .extend(["callback-tools".into(), "mcp".into()]);
    policy.tool_timeout_ms = Some(75);
    policy.tools = serde_json::from_value(json!({
        "lookup":{"description":"private","inputSchema":{"type":"object"}},
        "hidden":{"description":"private","inputSchema":{"type":"object"}},
        "external":{"description":"private","inputSchema":{"type":"object"},"mcpServer":"other"}
    }))
    .unwrap();
    spec.tools = serde_json::from_value(json!([{"name":"lookup","transport":"callback"}])).unwrap();
    spec.required_capabilities = vec!["mcp".into()];
    denied(&config, &spec, "tool_transport_mismatch");
    spec.required_capabilities.push("approval".into());
    let preview = config.preview(spec.clone());
    assert!(wire::result("run.preview", &preview));
    assert_eq!(
        preview["tools"],
        json!([{"name":"lookup","transport":"mcp","timeoutMs":75}])
    );
    let (draft, plan) = config.admit(spec.clone()).unwrap();
    assert_eq!(plan.relay, ["lookup"]);
    assert!(draft.relay.is_none());
    assert!(draft.policy.mcp_servers["kernel_host"].get("env").is_none());
    assert!(config.prepare(spec.clone()).unwrap().relay.is_some());
    assert!(config.policies["p"].tools["lookup"].mcp_server.is_none());
    for cap in ["approval", "mcp", "callback-tools"] {
        let mut limited = config.clone();
        limited
            .policies
            .get_mut("p")
            .unwrap()
            .capabilities
            .retain(|s| s != cap);
        denied(
            &limited,
            &spec,
            if cap == "callback-tools" {
                "tool_transport_mismatch"
            } else {
                "unsupported_capability"
            },
        );
    }
    let mut external = spec.clone();
    external.tools[0].name = "external".into();
    denied(&config, &external, "tool_transport_mismatch");
    let policy = config.policies.get_mut("p").unwrap();
    policy.tool_descriptors = serde_json::from_value(json!({"lookup":{"policy":"deny"}})).unwrap();
    denied(&config, &spec, "tool_denied");
    let policy = config.policies.get_mut("p").unwrap();
    policy.tool_descriptors.clear();
    policy.mcp_servers.insert(
        "kernel_host".into(),
        json!({"type":"http","url":"https://private.invalid"}),
    );
    denied(&config, &spec, "tool_transport_mismatch");
}
