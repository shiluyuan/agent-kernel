use agent_kernel::{config::Config, server::Limits};
use agent_kernel_host::{
    AgentApp,
    app::AppBuilder,
    definition::AgentDefinition,
    profile::Profile,
    runtime::Run,
    store::{SqliteStore, digest},
    turn::Lease,
};
use anyhow::Result;
use serde_json::{Value, json};
use std::{fs, process::Command, sync::Arc, time::Duration};
use tokio::{sync::Notify, time::timeout};

async fn app(store: SqliteStore, wait: Option<Arc<Notify>>) -> Result<AgentApp> {
    let mut manifest = json!({"apiVersion":"agent.app/v1","id":"hello","version":"1.0.0","profileRef":"local-demo"});
    if wait.is_some() {
        manifest["hooks"] =
            json!([{"event":"UserPromptSubmit","handlerRef":"test","timeoutMs":10000}]);
    }
    let def =
        AgentDefinition::from_parts(manifest, [("AGENTS.md".to_owned(), "hello".into())].into())?;
    let mut profile = Profile::new("local-demo", "bridge-v1", "scope", "demo", "1")?;
    profile.policy_ref = Some("demo".into());
    profile.agent_ref = Some("echo".into());
    profile.grant_native(&["stream"])?;
    let mut builder = AppBuilder::new(def);
    builder.profile(profile)?;
    if let Some(n) = wait {
        builder.hook("test", move |_| {
            n.notify_one();
            std::future::pending::<Result<Value>>()
        })?;
    }
    let config: Config = serde_json::from_value(json!({
        "workspaces":{"demo":std::env::temp_dir().canonicalize()?},
        "policies":{"demo":{"workspaces":["demo"],"backends":["bridge-v1"],"bridgeAgents":["echo"],"capabilities":["stream"]}},
        "backends":{},"bridgeAgents":{"echo":{"program":{"command":env!("CARGO_BIN_EXE_agent-kernel-host"),"args":["echo-bridge"]},"capabilities":["stream"]}},
        "timeoutSeconds":10
    }))?;
    AgentApp::configured(builder.build()?, config, store, "owner", Limits::default()).await
}

fn owner() -> Result<String> {
    digest(&json!(["scope", "owner", "hello"]))
}

#[test]
fn cli_preflight_and_missing_run_input_never_open_the_requested_store() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let db = temp.path().join("untouched.sqlite");
    let host = env!("CARGO_BIN_EXE_agent-kernel-host");
    for (command, flags, error) in [
        ("check", &["--profile", "local-demo"][..], None),
        (
            "check",
            &["--profile", "other"][..],
            Some("PROFILE_MISMATCH"),
        ),
        ("run", &[][..], Some("expected --input TEXT")),
    ] {
        let result = Command::new(host)
            .args([command, "../../examples/apps/hello"])
            .args(flags)
            .arg("--db")
            .arg(&db)
            .output()?;
        let stderr = String::from_utf8_lossy(&result.stderr);
        assert_eq!(result.status.success(), error.is_none(), "{stderr}");
        if let Some(expected) = error {
            assert!(stderr.contains(expected), "{stderr}");
        }
        assert!(!db.try_exists()?);
    }
    Ok(())
}

#[test]
fn cli_deployment_preflight_checks_worker_without_a_persistent_store() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let base = temp.path().canonicalize()?;
    let root = base.join("app");
    let config = base.join("worker.json");
    let deployment = base.join("deployment.json");
    let host = env!("CARGO_BIN_EXE_agent-kernel-host");
    fs::create_dir(&root)?;
    fs::write(
        root.join("agent.yaml"),
        "apiVersion: agent.app/v1\nid: hello\nversion: 1.0.0\nprofileRef: staging\n",
    )?;
    fs::write(root.join("AGENTS.md"), "Answer concisely.")?;
    let capabilities = ["stream", "system-prompt"];
    fs::write(
        &config,
        serde_json::to_vec(&json!({
            "workspaces":{"demo":base},
            "policies":{"demo":{"workspaces":["demo"],"backends":["bridge-v1"],
                "bridgeAgents":["echo"],"capabilities":capabilities}},
            "backends":{},"bridgeAgents":{"echo":{"program":{"command":host,"args":["echo-bridge"]},
                "capabilities":capabilities}},
            "timeoutSeconds":10
        }))?,
    )?;
    fs::write(
        &deployment,
        serde_json::to_vec(&json!({
            "id":"staging","owner":"tester","config":config,"backend":"bridge-v1",
            "identityDomain":"demo","workspaceRef":"demo","policyRef":"demo",
            "revision":"1","agentRef":"echo","grants":{"stream":"native","system-prompt":"native"}
        }))?,
    )?;
    let result = Command::new(host)
        .arg("check")
        .arg(&root)
        .args(["--profile", "staging", "--deployment"])
        .arg(&deployment)
        .output()?;
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let report: Value = serde_json::from_slice(&result.stdout)?;
    assert_eq!(report["profiles"]["primary"]["worker"]["valid"], true);
    let missing_db = Command::new(host)
        .arg("run")
        .arg(&root)
        .args(["--input", "hello", "--deployment"])
        .arg(&deployment)
        .output()?;
    assert!(!missing_db.status.success());
    assert!(String::from_utf8_lossy(&missing_db.stderr).contains("require --db"));
    Ok(())
}

