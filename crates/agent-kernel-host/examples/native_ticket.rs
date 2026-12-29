//! Offline K07 exercise. Build this example, point KERNEL_CODEX_BIN at the
//! pinned native CLI and run with allow, deny, crash, or no argument for all.
//! No user account, external endpoint, Node, Python, or shell is needed.
#[path = "native_ticket/loopback.rs"]
mod loopback;
use agent_kernel::{config::Config, server::Limits};
use agent_kernel_host::{
    client::WorkerConnection,
    receipts::{Effect, EffectQuery, VerifiedEffect},
    store::{SqliteStore, digest},
    turn::Lease,
};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, Read, Write},
    net::TcpListener,
    path::PathBuf,
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    time::{sleep, timeout},
};
use uuid::Uuid;

const MODEL: &str = "kernel-local-check";
const OWNER: &str = "fixture-owner";
const TOOL: &str = "create_ticket";

fn ticket_input() -> Value {
    json!({"summary":"Fix the failed check"})
}

#[derive(Clone, Serialize, Deserialize)]
struct Fixture {
    root: PathBuf,
    mode: String,
    codex: PathBuf,
    token: String,
    marker: String,
    effect: Effect,
}

impl Fixture {
    fn config(&self) -> Result<Value> {
        let root = &self.root;
        Ok(json!({
            "workspaces":{"project":root.join("workspace")},"timeoutSeconds":30,
            "backends":{"codex":{"command":self.codex,"args":["app-server","--listen","stdio://","--strict-config"],
                "env":{"HOME":root.join("home"),"CODEX_HOME":root.join("codex"),"TMPDIR":root.join("tmp"),
                    "PATH":"/usr/bin:/bin","NO_PROXY":"127.0.0.1,localhost","FIXTURE_TOKEN":self.token}}},
            "policies":{"default":{"backends":["codex"],"workspaces":["project"],"codexSandbox":"read-only",
                "capabilities":["stream","approval","mcp","callback-tools","native-resume"],
                "mcpServers":{"review":{"type":"stdio","command":env::current_exe()?,"args":["--mcp"]}},
                "tools":{"approve_ticket":{"description":"Review a proposed ticket","mcpServer":"review","inputSchema":loopback::schema()},
                    "create_ticket":{"description":"Create the approved ticket","inputSchema":loopback::schema()}}}}
        }))
    }
    async fn store(&self) -> Result<SqliteStore> {
        SqliteStore::open(self.root.join("host.sqlite")).await
    }
    fn business(&self) -> Result<Connection> {
        Ok(Connection::open(self.root.join("business.sqlite"))?)
    }

    // The downstream service, not the model or the Host log, owns deduplication.
    fn create_ticket(&self) -> Result<Value> {
        let mut db = self.business()?;
        let tx = db.transaction()?;
        let query = self.effect.query(OWNER, TOOL, &ticket_input())?;
        tx.execute(
            "INSERT INTO tickets(owner,boundary,effect,intent,summary) VALUES(?,?,?,?,?)
            ON CONFLICT(owner,boundary,effect) DO NOTHING",
            params![
                query.owner_id,
                query.boundary,
                query.effect_id,
                query.intent_hash,
                ticket_input()["summary"].as_str()
            ],
        )?;
        let receipt = lookup(&tx, query)?;
        tx.commit()?;
        Ok(receipt.result)
    }

    async fn invoke(
        &self,
        store: &SqliteStore,
        lease: &Lease,
        call: Value,
        approved: bool,
    ) -> Result<Value> {
        ensure!(
            approved
                && self.mode != "deny"
                && call["tool"] == TOOL
                && call["input"] == ticket_input()
                && call["callId"] == "call_create",
            "unexpected or unauthorized callback"
        );
        let op = call["operationId"]
            .as_str()
            .context("missing operation ID")?;
        let claim = store
            .claim_effect(lease, op, TOOL, &call["input"], &self.effect, approved)
            .await?;
        ensure!(claim.claimed, "duplicate dispatch");
        let fixture = self.clone();
        let receipt = tokio::task::spawn_blocking(move || fixture.create_ticket()).await??;
        if self.mode == "crash" {
            // The parent now kills this entire Host, before SQLite settlement.
            println!("{}", json!({"committed":true,"operation":op,"lease":lease}));
            io::stdout().flush()?;
            std::future::pending::<()>().await;
        }
        store
            .settle_tool(lease, op, "succeeded", Some(&receipt))
            .await?;
        Ok(receipt)
    }

