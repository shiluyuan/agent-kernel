//! A private, per-run stdio MCP endpoint for adapters that accept tools only through MCP.
use crate::{session::Session, wire};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    net::{SocketAddr, TcpListener, TcpStream},
    os::fd::OwnedFd,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout},
    sync::mpsc,
    task::JoinSet,
};
use uuid::Uuid;

#[derive(Clone)]
pub struct Endpoint {
    addr: SocketAddr,
    socket: Arc<std::sync::Mutex<Option<TcpListener>>>,
    token: String,
    pub tools: Vec<String>,
}
impl Endpoint {
    pub fn new(tools: Vec<String>) -> Result<Self> {
        let socket = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))?;
        Ok(Self {
            addr: socket.local_addr()?,
            socket: Arc::new(std::sync::Mutex::new(Some(socket))),
            token: Uuid::new_v4().to_string(),
            tools,
        })
    }
    pub(crate) fn discard_unstarted(&self) {
        self.socket.lock().unwrap().take();
    }
    pub fn descriptor(&self) -> Result<Value> {
        Ok(
            json!({"type":"stdio","command":std::env::current_exe()?,"args":["mcp-host"],"env":{"AK_RELAY_SOCKET":self.addr.to_string(),"AK_RELAY_TOKEN":self.token},"exportedTools":self.tools}),
        )
    }
    pub(crate) fn listen(&self, s: Session) -> Result<Listener> {
        let listener = self
            .socket
            .lock()
            .unwrap()
            .take()
            .context("relay already started")?;
        let stopped = Arc::new(AtomicBool::new(false));
        let mut guard = Listener {
            addr: self.addr,
            stopped: stopped.clone(),
            task: None,
        };
        let (tx, mut rx) = mpsc::channel(8);
        // A blocking accept sleeps until a peer connects or the drop guard wakes it.
        std::thread::Builder::new()
            .name("kernel-mcp-listener".into())
            .spawn(move || {
                for result in listener.incoming() {
                    if stopped.load(Ordering::Acquire) {
                        break;
                    }
                    let Ok(stream) = result else { break };
                    if let Err(mpsc::error::TrySendError::Closed(_)) = tx.try_send(stream) {
                        break;
                    }
                }
            })?;
        let token = self.token.clone();
        guard.task = Some(tokio::spawn(async move {
            let mut peers = JoinSet::new();
            loop {
                tokio::select! {
                    Some(_)=peers.join_next(),if !peers.is_empty()=>{},
                    socket=rx.recv()=>{let Some(socket)=socket else{break};if peers.len()<8{peers.spawn(serve_peer(socket,s.clone(),token.clone()));}}
                }
            }
        }));
        Ok(guard)
    }
}
pub(crate) struct Listener {
    addr: SocketAddr,
    stopped: Arc<AtomicBool>,
    task: Option<tokio::task::JoinHandle<()>>,
}
impl Drop for Listener {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Release);
        let _ = TcpStream::connect_timeout(&self.addr, std::time::Duration::from_millis(100));
        if let Some(t) = self.task.take() {
            t.abort();
        }
    }
}
fn streams(s: TcpStream) -> Result<(BufReader<ChildStdout>, ChildStdin)> {
    s.set_nonblocking(true)?;
    let read = OwnedFd::from(s.try_clone()?);
    let write = OwnedFd::from(s);
    Ok((
        BufReader::new(ChildStdout::from_std(read.into())?),
        ChildStdin::from_std(write.into())?,
    ))
}
pub async fn proxy() -> Result<()> {
    let address: SocketAddr = std::env::var("AK_RELAY_SOCKET")?.parse()?;
    ensure!(address.ip().is_loopback(), "local relay required");
    let socket = TcpStream::connect(address)?;
    let half = socket.try_clone()?;
    let (mut read, mut write) = streams(socket)?;
    let mut auth = serde_json::to_vec(&json!({"token":std::env::var("AK_RELAY_TOKEN")?}))?;
    auth.push(b'\n');
    write.write_all(&auth).await?;
    let upstream = async {
        tokio::io::copy(&mut tokio::io::stdin(), &mut write).await?;
        half.shutdown(std::net::Shutdown::Write)
    };
    let downstream = async {
        tokio::io::copy(&mut read, &mut tokio::io::stdout())
            .await
            .map(|_| ())
    };
    tokio::pin!(upstream, downstream);
    tokio::select! {r=&mut upstream=>{r?;downstream.await?},r=&mut downstream=>r?}
    Ok(())
}
async fn serve_peer(sock: TcpStream, s: Session, token: String) -> Result<()> {
    let (mut input, mut output) = streams(sock)?;
    let auth = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        wire::read_frame(&mut input),
    )
    .await??;
    ensure!(
        auth.is_some_and(|v| v["token"] == token),
        "invalid relay credentials"
    );
    let conn = Uuid::new_v4();
    let mut seen = HashSet::new();
    let mut initialized = false;
    while let Some(req) = wire::read_frame(&mut input).await? {
        let Some(id) = req.get("id") else { continue };
        ensure!(
            req["jsonrpc"] == "2.0" && (id.is_number() || id.is_string()),
            "invalid MCP request"
        );
        let method = req["method"].as_str().unwrap_or("");
        let result = match method {
            "initialize" if !initialized => {
                initialized = true;
                let offered = req["params"]["protocolVersion"].as_str().unwrap_or("");
                let version = match offered {
                    "2024-11-05" | "2025-03-26" | "2025-06-18" => offered,
                    _ => "2025-11-25",
                };
                Ok(
                    json!({"protocolVersion":version,"capabilities":{"tools":{}},"serverInfo":{"name":"agent-kernel","version":env!("CARGO_PKG_VERSION")}}),
                )
            }
            "ping" => Ok(json!({})),
            "tools/list" if initialized => {
                let tools=s.launch().relay.as_ref().unwrap().tools.iter().map(|name|{
                    let t=&s.launch().policy.tools[name];json!({"name":name,"description":t.description,"inputSchema":t.input_schema})
                }).collect::<Vec<_>>();
                Ok(json!({"tools":tools}))
            }
            "tools/call" if initialized => {
                let p = &req["params"];
                let name = p["name"].as_str().unwrap_or("");
                if !s
                    .launch()
                    .relay
                    .as_ref()
                    .unwrap()
                    .tools
                    .iter()
                    .any(|n| n == name)
                    || !seen.insert(id.to_string())
                {
                    Err((-32602, "Unknown tool or duplicate request ID"))
                } else {
                    ensure!(seen.len() <= 8192, "tool call limit");
                    let call = format!("mcp-{conn}-{}", seen.len());
                    let result = s
                        .invoke(
                            &call,
                            name,
                            p.get("arguments").cloned().unwrap_or(json!({})),
                        )
                        .await;
                    let (ok, content) = match result {
                        Ok(v) if v["status"] == "succeeded" => (true, v["output"].clone()),
                        Ok(v) => (false, v["error"].clone()),
                        Err(_) => (false, json!("Tool request rejected")),
                    };
                    let text = content
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| content.to_string());
                    Ok(json!({"content":[{"type":"text","text":text}],"isError":!ok}))
                }
            }
            _ => Err((-32601, "Unsupported MCP method")),
        };
        let reply = match result {
            Ok(v) => json!({"jsonrpc":"2.0","id":id,"result":v}),
            Err((code, msg)) => {
                json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":msg}})
            }
        };
        let mut bytes = serde_json::to_vec(&reply)?;
        ensure!(bytes.len() <= wire::FRAME_LIMIT, "MCP frame too large");
        bytes.push(b'\n');
        output.write_all(&bytes).await?;
    }
    Ok(())
}
