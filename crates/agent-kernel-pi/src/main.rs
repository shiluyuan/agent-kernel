//! Optional bridge-v1 adapter for the pinned Pi JSONL RPC dialect.
//! The sole argument is the absolute, administrator-controlled Pi executable.
mod turn;
mod wire;

use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, BufReader, Stdout},
    process::{Child, ChildStdin, ChildStdout, Command},
    time::timeout,
};
use turn::{Action, Turn};
use wire::{read, send};

const PI_VERSION: &str = "1.12.0";
const SETUP: Duration = Duration::from_secs(10);
const BUDGET: Duration = Duration::from_secs(300);

fn check_prepare(p: &Value) -> Result<()> {
    ensure!(
        p["op"] == "prepare" && p["version"] == 1 && p["backend"] == "bridge-v1",
        "unsupported bridge"
    );
    let cwd = Path::new(p["cwd"].as_str().context("missing cwd")?);
    ensure!(
        cwd.is_absolute() && cwd.canonicalize()? == std::env::current_dir()?.canonicalize()?,
        "workspace mismatch"
    );
    ensure!(
        p["capabilities"]
            .as_array()
            .is_some_and(|a| a.iter().all(|f| f == "stream")),
        "unsupported capability"
    );
    for key in [
        "model",
        "modelRef",
        "providerRef",
        "modelGateway",
        "reasoningEffort",
        "nativeSessionId",
        "systemPrompt",
    ] {
        ensure!(p[key].is_null(), "unsupported configuration");
    }
    for key in ["tools", "callbackTools"] {
        ensure!(
            p[key].as_array().is_some_and(Vec::is_empty),
            "tools unavailable"
        );
    }
    ensure!(
        p["mcpServers"]
            .as_object()
            .is_some_and(serde_json::Map::is_empty),
        "MCP unavailable"
    );
    Ok(())
}

async fn verify_version(pi: &Path) -> Result<()> {
    ensure!(pi.is_absolute() && pi.is_file(), "invalid executable");
    let mut child = Command::new(pi)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let mut text = String::new();
    child
        .stdout
        .take()
        .unwrap()
        .take(129)
        .read_to_string(&mut text)
        .await?;
    ensure!(
        text.len() <= 128 && child.wait().await?.success() && text.trim() == PI_VERSION,
        "unapproved Pi version"
    );
    Ok(())
}