    async fn turn(self, second: bool) -> Result<()> {
        let db = self.store().await?;
        let lease = Lease::new(OWNER, "case", if second { "second" } else { "first" });
        let config = self.config()?;
        let route = digest(&json!([OWNER, MODEL, config, "policy-v1"]))?;
        let config: Config = serde_json::from_value(config)?;
        let input = if second {
            "Repeat the previous reference.".to_owned()
        } else {
            format!(
                "Remember {}. Check the failure and request approval before creating one ticket.",
                self.marker
            )
        };
        let intent = json!({"input":input,"effect":self.effect});
        let claim = db
            .begin_with(&lease, &lease.run_id, &intent, 3000, Some(&route))
            .await?;
        ensure!(
            claim.created && claim.native_session_id.is_some() == second,
            "invalid continuation"
        );
        let mut spec = json!({"sessionId":lease.session_id,"runId":lease.run_id,
            "executionId":lease.execution_id,"epoch":lease.epoch,"backend":"codex","workspaceRef":"project",
            "policyRef":"default","input":input,"model":MODEL,
            "requiredCapabilities":["stream","approval","mcp","callback-tools","native-resume"],
            "tools":[{"name":"approve_ticket","transport":"mcp"},{"name":TOOL,"transport":"callback"}]});
        if let Some(native) = claim.native_session_id {
            spec["nativeSessionId"] = native.into()
        }
        let heartbeat = tokio::spawn({
            let (store, lease) = (db.clone(), lease.clone());
            async move {
                loop {
                    sleep(Duration::from_secs(1)).await;
                    if store.heartbeat(&lease).await.is_err() {
                        break;
                    }
                }
            }
        });
        let worker = WorkerConnection::embedded(config, Limits::default());
        let lane = worker.open().await?;
        let control = lane.control(&lease);
        let approved = Arc::new(AtomicBool::new(false));
        let decision = if self.mode == "deny" { "deny" } else { "allow" };
        let result=lane.run(&lease,spec,Duration::from_secs(40),{
            |fact|{
                let (store,lease,control,approved)=(db.clone(),lease.clone(),control.clone(),approved.clone());
                async move {
                    let commit=store.commit(&lease,&fact).await?;
                    let data=&fact["data"];
                    if commit.inserted {
                        match fact["type"].as_str() {
                            Some("runtime.process_bound")=>eprintln!("Host {} -> Codex {}",std::process::id(),data["pid"]),
                            Some("approval.requested")=>{
                                ensure!(!second && data["title"]=="mcp__review__approve_ticket" && data["callId"]=="call_approval",
                                    "unexpected approval scope");
                                let req=data["requestId"].as_str().context("missing request ID")?;
                                ensure!(store.claim_decision(&lease,req,"review-1",&json!(decision),true).await?,"duplicate decision");
                                control.send("approval.resolve",json!({"requestId":req,"optionId":decision,"clientRequestId":"review-1"})).await?;
                            }
                            Some("approval.resolved")=>{
                                ensure!(data["optionId"]==decision,"decision mismatch");
                                approved.store(decision=="allow",Ordering::SeqCst);
                            }
                            Some("run.closed")=>ensure!(commit.status=="succeeded","unconfirmed outcome: {data}"),
                            _=>()
                        }
                    }
                    Ok(commit.through)
                }
            }
        },{
            let (fixture,store,lease)=(self.clone(),db.clone(),lease.clone());
            let approved=approved.clone();
            move |call|{
                let (fixture,store,lease,approved)=(fixture.clone(),store.clone(),lease.clone(),approved.clone());
                async move {fixture.invoke(&store,&lease,call,approved.load(Ordering::SeqCst)).await}
            }
        }).await;
        heartbeat.abort();
        if result.is_err() {
            let _ = db.finish(&lease, "interrupted").await;
        }
        let end = result?;
        ensure!(end["data"]["cleanup"] == "confirmed", "cleanup missing");
        drop(control);
        worker.drain(Duration::from_secs(8)).await?;
        let history = db.history(OWNER, "case", claim.cursor, 100).await?;
        let expected = if second {
            &self.marker
        } else if self.mode == "deny" {
            "Denied"
        } else {
            "TICKET-1"
        };
        ensure!(
            history.active.is_none()
                && history
                    .events
                    .iter()
                    .any(|e| e["type"] == "message.completed" && e["data"]["text"] == *expected),
            "missing final answer"
        );
        if !second {
            ensure!(
                history
                    .events
                    .iter()
                    .filter(
                        |e| e["type"] == "approval.resolved" && e["data"]["optionId"] == decision
                    )
                    .count()
                    == 1,
                "missing approval evidence"
            );
        }
        Ok(())
    }

