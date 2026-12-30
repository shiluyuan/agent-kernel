use agent_kernel_host::{
    definition::AgentDefinition,
    service::{self, Options},
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::json;
use std::{
    io::{Write, stdout},
    path::Path,
};
use tokio::io::BufReader;

async fn echo() -> Result<()> {
    let mut input = BufReader::new(tokio::io::stdin());
    let prepare = agent_kernel::protocol::read_frame(&mut input)
        .await?
        .context("missing handshake")?;
    ensure!(
        prepare["op"] == "prepare" && prepare["version"] == 1 && prepare["agentRef"] == "echo",
        "invalid handshake"
    );
    println!(
        "{}",
        json!({"op":"ready","version":1,"sessionId":uuid::Uuid::new_v4().to_string()})
    );
    stdout().flush()?;
    let frame = agent_kernel::protocol::read_frame(&mut input)
        .await?
        .context("missing command")?;
    ensure!(frame["op"] == "run", "invalid command");
    let text = frame["input"].as_str().context("missing input")?;
    println!("{}", json!({"op":"accepted"}));
    for (kind, content) in [
        ("message.delta", "echo ".to_owned()),
        ("message.completed", format!("echo {text}")),
    ] {
        println!(
            "{}",
            json!({"op":"event","type":kind,"data":{"role":"assistant","messageId":"echo","text":content}})
        );
    }
    println!("{}", json!({"op":"end","outcome":"succeeded"}));
    stdout().flush()?;
    Ok(())
}

fn init(root: &Path) -> Result<()> {
    std::fs::create_dir(root).context("create a new directory, refusing to overwrite")?;
    for (path, body) in [
        (
            "agent.yaml",
            include_str!("../../../examples/apps/hello/agent.yaml"),
        ),
        (
            "AGENTS.md",
            include_str!("../../../examples/apps/hello/AGENTS.md"),
        ),
    ] {
        std::fs::File::create_new(root.join(path))?.write_all(body.as_bytes())?;
    }
    Ok(())
}

fn main() -> Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let result = runtime.block_on(run());
    // Tokio stdio may still be waiting on a pipe owned by a stopped peer.
    runtime.shutdown_timeout(std::time::Duration::from_millis(200));
    result
}

async fn shutdown() {
    #[cfg(unix)]
    if let Ok(mut term) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
    {
        tokio::select! { _ = term.recv() => {}, _ = tokio::signal::ctrl_c() => {} }
        return;
    }
    let _ = tokio::signal::ctrl_c().await;
}

async fn run() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let cmd = args.first().map(String::as_str).unwrap_or("--help");
    if cmd == "--version" {
        println!(
            "agent-kernel-host {} (managed/1)",
            env!("CARGO_PKG_VERSION")
        );
        return Ok(());
    }
    if cmd == "mcp-host" {
        return agent_kernel::relay::proxy().await;
    }
    if cmd == "echo-bridge" {
        return echo().await;
    }
    if cmd == "runtime" {
        ensure!(
            args.get(1).is_some_and(|value| value == "--stdio"),
            "runtime requires --stdio"
        );
        return agent_kernel_host::runtime_stdio::serve(&args[2..]).await;
    }
    if cmd == "lease" {
        ensure!(
            args.get(1).is_some_and(|value| value == "--stdio"),
            "lease requires --stdio"
        );
        return agent_kernel_host::lease_stdio::serve(&args[2..]).await;
    }
    if cmd == "--help" {
        println!(
            "agent-kernel-host init DIR --template minimal\nagent-kernel-host check DIR --offline\nagent-kernel-host check DIR [--profile ID] [--deployment FILE]\nagent-kernel-host run DIR --input TEXT\nagent-kernel-host serve DIR (--stdio | --listen 127.0.0.1:PORT)\nagent-kernel-host runtime --stdio [--db PATH] [--max-sessions N] [--max-active N] [--idle-ms N]\nagent-kernel-host lease --stdio [--db PATH] [--max-sessions N]\nLease stdio protocol is agent-kernel-lease/v1. Check ignores --db. Run and serve require --db PATH with --deployment FILE. HTTP requires AGENT_HOST_TOKEN."
        );
        return Ok(());
    }
    let root = Path::new(args.get(1).context("expected application directory")?);
    match cmd {
        "init" if args.len() == 2 || args[2..] == ["--template", "minimal"] => return init(root),
        "check" if args[2..] == ["--offline"] => {
            let data = AgentDefinition::load(root)?.plan();
            println!("{data}");
            return Ok(());
        }
        "check" | "run" | "serve" => (),
        _ => bail!("unknown command"),
    }
    let mut options = Options {
        root: root.into(),
        db: ":memory:".into(),
        deployment: None,
    };
    let mut input = None;
    let mut requested = None;
    let mut stdio = false;
    let mut listen = None;
    let mut flags = args[2..].iter();
    let mut seen = std::collections::HashSet::new();
    while let Some(flag) = flags.next() {
        ensure!(seen.insert(flag), "duplicate option");
        if flag == "--stdio" && cmd == "serve" {
            stdio = true;
            continue;
        }
        let v = flags.next().context("missing option value")?;
        match flag.as_str() {
            "--listen" if cmd == "serve" => listen = Some(v.parse()?),
            "--db" => options.db = v.into(),
            "--deployment" => options.deployment = Some(v.into()),
            "--profile" if cmd == "check" => requested = Some(v),
            "--input" if cmd == "run" => input = Some(v),
            _ => bail!("unknown option"),
        }
    }
    if cmd == "check" {
        // Opening a real store performs migrations and lease recovery. A
        // preflight must never touch it, even for an invalid profile.
        options.db = ":memory:".into();
    } else {
        ensure!(
            options.deployment.is_none() || options.db != Path::new(":memory:"),
            "configured deployments require --db"
        );
    }
    ensure!(!stdio || listen.is_none(), "choose a single transport");
    agent_kernel::process::subreaper()?;
    if stdio {
        return service::serve_until(options, shutdown()).await;
    }
    if let Some(addr) = listen {
        let token = std::env::var("AGENT_HOST_TOKEN").context("missing AGENT_HOST_TOKEN")?;
        let app = options.standalone().await?;
        return agent_kernel_host::http::serve(app, addr, token, shutdown()).await;
    }
    ensure!(cmd != "serve", "specify --stdio or --listen");
    let (app, response) = if cmd == "check" {
        let app = options.standalone().await?;
        ensure!(
            requested.is_none_or(|p| p == &app.definition().manifest().profile_ref),
            "PROFILE_MISMATCH"
        );
        let preview = app.preview().await?;
        (app, preview)
    } else {
        let text = input.context("expected --input TEXT")?;
        ensure!(
            !text.trim().is_empty() && text.len() <= 65536,
            "INVALID_INPUT"
        );
        let app = options.standalone().await?;
        let receipt = app.quickstart(text).await?;
        (app, json!(receipt))
    };
    println!("{response}");
    app.close().await
}
