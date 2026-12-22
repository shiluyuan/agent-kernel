use agent_kernel::{config::Config, host, process};
use anyhow::{Context, Result, bail};
use std::path::Path;
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|x| x == "--version") {
        println!("agent-kernel {}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    if args.is_empty() || args.iter().any(|x| x == "--help") {
        println!(
            "agent-kernel serve --stdio --config FILE [--pool session|shared --capacity N]\nagent-kernel doctor --json --config FILE"
        );
        return Ok(());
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
        "serve" => {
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