    async fn stage(&self, second: bool) -> Result<()> {
        let mut child = Command::new(env::current_exe()?)
            .arg(if second { "--second" } else { "--first" })
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", self.root.join("home"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        child
            .stdin
            .take()
            .unwrap()
            .write_all(&serde_json::to_vec(self)?)
            .await?;
        let mut reader = BufReader::new(child.stdout.take().unwrap()).lines();
        if self.mode == "crash" {
            let line = reader
                .next_line()
                .await?
                .context("missing business commit")?;
            let signal: Value = serde_json::from_str(&line)?;
            ensure!(signal["committed"] == true, "missing business commit");
            child.kill().await?;
            ensure!(!child.wait().await?.success(), "expected forced stop");
            let db = self.store().await?;
            let previous: Lease = serde_json::from_value(signal["lease"].clone())?;
            let operation = signal["operation"].as_str().context("missing operation")?;
            timeout(Duration::from_secs(8), async {
                loop {
                    if !db.recover().await?.is_empty() {
                        return Ok::<_, anyhow::Error>(());
                    }
                    sleep(Duration::from_millis(100)).await;
                }
            })
            .await??;
            ensure!(
                db.tool_receipt(&previous, operation)
                    .await?
                    .context("claim missing")?
                    .status
                    == "unknown",
                "expected unknown"
            );
            // This is a reconciliation-only lease. Do not resume the lost engine.
            let holder = Lease::new(OWNER, "audit", "read-back");
            db.begin(&holder, "reconcile", &json!("verify ticket"))
                .await?;
            let claim = db
                .claim_effect(&holder, "lookup", TOOL, &ticket_input(), &self.effect, true)
                .await?;
            ensure!(
                !claim.claimed && claim.status == "unknown",
                "unintended retry"
            );
            let receipt = db
                .reconcile_effect(&holder, "lookup", &self.effect, true, |query| async move {
                    let business = Connection::open_with_flags(
                        self.root.join("business.sqlite"),
                        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
                    )?;
                    Ok(Some(lookup(&business, query)?))
                })
                .await?;
            ensure!(
                receipt
                    .result
                    .as_ref()
                    .is_some_and(|r| r["output"] == "TICKET-1"),
                "lost original receipt"
            );
            ensure!(
                db.tool_receipt(&previous, operation)
                    .await?
                    .context("receipt missing")?
                    .result
                    == receipt.result,
                "not reconciled"
            );
            db.finish(&holder, "cancelled").await?;
            return Ok(());
        }
        ensure!(child.wait().await?.success(), "native Host failed");
        Ok(())
    }
}

