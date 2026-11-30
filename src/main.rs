use agent_kernel::{config::Config, host, process};
use anyhow::{Context, Result, bail};
use serde_json::json;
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
            "agent-kernel serve --stdio --config FILE\nagent-kernel doctor --json --config FILE"
        );
        return Ok(());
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
            host::serve_until(
                cfg,
                tokio::io::BufReader::new(tokio::io::stdin()),
                tokio::io::stdout(),
                shutdown,
            )
            .await
        }
        "doctor" => {
            let inspect = |name: &str, p: &agent_kernel::config::Program| {
                let state = if !p.command.is_absolute() || !p.command.is_file() {
                    "missing"
                } else if name == "acp-v2" && !cfg!(feature = "acp-v2") {
                    "feature_disabled"
                } else {
                    "installed_unverified"
                };
                json!({"state":state,"command":p.command})
            };
            let backends = cfg
                .backends
                .iter()
                .map(|(name, p)| (name.clone(), inspect(name, p)))
                .collect::<serde_json::Map<_, _>>();
            let agents = cfg
                .acp_agents
                .iter()
                .map(|(name, p)| (name.clone(), inspect("acp-v1", p)))
                .collect::<serde_json::Map<_, _>>();
            println!(
                "{}",
                json!({"kernelVersion":env!("CARGO_PKG_VERSION"),"protocol":1,"backends":backends,"acpAgents":agents})
            );
            Ok(())
        }
        _ => bail!("unknown command"),
    }
}
