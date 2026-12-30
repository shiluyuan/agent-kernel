//! Small local protocol for Rust-owned runtime admission.
//!
//! This process deliberately exposes only lifecycle decisions. Worker launch
//! configuration, credentials and SDK callbacks stay in the trusted caller.
//! A caller can therefore move its pool accounting to Rust without moving its
//! product-specific HOME or event handlers into the Host protocol.

use crate::runtime_service::{RuntimeHandle, RuntimeService};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashMap, path::PathBuf, sync::Arc};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::{Mutex, mpsc},
    task::JoinSet,
};
use uuid::Uuid;

const FRAME_LIMIT: usize = 64 * 1024;

#[derive(Deserialize)]
#[serde(
    rename_all = "camelCase",
    tag = "method",
    content = "params",
    deny_unknown_fields
)]
enum Request {
    Open {
        scope: String,
        actor: String,
        profile: String,
    },
    Ready {
        #[serde(rename = "handleId")]
        handle_id: String,
    },
    Release {
        #[serde(rename = "handleId")]
        handle_id: String,
    },
    Stats,
    Close,
}

type Handles = Arc<Mutex<HashMap<String, RuntimeHandle>>>;

/// Serve the local runtime-pool protocol on stdin/stdout.
pub async fn serve(args: &[String]) -> Result<()> {
    let (db, max_sessions, max_active) = parse_args(args)?;
    let store = crate::store::SqliteStore::open(db).await?;
    let service = RuntimeService::open(store, max_sessions, max_active).await?;
    let handles: Handles = Arc::new(Mutex::new(HashMap::new()));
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
        ensure!(size <= FRAME_LIMIT, "FRAME_LIMIT");
        let frame: Value = serde_json::from_str(line.trim_end()).context("INVALID_FRAME")?;
        let id = frame["id"]
            .as_str()
            .filter(|value| !value.is_empty() && value.len() <= 128)
            .context("INVALID_ID")?
            .to_owned();
        // The correlation id belongs to the transport envelope. Remove it
        // before deserializing the strict protocol payload so unknown fields
        // cannot accidentally bypass the request schema.
        let mut payload = frame;
        payload
            .as_object_mut()
            .expect("validated JSON object")
            .remove("id");
        let request: Request = serde_json::from_value(payload).context("INVALID_REQUEST")?;
        let service = service.clone();
        let handles = handles.clone();
        let out = out.clone();
        tasks.spawn(async move {
            let response = match dispatch(&service, &handles, request).await {
                Ok(result) => json!({"id":id,"result":result}),
                Err(error) => json!({"id":id,"error":{"code":error_code(&error)}}),
            };
            let mut bytes = serde_json::to_vec(&response)?;
            ensure!(bytes.len() <= FRAME_LIMIT, "FRAME_LIMIT");
            bytes.push(b'\n');
            out.send(bytes).await.context("OUTPUT_CLOSED")?;
            Ok::<_, anyhow::Error>(())
        });
    }
    while tasks.join_next().await.transpose()?.is_some() {}
    // A broken parent can close stdin without releasing its handles. Treat EOF
    // as an ownership loss so the Host does not remain alive waiting forever
    // on capacity slots that no caller can release anymore.
    let leaked = handles
        .lock()
        .await
        .drain()
        .map(|(_, handle)| handle)
        .collect::<Vec<_>>();
    for handle in leaked {
        service.release_runtime(&handle).await?;
    }
    drop(out);
    writer.await??;
    service.close().await
}

async fn dispatch(
    service: &Arc<RuntimeService>,
    handles: &Handles,
    request: Request,
) -> Result<Value> {
    match request {
        Request::Open {
            scope,
            actor,
            profile,
        } => {
            let handle = service.open_runtime(&scope, &actor, &profile).await?;
            let handle_id = Uuid::new_v4().to_string();
            handles.lock().await.insert(handle_id.clone(), handle);
            Ok(json!({"handleId":handle_id,"ready":false,"profile":profile}))
        }
        Request::Ready { handle_id } => {
            let handles = handles.lock().await;
            let handle = handles.get(&handle_id).context("RUNTIME_UNKNOWN_LEASE")?;
            service.ready_runtime(handle).await?;
            Ok(json!({"ready":true}))
        }
        Request::Release { handle_id } => {
            let handle = handles
                .lock()
                .await
                .remove(&handle_id)
                .context("RUNTIME_UNKNOWN_LEASE")?;
            service.release_runtime(&handle).await?;
            Ok(json!({"released":true}))
        }
        Request::Stats => Ok(service.stats()),
        Request::Close => {
            service.close().await?;
            Ok(json!({"closed":true}))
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

fn parse_args(args: &[String]) -> Result<(PathBuf, usize, usize)> {
    let mut db = PathBuf::from(":memory:");
    let mut max_sessions = 1024;
    let mut max_active = 32;
    let mut seen = std::collections::HashSet::new();
    let mut values = args.iter();
    while let Some(flag) = values.next() {
        ensure!(seen.insert(flag), "duplicate option");
        let value = values.next().context("missing option value")?;
        match flag.as_str() {
            "--db" => db = value.into(),
            "--max-sessions" => max_sessions = value.parse()?,
            "--max-active" => max_active = value.parse()?,
            _ => anyhow::bail!("unknown option"),
        }
    }
    ensure!((1..=65_536).contains(&max_sessions), "invalid max sessions");
    ensure!((1..=65_536).contains(&max_active), "invalid max active");
    Ok((db, max_sessions, max_active))
}