fn lookup(db: &Connection, query: EffectQuery) -> Result<VerifiedEffect> {
    let (id, hash): (u64, String) = db.query_row(
        "SELECT id,intent FROM tickets WHERE owner=? AND boundary=? AND effect=?",
        params![query.owner_id, query.boundary, query.effect_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    ensure!(hash == query.intent_hash, "different business intent");
    Ok(VerifiedEffect {
        query,
        status: "succeeded".into(),
        result: json!({"status":"succeeded","output":format!("TICKET-{id}")}),
    })
}

async fn exercise(mode: &str) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    for path in ["workspace", "home", "codex", "tmp"] {
        fs::create_dir(root.join(path))?;
    }
    let codex = PathBuf::from(
        env::var_os("KERNEL_CODEX_BIN")
            .context("set KERNEL_CODEX_BIN to the pinned native Codex executable")?,
    )
    .canonicalize()?;
    let version = Command::new(&codex)
        .arg("--version")
        .env_clear()
        .env("HOME", root.join("home"))
        .env("CODEX_HOME", root.join("codex"))
        .env("PATH", "/usr/bin:/bin")
        .current_dir(root.join("workspace"))
        .kill_on_drop(true)
        .output()
        .await?;
    let pinned: Value =
        serde_json::from_str(include_str!("../../../bridges/codex-cli/package.json"))?;
    let version = String::from_utf8(version.stdout)?.trim().to_owned();
    ensure!(
        version
            == format!(
                "codex-cli {}",
                pinned["dependencies"]["@openai/codex"].as_str().unwrap()
            ),
        "unexpected Codex version"
    );
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    fs::write(
        root.join("codex/config.toml"),
        format!(
            r#"model_provider="fixture"
project_doc_max_bytes=0
web_search="disabled"
check_for_update_on_startup=false
analytics.enabled=false
features.shell_tool=false
features.plugins=false
[model_providers.fixture]
name="Local Responses"
base_url="http://127.0.0.1:{port}/v1"
wire_api="responses"
env_key="FIXTURE_TOKEN"
supports_websockets=false
request_max_retries=0
stream_max_retries=0
"#
        ),
    )?;
    let fixture = Fixture {
        root,
        mode: mode.into(),
        codex,
        token: Uuid::new_v4().to_string(),
        marker: Uuid::new_v4().to_string(),
        effect: Effect {
            boundary: "support".into(),
            effect_id: Uuid::new_v4().to_string(),
            target: "demo-project".into(),
            authorization: "ticket-review-v1".into(),
        },
    };
    fixture.business()?.execute_batch(
        "CREATE TABLE tickets(id INTEGER PRIMARY KEY,owner TEXT,boundary TEXT,effect TEXT,
        intent TEXT,summary TEXT, UNIQUE(owner,boundary,effect))",
    )?;
    let peer = std::thread::spawn({
        let fixture = fixture.clone();
        move || loopback::serve(listener, fixture)
    });
    let result = async {
        fixture.stage(false).await?;
        if mode == "allow" {
            fixture.stage(true).await?;
        }
        Ok::<_, anyhow::Error>(())
    }
    .await;
    if result.is_err() && !peer.is_finished() {
        return result;
    }
    let requests = peer
        .join()
        .map_err(|_| anyhow::anyhow!("loopback failed"))??;
    result?;
    let rows: u64 = fixture
        .business()?
        .query_row("SELECT COUNT(*) FROM tickets", [], |r| r.get(0))?;
    ensure!(rows == u64::from(mode != "deny"), "incorrect ticket count");
    println!(
        "{}",
        json!({"case":mode,"codex":version,"model":"loopback","requests":requests,"tickets":rows,
        "resumed":mode=="allow","reconciled":mode=="crash"})
    );
    Ok(())
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let arg = env::args().nth(1);
    let cases = match arg.as_deref() {
        Some("--mcp") => return loopback::mcp(),
        Some(command @ ("--first" | "--second")) => {
            let fixture: Fixture = serde_json::from_reader(io::stdin().take(16384))?;
            return fixture.turn(command == "--second").await;
        }
        Some(mode @ ("allow" | "deny" | "crash")) => vec![mode],
        None => vec!["allow", "deny", "crash"],
        _ => bail!("usage: native_ticket [allow|deny|crash]"),
    };
    for mode in cases {
        timeout(Duration::from_secs(100), exercise(mode)).await??;
    }
    Ok(())
}
