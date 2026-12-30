//! Versioned line protocol for a Rust-owned execution lease service.
//!
//! This protocol is intentionally smaller than the AgentApp protocol. Product
//! hosts keep their Job, Bot and artifact records where they already live and
//! use this process for the generic run identity, TTL, fencing and recovery
//! transitions. One process should be kept alive for a product instance so a
//! lease is never recreated in a fresh in-memory store for every call.

use crate::lease::{ExecutionLeaseService, LeaseStart};
use crate::store::SqliteStore;
use crate::turn::Lease;
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashSet, path::PathBuf, sync::Arc};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::mpsc,
    task::JoinSet,
};

pub const PROTOCOL: &str = "agent-kernel-lease";
pub const VERSION: u64 = 1;
const FRAME_LIMIT: usize = 256 * 1024;

#[derive(Debug, Deserialize)]
#[serde(
    rename_all = "camelCase",
    tag = "method",
    content = "params",
    deny_unknown_fields
)]
enum Request {
    Begin(LeaseStart),
    Heartbeat { lease: Lease },
    Finish { lease: Lease, status: String },
    Recover { owner_id: Option<String> },
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct HeartbeatParams {
    lease: Lease,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct FinishParams {
    lease: Lease,
    status: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RecoverParams {
    #[serde(rename = "ownerId", alias = "owner_id", default)]
    owner_id: Option<String>,
}

type Service = Arc<ExecutionLeaseService>;

/// Serve the versioned lease protocol on stdin/stdout. Every input and output
/// frame is one JSON object followed by a newline. Responses can arrive out of
/// order and are correlated by `id`.
pub async fn serve(args: &[String]) -> Result<()> {
    let (db, max_sessions) = parse_args(args)?;
    let service = Arc::new(
        crate::lease::open_lease_service(SqliteStore::open(db).await?, max_sessions).await?,
    );
    let mut input = BufReader::new(tokio::io::stdin());
    let (out, mut output) = mpsc::channel::<Vec<u8>>(64);
    let writer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(frame) = output.recv().await {
            stdout.write_all(&frame).await?;
            stdout.flush().await?;
        }
        Ok::<_, anyhow::Error>(())
    });
    let mut tasks = JoinSet::new();
    loop {
        let mut line = String::new();
        let size = input.read_line(&mut line).await?;
        if size == 0 {
            break;
        }
        if size > FRAME_LIMIT {
            continue;
        }
        let frame: Value = match serde_json::from_str(line.trim_end()) {
            Ok(frame) => frame,
            Err(_) => continue,
        };
        let Some(id) = frame["id"]
            .as_str()
            .filter(|value| !value.is_empty() && value.len() <= 128)
            .map(ToOwned::to_owned)
        else {
            continue;
        };
        let request = match parse_request(frame) {
            Ok(request) => request,
            Err(error) => {
                out.send(encode_response(&id, Err(error))?)
                    .await
                    .context("OUTPUT_CLOSED")?;
                continue;
            }
        };
        let service = service.clone();
        let out = out.clone();
        tasks.spawn(async move {
            let bytes = encode_response(&id, dispatch(&service, request).await)?;
            out.send(bytes).await.context("OUTPUT_CLOSED")?;
            Ok::<_, anyhow::Error>(())
        });
    }
    while tasks.join_next().await.transpose()?.is_some() {}
    drop(out);
    writer.await??;
    Ok(())
}

fn encode_response(id: &str, result: Result<Value>) -> Result<Vec<u8>> {
    let response = match result {
        Ok(result) => json!({
            "id": id,
            "protocol": PROTOCOL,
            "version": VERSION,
            "result": result,
        }),
        Err(error) => json!({
            "id": id,
            "protocol": PROTOCOL,
            "version": VERSION,
            "error": {"code": error_code(&error)},
        }),
    };
    let mut bytes = serde_json::to_vec(&response)?;
    ensure!(bytes.len() <= FRAME_LIMIT, "FRAME_LIMIT");
    bytes.push(b'\n');
    Ok(bytes)
}

fn parse_request(mut frame: Value) -> Result<Request> {
    ensure!(frame["protocol"] == PROTOCOL, "UNSUPPORTED_PROTOCOL");
    ensure!(frame["version"] == VERSION, "UNSUPPORTED_VERSION");
    let object = frame.as_object_mut().context("INVALID_FRAME")?;
    object.remove("id");
    object.remove("protocol");
    object.remove("version");
    ensure!(
        object.keys().all(|key| key == "method" || key == "params"),
        "INVALID_REQUEST"
    );
    let method = object
        .get("method")
        .and_then(Value::as_str)
        .context("INVALID_REQUEST")?;
    let params = object.get("params").cloned().unwrap_or(Value::Null);
    // Decode the content separately. Besides producing better errors this
    // avoids serde's internally-tagged tuple representation changing the
    // field naming rules of the nested request structs.
    match method {
        "begin" => Ok(Request::Begin(
            serde_json::from_value(params).context("INVALID_REQUEST")?,
        )),
        "heartbeat" => {
            let params: HeartbeatParams =
                serde_json::from_value(params).context("INVALID_REQUEST")?;
            Ok(Request::Heartbeat {
                lease: params.lease,
            })
        }
        "finish" => {
            let params: FinishParams = serde_json::from_value(params).context("INVALID_REQUEST")?;
            Ok(Request::Finish {
                lease: params.lease,
                status: params.status,
            })
        }
        "recover" => {
            let params: RecoverParams = if params.is_null() {
                RecoverParams { owner_id: None }
            } else {
                serde_json::from_value(params).context("INVALID_REQUEST")?
            };
            Ok(Request::Recover {
                owner_id: params.owner_id,
            })
        }
        _ => anyhow::bail!("INVALID_REQUEST"),
    }
}

async fn dispatch(service: &Service, request: Request) -> Result<Value> {
    match request {
        Request::Begin(start) => Ok(serde_json::to_value(service.begin(start).await?)?),
        Request::Heartbeat { lease } => {
            service.heartbeat(&lease).await?;
            Ok(json!({"accepted": true}))
        }
        Request::Finish { lease, status } => {
            let changed = service.finish(&lease, &status).await?;
            Ok(json!({"changed": changed, "status": status}))
        }
        Request::Recover { owner_id } => {
            let leases = service.recover_scope(owner_id.as_deref()).await?;
            Ok(json!({"leases": leases}))
        }
    }
}

fn error_code(error: &anyhow::Error) -> String {
    error
        .to_string()
        .split([' ', ':'])
        .next()
        .unwrap_or("HOST_ERROR")
        .chars()
        .take(64)
        .collect()
}

fn parse_args(args: &[String]) -> Result<(PathBuf, usize)> {
    let mut db = PathBuf::from(":memory:");
    let mut max_sessions = 1024;
    let mut seen = HashSet::new();
    let mut values = args.iter();
    while let Some(flag) = values.next() {
        ensure!(seen.insert(flag), "duplicate option");
        let value = values.next().context("missing option value")?;
        match flag.as_str() {
            "--db" => db = value.into(),
            "--max-sessions" => max_sessions = value.parse()?,
            _ => anyhow::bail!("unknown option"),
        }
    }
    ensure!((1..=65_536).contains(&max_sessions), "invalid max sessions");
    Ok((db, max_sessions))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn frame(method: &str, params: Value) -> Value {
        json!({"id":"test-1","protocol":PROTOCOL,"version":VERSION,"method":method,"params":params})
    }

    #[test]
    fn protocol_rejects_missing_or_future_version() {
        assert!(parse_request(json!({"method":"recover","params":{"ownerId":null}})).is_err());
        assert!(parse_request(frame("recover", Value::Null)).is_ok());
        let mut future = frame("recover", json!({"ownerId":null}));
        future["version"] = json!(VERSION + 1);
        assert!(parse_request(future).is_err());
    }

    #[tokio::test]
    async fn dispatches_begin_heartbeat_finish_and_scoped_recover() -> Result<()> {
        let service = Arc::new(
            crate::lease::open_lease_service(SqliteStore::open(":memory:").await?, 4).await?,
        );
        let begin = dispatch(
            &service,
            parse_request(frame(
                "begin",
                json!({
                    "ownerId":"ark",
                    "sessionId":"chat",
                    "runId":"run-1",
                    "requestId":"request-1",
                    "intent":{"input":"hello"}
                }),
            ))?,
        )
        .await?;
        let lease: Lease = serde_json::from_value(begin["lease"].clone())?;
        let heartbeat = frame("heartbeat", json!({"lease": lease.clone()}));
        dispatch(&service, parse_request(heartbeat)?).await?;
        let finish = frame("finish", json!({"lease": lease,"status":"cancelled"}));
        let result = dispatch(&service, parse_request(finish)?).await?;
        assert_eq!(result["changed"], true);
        let recover = frame("recover", json!({"ownerId":"ark"}));
        assert_eq!(
            dispatch(&service, parse_request(recover)?).await?["leases"],
            json!([])
        );
        Ok(())
    }
}