#[tokio::test]
async fn concurrent_replay_reuses_claim_and_cursors_are_run_scoped() -> Result<()> {
    let store = SqliteStore::open(":memory:").await?;
    let host = app(store.clone(), None).await?;
    let (x, y) = tokio::join!(
        host.start("s", "same", "first"),
        host.start("s", "same", "first")
    );
    let (x, y) = (x?, y?);
    assert_ne!(x.created, y.created);
    assert_eq!(x.run_id, y.run_id);
    let first = host.result(&x).await?;
    assert_eq!(first.text, "echo first");
    let second = host.start("s", "next", "你好").await?;
    let result = host.result(&second).await?;
    assert_eq!(result.text, "echo 你好");
    assert_eq!(first.cursor, second.cursor);
    let mut forged = Run {
        cursor: result.cursor,
        ..second.clone()
    };
    assert_eq!(host.result(&forged).await?.text, result.text);
    assert!(
        host.events(&x, result.cursor, Duration::ZERO)
            .await
            .is_err()
    );
    assert!(host.events(&second, 1, Duration::ZERO).await.is_err());
    assert!(
        host.events(&second, result.cursor, Duration::ZERO)
            .await?
            .done
    );
    forged.session_id = "unrelated".into();
    assert!(host.result(&forged).await.is_err());
    let history = store.history(&owner()?, "s", 0, 100).await?;
    assert_eq!(
        history
            .events
            .iter()
            .filter(|e| e["type"] == "run.status")
            .count(),
        2
    );
    host.close().await
}

#[tokio::test]
async fn cancelled_prompt_does_not_pin_a_lease_or_launch_a_worker() -> Result<()> {
    let store = SqliteStore::open(":memory:").await?;
    let entered = Arc::new(Notify::new());
    let host = app(store.clone(), Some(entered.clone())).await?;
    tokio::select! {
        outcome = host.start("s","request","prompt")=>panic!("unexpected dispatch {outcome:?}"),
        outcome = timeout(Duration::from_secs(2),entered.notified())=>outcome?,
    }
    let history = timeout(Duration::from_secs(2), async {
        loop {
            let row = store.history(&owner()?, "s", 0, 64).await?;
            if row.active.is_none() {
                break Ok::<_, anyhow::Error>(row);
            }
            tokio::task::yield_now().await;
        }
    })
    .await??;
    assert_eq!(history.events.len(), 1);
    assert_eq!(history.events[0]["data"]["status"], "cancelled");
    assert!(!host.start("s", "request", "prompt").await?.created);
    host.close().await
}

#[tokio::test]
async fn restart_before_expiry_reaps_only_its_own_abandoned_run() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let db = temp.path().join("runtime.sqlite");
    let old = SqliteStore::open(&db).await?;
    let host = app(SqliteStore::open(&db).await?, None).await?;
    for scope in [owner()?, "other".into()] {
        old.begin_with(
            &Lease::new(&scope, "s", "stale"),
            "request",
            &json!("hi"),
            100,
            None,
        )
        .await?;
    }
    // Stop the old writer. The Host has already completed its initial recovery scan.
    drop(old);
    let (run, status) = host.lookup_run("stale").await?;
    assert_eq!(status, "running");
    let result = timeout(Duration::from_secs(9), host.result(&run)).await??;
    assert_eq!(result.status, "interrupted");
    assert!(
        SqliteStore::open_read_only(&db)
            .await?
            .history("other", "s", 0, 1)
            .await?
            .active
            .is_some()
    );
    host.close().await
}
