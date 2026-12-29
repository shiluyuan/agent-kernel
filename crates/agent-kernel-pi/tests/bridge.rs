use anyhow::Result;
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

fn run(case: &str) -> Result<Vec<Value>> {
    let dir = tempfile::tempdir()?;
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/peer.sh");
    let mut process = Command::new(env!("CARGO_BIN_EXE_agent-kernel-pi"))
        .arg(peer)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("CASE", case)
        .current_dir(dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut input = process.stdin.take().unwrap();
    let caps = if case == "approval" {
        json!(["approval"])
    } else {
        json!(["stream"])
    };
    writeln!(
        input,
        "{}",
        json!({"op":"prepare","version":1,"backend":"bridge-v1","agentRef":"pi-test","cwd":dir.path(),"capabilities":caps,"tools":[],"callbackTools":[],"mcpServers":{}})
    )?;
    writeln!(
        input,
        "{}",
        json!({"op":"run","input":"hello","attachments":[]})
    )?;
    drop(input);
    let output = process.wait_with_output()?;
    assert!(output.status.success());
    let text = String::from_utf8(output.stdout)?;
    assert!(!text.contains("private"));
    let frames: Vec<Value> = text
        .lines()
        .map(serde_json::from_str)
        .collect::<Result<_, _>>()?;
    let commands = fs::read_to_string(dir.path().join("commands")).unwrap_or_default();
    if matches!(case, "old" | "approval") {
        assert!(commands.is_empty());
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0]["op"], "error");
    } else {
        assert_eq!(commands.matches("prompt-1").count(), 1, "{case}: {text}");
        assert_eq!(frames[0]["op"], "ready");
        assert_eq!(frames[0]["sessionId"], "fixture");
        assert_eq!(
            frames
                .iter()
                .filter(|v| v["op"] == "end" || v["op"] == "error")
                .count(),
            1
        );
    }
    Ok(frames)
}

#[test]
fn success_needs_final_stable_evidence() -> Result<()> {
    for case in ["normal", "retry", "follow"] {
        let frames = run(case)?;
        assert_eq!(frames[1]["op"], "accepted");
        assert_eq!(frames[2]["type"], "message.delta");
        assert_eq!(frames[2]["data"]["text"], "好");
        assert_eq!(frames[3]["type"], "message.completed");
        assert_eq!(frames[3]["data"]["text"], "好的");
        assert_eq!(
            frames[2]["data"]["messageId"],
            frames[3]["data"]["messageId"]
        );
        assert_eq!(frames[4], json!({"op":"end","outcome":"succeeded"}));
    }
    Ok(())
}

#[test]
fn no_acceptance_from_handled_wrong_queued_or_unsupported() -> Result<()> {
    for case in ["old", "approval", "handled", "wrong", "queued"] {
        let frames = run(case)?;
        assert!(
            frames
                .iter()
                .all(|f| f["op"] != "accepted" && f["outcome"] != "succeeded")
        );
        if case == "handled" {
            assert!(
                frames[1]["message"]
                    .as_str()
                    .unwrap()
                    .contains("without starting")
            );
        }
    }
    Ok(())
}

#[test]
fn cancellation_eof_pending_tool_and_late_restart_are_never_success() -> Result<()> {
    for case in [
        "aborted",
        "partial",
        "pending",
        "eof",
        "late",
        "after-idle",
        "tool",
        "empty-history",
    ] {
        let frames = run(case)?;
        let expected = if case == "aborted" {
            "cancelled"
        } else {
            "interrupted"
        };
        assert_eq!(
            frames.last().unwrap()["outcome"],
            expected,
            "{case}: {frames:?}"
        );
        assert_eq!(frames[1]["op"], "accepted");
    }
    Ok(())
}
