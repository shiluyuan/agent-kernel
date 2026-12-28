//! Per-connection MCP request tracking. Keep side effects serialized as before
//! while making cancellation and disconnect observable during a host call.
use super::{encode_reply, negotiate_version, tool_result};
use crate::{session::Session, wire};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::{HashSet, VecDeque},
    time::Duration,
};
use tokio::{
    io::{AsyncBufRead, AsyncWrite, AsyncWriteExt},
    sync::oneshot,
    task::JoinHandle,
    time::timeout,
};
use uuid::Uuid;

type Reply = Result<Value, (i64, &'static str)>;

struct Call {
    id: Value,
    call_id: String,
    name: String,
    version: &'static str,
}

struct Active {
    id: Value,
    cancel: Option<oneshot::Sender<()>>,
    job: JoinHandle<Value>,
}

impl Active {
    fn cancel(&mut self) {
        if let Some(signal) = self.cancel.take() {
            let _ = signal.send(());
        }
    }
}

struct Calls {
    conn: Uuid,
    seen: HashSet<Value>,
    queued: VecDeque<(Call, wire::Frame)>,
    active: Option<Active>,
}

impl Calls {
    fn cancel(&mut self, id: &Value) {
        if let Some(active) = self.active.as_mut().filter(|active| active.id == *id) {
            active.cancel();
        } else {
            self.queued.retain(|(call, _)| call.id != *id);
        }
    }

    // A bounded queue allows native peers to pipeline tool calls. Keep
    // only encoded arguments to bound memory for nested or sparse arrays.
    fn enqueue(
        &mut self,
        s: &Session,
        id: &Value,
        name: &str,
        arguments: &Value,
        version: &'static str,
    ) -> Result<(), (i64, &'static str)> {
        if self.seen.len() >= 8192 {
            return Err((-32000, "Tool call limit"));
        }
        if !self.seen.insert(id.clone()) {
            return Err((-32602, "Duplicate tool request ID"));
        }
        if self.queued.len() >= 8 {
            return Err((-32000, "Tool queue full"));
        }
        let call = Call {
            id: id.clone(),
            call_id: format!("mcp-{}-{}", self.conn, self.seen.len()),
            name: name.to_owned(),
            version,
        };
        if self.active.is_none() {
            // Avoid a JSON round-trip on the normal single-call path.
            self.start(s, call, arguments.clone());
            return Ok(());
        }
        let frame =
            wire::Frame::encode(arguments).map_err(|_| (-32602, "Invalid tool arguments"))?;
        let pending: usize = self.queued.iter().map(|(_, f)| f.payload_len()).sum();
        if pending + frame.payload_len() > wire::FRAME_LIMIT {
            return Err((-32000, "Tool queue full"));
        }
        self.queued.push_back((call, frame));
        Ok(())
    }

    fn start(&mut self, s: &Session, call: Call, args: Value) {
        let (cancel, stop) = oneshot::channel();
        let s = s.clone();
        let job = tokio::spawn(async move {
            let result = s
                .invoke_until(&call.call_id, &call.name, args, async {
                    // Dropping a peer also revokes its outstanding request.
                    let _ = stop.await;
                })
                .await;
            tool_result(result, call.version)
        });
        self.active = Some(Active {
            id: call.id,
            cancel: Some(cancel),
            job,
        });
    }

    async fn next(
        &mut self,
        s: &Session,
        input: &mut (impl AsyncBufRead + Unpin),
        output: &mut (impl AsyncWrite + Unpin),
    ) -> Result<Option<Value>> {
        // read_frame consumes chunks. Preserve the same future across job
        // completions so a partial frame is never lost or reinterpreted.
        let read = wire::read_frame(input);
        tokio::pin!(read);
        loop {
            if self.active.is_none() {
                let Some((call, frame)) = self.queued.pop_front() else {
                    return read.await;
                };
                self.start(s, call, serde_json::from_slice(frame.as_bytes())?);
            }
            let active = self.active.as_mut().expect("active call");
            tokio::select! {
                request = &mut read => return request,
                result = &mut active.job => {
                    let finished = self.active.take().expect("completed call");
                    if finished.cancel.is_some() {
                        reply(output, &finished.id, Ok(result?)).await?;
                    }
                }
            }
        }
    }
}

async fn reply(output: &mut (impl AsyncWrite + Unpin), id: &Value, result: Reply) -> Result<()> {
    let body = match result {
        Ok(v) => json!({"jsonrpc":"2.0","id":id,"result":v}),
        Err((code, msg)) => json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":msg}}),
    };
    let bytes = encode_reply(body)?;
    timeout(Duration::from_secs(5), output.write_all(&bytes)).await??;
    Ok(())
}

pub(super) async fn serve(
    s: &Session,
    input: &mut (impl AsyncBufRead + Unpin),
    output: &mut (impl AsyncWrite + Unpin),
) -> Result<()> {
    let mut calls = Calls {
        conn: Uuid::new_v4(),
        seen: HashSet::new(),
        queued: VecDeque::new(),
        active: None,
    };
    let result = dispatch(s, &mut calls, input, output).await;
    if let Some(mut active) = calls.active.take() {
        active.cancel();
        let _ = active.job.await;
    }
    result
}

async fn dispatch(
    s: &Session,
    calls: &mut Calls,
    input: &mut (impl AsyncBufRead + Unpin),
    output: &mut (impl AsyncWrite + Unpin),
) -> Result<()> {
    let mut protocol = None;
    let relay = s.launch().relay.as_ref().context("missing MCP relay")?;
    while let Some(req) = calls.next(s, input, output).await? {
        ensure!(req["jsonrpc"] == "2.0", "invalid MCP request");
        let method = req["method"].as_str().unwrap_or("");
        let Some(id) = req.get("id") else {
            if method == "notifications/cancelled" && protocol.is_some() {
                calls.cancel(&req["params"]["requestId"]);
            }
            continue;
        };
        ensure!(
            id.is_i64() || id.is_u64() || id.as_str().is_some_and(|v| v.len() <= 512),
            "invalid MCP request ID"
        );
        let result = match (method, protocol) {
            ("initialize", None) => match req["params"]["protocolVersion"].as_str() {
                Some(offered) if !offered.trim().is_empty() => {
                    let version = negotiate_version(offered);
                    protocol = Some(version);
                    Ok(json!({
                        "protocolVersion": version,
                        "capabilities":{"tools":{}},
                        "serverInfo":{"name":"agent-kernel","version":env!("CARGO_PKG_VERSION")}
                    }))
                }
                _ => Err((-32602, "Missing MCP protocol version")),
            },
            ("ping", _) => Ok(json!({})),
            ("tools/list", Some(_)) => {
                let tools = relay.tools.iter().map(|name| {
                    let t = &s.launch().policy.tools[name];
                    json!({"name":name,"description":t.description,"inputSchema":t.input_schema})
                }).collect::<Vec<_>>();
                Ok(json!({"tools":tools}))
            }
            ("tools/call", Some(version)) => {
                let p = &req["params"];
                let name = p["name"].as_str().unwrap_or("");
                if !relay.tools.iter().any(|n| n == name) {
                    Err((-32602, "Unknown tool"))
                } else {
                    match calls.enqueue(
                        s,
                        id,
                        name,
                        p.get("arguments").unwrap_or(&json!({})),
                        version,
                    ) {
                        Ok(()) => continue,
                        Err(error) => Err(error),
                    }
                }
            }
            _ => Err((-32601, "Unsupported MCP method")),
        };
        reply(output, id, result).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
