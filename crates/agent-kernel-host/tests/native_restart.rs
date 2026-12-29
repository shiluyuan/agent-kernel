//! Optional no-network tests. Build --example native_ticket first, then set
//! KERNEL_TICKET_BIN and KERNEL_CODEX_BIN to absolute paths.
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use std::{env, process::Command};

fn exercise(mode: &str, requests: u32, tickets: u32) -> Result<()> {
    let executable = env::var_os("KERNEL_TICKET_BIN")
        .context("set KERNEL_TICKET_BIN to the compiled native_ticket example")?;
    let codex =
        env::var_os("KERNEL_CODEX_BIN").context("set KERNEL_CODEX_BIN to pinned native Codex")?;
    let out = Command::new(executable)
        .arg(mode)
        .env_clear()
        .env("KERNEL_CODEX_BIN", codex)
        .env("PATH", "/usr/bin:/bin")
        .output()?;
    ensure!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let report: Value = serde_json::from_slice(&out.stdout)?;
    assert_eq!(report["case"], mode);
    assert_eq!(report["model"], "loopback");
    assert_eq!(report["requests"], requests);
    assert_eq!(report["tickets"], tickets);
    assert_eq!(report["resumed"], mode == "allow");
    assert_eq!(report["reconciled"], mode == "crash");
    Ok(())
}

#[test]
#[ignore = "requires native_ticket example and pinned native Codex"]
fn allowed_once_then_restart() -> Result<()> {
    exercise("allow", 4, 1)
}

#[test]
#[ignore = "requires native_ticket example and pinned native Codex"]
fn declined_approval_writes_nothing() -> Result<()> {
    exercise("deny", 2, 0)
}

#[test]
#[ignore = "requires native_ticket example and pinned native Codex"]
fn forced_host_termination_preserves_original_ticket() -> Result<()> {
    exercise("crash", 2, 1)
}