struct Rpc {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

impl Rpc {
    fn start(pi: PathBuf) -> Result<Self> {
        // Remain in the Worker's dedicated process group for verified cleanup.
        let mut child = Command::new(pi)
            .args([
                "--mode",
                "rpc",
                "--no-session",
                "--no-tools",
                "--no-extensions",
                "--no-mcp",
                "--no-skills",
                "--no-prompt-templates",
                "--no-context-files",
                "--no-approve",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let input = child.stdin.take().unwrap();
        let output = BufReader::new(child.stdout.take().unwrap());
        Ok(Self {
            child,
            input,
            output,
        })
    }

    async fn idle_session(&mut self, id: &str) -> Result<String> {
        send(&mut self.input, json!({"type":"get_state","id":id})).await?;
        let reply = read(&mut self.output).await?;
        ensure!(
            reply["type"] == "response"
                && reply["command"] == "get_state"
                && reply["id"] == id
                && reply["success"] == true,
            "state mismatch"
        );
        let data = &reply["data"];
        ensure!(
            data["isStreaming"] == false
                && data["isCompacting"] == false
                && data["pendingMessageCount"] == 0,
            "session not idle"
        );
        if id == "initial" {
            ensure!(data["messageCount"] == 0, "nonempty Pi session");
        } else {
            ensure!(
                data["messageCount"].as_u64().is_some_and(|n| n >= 2),
                "missing final messages"
            );
        }
        Ok(data["sessionId"]
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.len() <= 512)
            .context("missing session id")?
            .into())
    }

    async fn prompt(&mut self, message: &str, session: &str, out: &mut Stdout) -> Result<Value> {
        send(
            &mut self.input,
            json!({"id":"prompt-1","type":"prompt","message":message}),
        )
        .await?;
        let mut buffered = std::collections::VecDeque::new();
        let mut bytes = 0;
        loop {
            let v = read(&mut self.output).await?;
            if v["type"] == "response" {
                ensure!(
                    v["command"] == "prompt" && v["id"] == "prompt-1",
                    "unrelated response"
                );
                if v["success"] == false {
                    return Ok(
                        json!({"op":"error","message":"Pi rejected the prompt before acceptance"}),
                    );
                }
                ensure!(v["success"] == true, "invalid acceptance");
                match v["data"]["disposition"].as_str() {
                    Some("handled") => {
                        return Ok(
                            json!({"op":"error","message":"Pi handled the prompt without starting a model run"}),
                        );
                    }
                    Some("started") => break,
                    // A fresh, dedicated session cannot safely own a queued prompt.
                    _ => anyhow::bail!("unconfirmed prompt"),
                }
            }
            bytes += serde_json::to_vec(&v)?.len();
            ensure!(
                buffered.len() < 64 && bytes <= wire::MAX,
                "pre-acceptance overflow"
            );
            buffered.push_back(v);
        }
        send(out, json!({"op":"accepted"})).await?;
        let mut turn = Turn::default();
        loop {
            let next = match buffered.pop_front() {
                Some(v) => v,
                None => read(&mut self.output).await?,
            };
            match turn.observe(&next)? {
                Action::Ignore => {}
                Action::Event(event) => send(out, event).await?,
                Action::Settle(outcome) => {
                    ensure!(buffered.is_empty(), "conflicting late event");
                    if outcome == "succeeded" {
                        ensure!(
                            self.idle_session("settled").await? == session,
                            "session changed"
                        );
                    }
                    return Ok(json!({"op":"end","outcome":outcome}));
                }
            }
        }
    }

    async fn retire(mut self, abort: bool) -> bool {
        if abort {
            let _ = timeout(
                Duration::from_millis(100),
                send(&mut self.input, json!({"type":"abort","id":"cancel-1"})),
            )
            .await;
        }
        drop(self.input);
        let close = async {
            // A restart or partial record after the idle reply contradicts
            // finality, even when the process exits with code zero.
            let mut trailing = [0_u8; 1];
            let clean = matches!(self.output.read(&mut trailing).await, Ok(0));
            clean && self.child.wait().await.is_ok_and(|exit| exit.success())
        };
        if matches!(timeout(Duration::from_millis(650), close).await, Ok(true)) {
            return true;
        }
        let _ = self.child.kill().await;
        false
    }
}

async fn run(out: &mut Stdout) -> Result<Value> {
    let mut args = std::env::args_os().skip(1);
    let path = PathBuf::from(args.next().context("missing Pi executable")?);
    ensure!(args.next().is_none(), "unexpected arguments");
    let mut input = BufReader::new(tokio::io::stdin());
    let p = read(&mut input).await?;
    check_prepare(&p)?;
    timeout(SETUP, verify_version(&path)).await??;
    let mut stop = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let mut rpc = Rpc::start(path)?;
    let session = timeout(SETUP, rpc.idle_session("initial")).await??;
    send(out, json!({"op":"ready","version":1,"sessionId":session})).await?;
    let run = read(&mut input).await?;
    ensure!(
        run["op"] == "run" && run["attachments"].as_array().is_some_and(Vec::is_empty),
        "unsupported input"
    );
    let message = run["input"].as_str().context("missing input")?;
    let result = tokio::select! {
        biased;
        _=stop.recv()=>None,
        result=timeout(BUDGET,rpc.prompt(message,&session,out))=>result.ok().and_then(Result::ok),
    };
    let clean = rpc.retire(result.is_none()).await;
    if let Some(frame) = result
        && (clean || frame["op"] == "error")
    {
        return Ok(frame);
    }
    Ok(json!({"op":"end","outcome":"interrupted"}))
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let mut out = tokio::io::stdout();
    let terminal = run(&mut out).await.unwrap_or_else(
        |_| json!({"op":"error","message":"Pi version, handshake or input unsupported"}),
    );
    let _ = send(&mut out, terminal).await;
}
