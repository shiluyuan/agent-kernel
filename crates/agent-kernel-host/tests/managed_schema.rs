//! Validate the documented wire, then replay the client side against the
//! actual Host binary. This trace only uses the Rust loopback deployment.
use agent_kernel::protocol::read_frame;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{collections::BTreeMap, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    process::Command,
    time::timeout,
};

const TRACE: &str = include_str!("../../../docs/examples/managed-host-trace.jsonl");
const SCHEMA: &str = include_str!("../../../docs/contracts/managed-host.schema.json");

fn validator(sub: &str) -> Result<jsonschema::Validator> {
    let mut schema: Value = serde_json::from_str(SCHEMA)?;
    if !sub.is_empty() {
        schema = json!({"$defs":schema["$defs"],"$ref":format!("#/$defs/{sub}")});
    }
    Ok(jsonschema::validator_for(&schema)?)
}

#[test]
fn trace_is_paired_and_responses_match_method() -> Result<()> {
    let mut pending = BTreeMap::new();
    let all = validator("")?;
    let caps = jsonschema::validator_for(&serde_json::from_str(include_str!(
        "../../../docs/contracts/capability-report.schema.json"
    ))?)?;
    for line in TRACE.lines() {
        let record: Value = serde_json::from_str(line)?;
        let frame = &record["frame"];
        ensure!(all.is_valid(frame), "invalid documented frame {frame}");
        let id = frame["id"].as_str().unwrap().to_owned();
        let from_host = record["direction"] == "host-to-client";
        if let Some(method) = frame["method"].as_str() {
            assert_eq!(method == "invoke", from_host);
            assert!(pending.insert(id, method.to_owned()).is_none());
        } else {
            let method = pending.remove(&id).context("unmatched id")?;
            assert_ne!(method == "invoke", from_host);
            if let Some(result) = frame.get("result") {
                ensure!(
                    validator(&format!("result.{method}"))?.is_valid(result),
                    "incorrect method result"
                );
                if method == "preview" {
                    assert!(caps.is_valid(&result["profiles"]["primary"]["capabilities"]));
                }
            }
        }
    }
    assert!(pending.is_empty());
    Ok(())
}

#[test]
fn errors_reverse_calls_and_strict_negatives() -> Result<()> {
    let all = validator("")?;
    let run = json!({"sessionId":"s","runId":"r","created":true,"cursor":0});
    for frame in [
        json!({"id":"host:2","method":"invoke","params":{"kind":"tool","name":"read","arguments":{"id":1}}}),
        json!({"id":"host:2","result":{"count":2}}),
        json!({"id":"host:3","method":"invoke","params":{"kind":"hook","name":"scope","arguments":{}}}),
        json!({"id":"host:3","error":{"code":"CALLBACK_FAILED"}}),
        json!({"id":"client-2","method":"control","params":{"run":run,"commandId":"c","action":{"type":"approval","requestId":"a","optionId":"deny"}}}),
        json!({"id":"client-2","result":{"accepted":true}}),
    ] {
        assert!(all.is_valid(&frame), "{frame}");
    }
    for frame in [
        json!({"id":"host:2","method":"preview","params":{}}),
        json!({"id":"x","method":"invoke","params":{"kind":"tool","name":"read","arguments":{}}}),
        json!({"id":"x","method":"initialize","params":{"version":2}}),
        json!({"id":"x","method":"initialize","params":{"version":1,"tools":["same","same"]}}),
        json!({"id":"x","method":"open","params":{"sessionId":"s","requestId":"q","input":"hi","owner":"other"}}),
        json!({"id":"x","method":"watch","params":{"run":run,"after":"1"}}),
        json!({"id":"x","method":"watch","params":{"run":run,"after":-1}}),
        json!({"id":"x","method":"control","params":{"run":run,"commandId":"c","action":{"type":"run.start"}}}),
        json!({"id":"x","error":{"code":"HOST_ERROR","details":"raw-internal"}}),
        json!({"id":"host:3","error":{"code":"CALLBACK_FAILED"},"result":null}),
        json!({"id":"x","result":{"events":[],"cursor":0,"done":false,"epoch":"private"}}),
    ] {
        assert!(!all.is_valid(&frame), "{frame}");
    }
    Ok(())
}

fn host() -> Result<tokio::process::Child> {
    let mut command = Command::new(env!("CARGO_BIN_EXE_agent-kernel-host"));
    command
        .args(["serve", "../../examples/apps/hello", "--stdio"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    Ok(command.spawn()?)
}

#[tokio::test]
async fn documented_calls_and_version_rejection_match_live_host() -> Result<()> {
    let all = validator("")?;
    for wrong in [false, true] {
        let mut child = host()?;
        let mut out = BufReader::new(child.stdout.take().unwrap());
        let mut input = child.stdin.take().unwrap();
        let mut opened: Option<Value> = None;
        for line in TRACE.lines() {
            let row: Value = serde_json::from_str(line)?;
            if row["direction"] != "client-to-host" {
                continue;
            }
            let mut frame = row["frame"].clone();
            if wrong {
                frame["params"]["version"] = json!(99);
            }
            if let Some(ref run) = opened
                && frame["params"].get("run").is_some()
            {
                frame["params"]["run"] = run.clone();
            }
            input.write_all(format!("{frame}\n").as_bytes()).await?;
            let reply = timeout(Duration::from_secs(10), read_frame(&mut out))
                .await??
                .context("lost response")?;
            assert!(all.is_valid(&reply), "{reply}");
            assert_eq!(reply["id"], frame["id"]);
            if wrong {
                assert_eq!(reply["error"]["code"], "VERSION_MISMATCH");
                break;
            }
            let method = frame["method"].as_str().unwrap();
            if method == "control" {
                assert_eq!(reply["error"]["code"], "NOT_ACTIVE");
                continue;
            }
            let result = &reply["result"];
            assert!(
                validator(&format!("result.{method}"))?.is_valid(result),
                "{reply}"
            );
            match method {
                "open" => opened = Some(result.clone()),
                "result" => assert_eq!(result["text"], "echo hi"),
                "watch" => {
                    assert_eq!(result["done"], true);
                    assert_eq!(
                        result["events"].as_array().unwrap().is_empty(),
                        frame["params"]["after"] != 0
                    );
                }
                _ => {}
            }
        }
        drop(input);
        assert!(
            timeout(Duration::from_secs(10), child.wait())
                .await??
                .success()
        );
    }
    Ok(())
}
