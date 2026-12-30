use agent_kernel::{config::Config, host, process, server};
use anyhow::{Context, Result, bail};
use std::path::Path;

mod gateway_cli;

fn server_limits(args: &[String]) -> Result<server::Limits> {
    let mut limits = server::Limits::default();
    let mut seen = std::collections::HashSet::new();
    let mut rest = args.iter().map(String::as_str);
    while let Some(key) = rest.next() {
        anyhow::ensure!(seen.insert(key), "duplicate server option: {key}");
        if key == "--stdio" {
            continue;
        }
        if key == "--session-only" {
            limits.session_only = true;
            continue;
        }
        let value = rest.next().context("missing server option value")?;
        if key != "--config" {
            if let Some(backend) = key.strip_prefix("--mode-") {
                limits.set_mode_override(backend, value)?;
            } else {
                limits.set_numeric(key, value)?;
            }
        }
    }
    anyhow::ensure!(seen.contains("--stdio"), "server requires --stdio");
    limits.validate()?;
    Ok(limits)
}
fn main() -> Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let result = runtime.block_on(run());
    // The host has already drained its jobs and reaped its engines. Tokio's
    // blocking stdio threads can still be waiting on a pipe owned by the host.
    // Do not let those OS reads/writes keep this process alive indefinitely.
    runtime.shutdown_timeout(std::time::Duration::from_millis(200));
    result
}

async fn run() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|x| x == "--version") {
        println!("agent-kernel {}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    if args.is_empty() || args.iter().any(|x| x == "--help") {
        let limits = server::Limits::numeric_flags()
            .map(|flag| format!("[{flag} N]"))
            .collect::<Vec<_>>()
            .join(" ");
        println!(
            "agent-kernel serve --stdio --config FILE [--pool session|shared --capacity N]\nagent-kernel server --stdio --config FILE {limits} [--session-only] [--mode-codex MODE --mode-claude MODE --mode-dsh MODE]\nagent-kernel doctor --json --config FILE\nagent-kernel gateway --stdio"
        );
        return Ok(());
    }
    if args[0] == "gateway" {
        anyhow::ensure!(
            args[1..] == ["--stdio"],
            "usage: agent-kernel gateway --stdio"
        );
        return gateway_cli::run();
    }
    if args.first().is_some_and(|a| a == "mcp-host") {
        return agent_kernel::relay::proxy().await;
    }
    let path = args
        .windows(2)
        .find(|pair| pair[0] == "--config")
        .context("--config FILE required")?;
    let cfg = Config::from_file(Path::new(&path[1]))?;
    match args[0].as_str() {
        "serve" | "server" => {
            process::subreaper()?;
            #[cfg(unix)]
            let mut term =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
            let shutdown = async {
                #[cfg(unix)]
                tokio::select! {_=term.recv()=>{},_=tokio::signal::ctrl_c()=>{}}
                #[cfg(not(unix))]
                let _ = tokio::signal::ctrl_c().await;
            };
            if args[0] == "server" {
                return server::serve_until(
                    cfg,
                    tokio::io::BufReader::new(tokio::io::stdin()),
                    tokio::io::stdout(),
                    shutdown,
                    server_limits(&args[1..])?,
                )
                .await;
            }
            if let Some(pos) = args.iter().position(|s| s == "--pool") {
                let shared = match args.get(pos + 1).map(String::as_str) {
                    Some("shared") => true,
                    Some("session") => false,
                    _ => bail!("unknown runtime mode"),
                };
                let limit = args
                    .windows(2)
                    .find(|w| w[0] == "--capacity")
                    .context("--capacity required")?[1]
                    .parse()?;
                return host::serve_pool_until(
                    cfg,
                    tokio::io::BufReader::new(tokio::io::stdin()),
                    tokio::io::stdout(),
                    shutdown,
                    shared,
                    limit,
                )
                .await;
            }
            host::serve_until(
                cfg,
                tokio::io::BufReader::new(tokio::io::stdin()),
                tokio::io::stdout(),
                shutdown,
            )
            .await
        }
        "doctor" => {
            println!("{}", cfg.doctor());
            Ok(())
        }
        _ => bail!("unknown command"),
    }
}
