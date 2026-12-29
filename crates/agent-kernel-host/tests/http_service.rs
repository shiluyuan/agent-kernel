use agent_kernel::{config::Config, server::Limits};
use agent_kernel_host::{
    AgentApp, app::AppBuilder, definition::AgentDefinition, http::serve, profile::Profile,
    store::SqliteStore,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{net::SocketAddr, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::{sleep, timeout},
};
use tokio_util::sync::CancellationToken;

const TOKEN: &str = "test-only-74fa091d-dda7-4a8a-8c20-4c17c64e5c91";
async fn app(store: SqliteStore, owner: &str) -> Result<AgentApp> {
    let definition = AgentDefinition::load("../../examples/apps/hello")?;
    let mut p = Profile::new("local-demo", "bridge-v1", "loopback", "demo", "echo-v1")?;
    p.policy_ref = Some("demo".into());
    p.agent_ref = Some("echo".into());
    p.grant_native(&["stream"])?;
    let mut builder = AppBuilder::new(definition);
    builder.profile(p)?;
    let config: Config = serde_json::from_value(json!({
        "workspaces":{"demo":std::env::temp_dir().canonicalize()?},
        "policies":{"demo":{"backends":["bridge-v1"],"workspaces":["demo"],"bridgeAgents":["echo"],"capabilities":["stream"]}},
        "backends":{},"bridgeAgents":{"echo":{"program":{"command":env!("CARGO_BIN_EXE_agent-kernel-host"),"args":["echo-bridge"]},"capabilities":["stream"]}},
        "timeoutSeconds":10
    }))?;
    AgentApp::configured(builder.build()?, config, store, owner, Limits::default()).await
}

struct Response {
    code: u16,
    body: String,
}
impl Response {
    fn json(&self) -> Result<Value> {
        Ok(serde_json::from_str(&self.body)?)
    }
    fn ids(&self) -> Result<Vec<u64>> {
        self.body
            .lines()
            .filter_map(|s| s.strip_prefix("id: "))
            .map(|s| Ok(s.parse()?))
            .collect()
    }
}

async fn query(
    addr: SocketAddr,
    path: &str,
    auth: &str,
    header: &str,
    body: Option<Value>,
) -> Result<Response> {
    let mut conn = timeout(Duration::from_secs(3), async {
        loop {
            if let Ok(sock) = TcpStream::connect(addr).await {
                break sock;
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await?;
    let method = if body.is_some() { "POST" } else { "GET" };
    let body = body.map(|v| v.to_string()).unwrap_or_default();
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nAuthorization: Bearer {auth}\r\n{header}Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    conn.write_all(req.as_bytes()).await?;
    let mut response = Vec::new();
    timeout(Duration::from_secs(10), conn.read_to_end(&mut response)).await??;
    let split = response
        .windows(4)
        .position(|s| s == b"\r\n\r\n")
        .context("missing HTTP headers")?;
    let headers = std::str::from_utf8(&response[..split])?;
    let code = headers
        .split_whitespace()
        .nth(1)
        .context("missing status")?
        .parse()?;
    let mut bytes = &response[split + 4..];
    let mut decoded = Vec::new();
    if headers
        .to_ascii_lowercase()
        .contains("transfer-encoding: chunked")
    {
        loop {
            let p = bytes
                .windows(2)
                .position(|s| s == b"\r\n")
                .context("missing chunk length")?;
            let n = usize::from_str_radix(std::str::from_utf8(&bytes[..p])?, 16)?;
            if n == 0 {
                break;
            }
            ensure!(bytes.len() >= p + n + 4, "truncated chunk");
            decoded.extend_from_slice(&bytes[p + 2..p + 2 + n]);
            bytes = &bytes[p + n + 4..];
        }
        bytes = &decoded;
    }
    Ok(Response {
        code,
        body: std::str::from_utf8(bytes)?.into(),
    })
}

async fn run_service(
    app: AgentApp,
) -> Result<(
    SocketAddr,
    CancellationToken,
    tokio::task::JoinHandle<Result<()>>,
)> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    drop(listener);
    let cancel = CancellationToken::new();
    let task = tokio::spawn(serve(
        app,
        addr,
        TOKEN.into(),
        cancel.clone().cancelled_owned(),
    ));
    Ok((addr, cancel, task))
}

#[tokio::test]
async fn authenticated_submission_stream_replay_and_graceful_close() -> Result<()> {
    let store = SqliteStore::open(":memory:").await?;
    let (addr, stop, task) = run_service(app(store.clone(), "first").await?).await?;
    for p in ["/healthz", "/readyz", "/v1/capabilities"] {
        assert_eq!(query(addr, p, "wrong", "", None).await?.code, 401);
        let allowed = query(addr, p, TOKEN, "", None).await?;
        assert_eq!(allowed.code, 200);
        assert!(!allowed.body.contains("文档助手"));
        assert!(!allowed.body.contains(TOKEN));
    }
    assert_eq!(
        query(
            addr,
            "/healthz",
            TOKEN,
            &format!("Authorization: Bearer {TOKEN}\r\n"),
            None
        )
        .await?
        .code,
        401
    );
    let preview = query(addr, "/v1/preview", TOKEN, "", Some(json!({}))).await?;
    assert_eq!(preview.code, 200);
    assert!(!preview.body.contains("/Users/") && !preview.body.contains("echo-bridge"));
    let sessions = "/v1/sessions";
    assert_eq!(
        query(addr, sessions, "wrong", "", Some(json!({})))
            .await?
            .code,
        401
    );
    for field in ["owner", "role", "sessionId", "scope"] {
        assert_eq!(
            query(addr, sessions, TOKEN, "", Some(json!({field:"foreign"})))
                .await?
                .code,
            400
        );
    }
    let issued = query(addr, sessions, TOKEN, "", Some(json!({}))).await?;
    assert_eq!(issued.code, 201);
    let issued = issued.json()?;
    let session = issued["sessionId"].as_str().context("missing sessionId")?;
    uuid::Uuid::parse_str(session)?;
    let second = query(addr, sessions, TOKEN, "", Some(json!({}))).await?;
    assert_eq!(second.code, 201);
    assert_ne!(second.json()?["sessionId"], session);
    let start_route = format!("/v1/sessions/{session}/runs");
    let start = start_route.as_str();
    let body = json!({"requestId":"first","input":"hi"});
    assert_eq!(
        query(addr, start, "wrong", "", Some(body.clone()))
            .await?
            .code,
        401
    );
    assert_eq!(
        query(
            addr,
            start,
            TOKEN,
            "",
            Some(json!({"owner":"other","requestId":"first","input":"hi"}))
        )
        .await?
        .code,
        400
    );
    let accepted = query(addr, start, TOKEN, "", Some(body.clone())).await?;
    assert_eq!(accepted.code, 202, "{}", accepted.body);
    let accepted = accepted.json()?;
    assert_eq!(accepted["created"], true);
    assert_eq!(accepted["sessionId"], session);
    let id = accepted["runId"].as_str().context("missing runId")?;
    let route = format!("/v1/runs/{id}");
    let stream = format!("{route}/events");
    let all = query(addr, &stream, TOKEN, "", None).await?;
    assert_eq!(all.code, 200);
    let ids = all.ids()?;
    assert!(
        ids.len() > 1 && ids.windows(2).all(|w| w[0] < w[1]),
        "{}",
        all.body
    );
    assert!(all.body.contains("run.status"));
    let resume = query(
        addr,
        &stream,
        TOKEN,
        &format!("Last-Event-ID: {}\r\n", ids[0]),
        None,
    )
    .await?;
    assert_eq!(resume.ids()?, ids[1..]);
    assert_eq!(
        query(
            addr,
            &stream,
            TOKEN,
            &format!("Last-Event-ID: {}\r\n", ids.last().unwrap()),
            None
        )
        .await?
        .code,
        204
    );
    assert_eq!(
        query(addr, &stream, TOKEN, "Last-Event-ID: 999999\r\n", None)
            .await?
            .code,
        409
    );
    assert_eq!(
        query(addr, &route, TOKEN, "", None).await?.json()?["text"],
        "echo hi"
    );
    let replay = query(addr, start, TOKEN, "", Some(body)).await?.json()?;
    assert_eq!(replay["runId"], id);
    assert_eq!(replay["created"], false);
    assert_eq!(
        query(
            addr,
            start,
            TOKEN,
            "",
            Some(json!({"requestId":"first","input":"other"}))
        )
        .await?
        .code,
        409
    );
    let stale = json!({"commandId":"cancel","expectedRevision":"stale","action":{"type":"cancel"}});
    assert_eq!(
        query(addr, &format!("{route}/controls"), TOKEN, "", Some(stale))
            .await?
            .code,
        409
    );
    stop.cancel();
    timeout(Duration::from_secs(5), task).await???;
    // The very same database and bearer do not confer another owner's scope.
    let (addr, stop, task) = run_service(app(store.clone(), "second").await?).await?;
    assert_eq!(query(addr, &route, TOKEN, "", None).await?.code, 404);
    stop.cancel();
    task.await??;
    let (addr, stop, task) = run_service(app(store, "first").await?).await?;
    assert_eq!(
        query(addr, &route, TOKEN, "", None).await?.json()?["text"],
        "echo hi"
    );
    stop.cancel();
    task.await??;
    Ok(())
}

#[tokio::test]
async fn requires_token_and_refuses_public_listener() -> Result<()> {
    for (addr, key) in [("127.0.0.1:0", "short"), ("0.0.0.0:0", TOKEN)] {
        let host = app(SqliteStore::open(":memory:").await?, "x").await?;
        assert!(
            serve(host, addr.parse()?, key.into(), async {})
                .await
                .is_err()
        );
    }
    Ok(())
}

#[tokio::test]
async fn graceful_stop_interrupts_an_incomplete_upload() -> Result<()> {
    let (addr, stop, task) =
        run_service(app(SqliteStore::open(":memory:").await?, "a").await?).await?;
    assert_eq!(query(addr, "/readyz", TOKEN, "", None).await?.code, 200);
    let mut conn = TcpStream::connect(addr).await?;
    let req = format!(
        "POST /v1/sessions HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {TOKEN}\r\nExpect: 100-continue\r\nContent-Length: 2048\r\n\r\n"
    );
    conn.write_all(req.as_bytes()).await?;
    let expected = b"HTTP/1.1 100 Continue\r\n\r\n";
    let mut response = vec![0; expected.len()];
    timeout(Duration::from_secs(2), conn.read_exact(&mut response)).await??;
    assert_eq!(response, expected);
    conn.write_all(b"{").await?;
    stop.cancel();
    timeout(Duration::from_secs(3), task).await???;
    drop(conn);
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn shutdown_cancels_a_pending_approval_and_a_blocked_admission() -> Result<()> {
    use agent_kernel_host::store::digest;
    use std::sync::Arc;
    use tokio::sync::Notify;

    let store = SqliteStore::open(":memory:").await?;
    let entered = Arc::new(Notify::new());
    let pending = entered.clone();
    let definition = AgentDefinition::from_parts(
        json!({
            "apiVersion":"agent.app/v1","id":"test","version":"1.0.0",
            "profileRef":"local-demo","requires":["stream","approval"],
            "hooks":[{"event":"UserPromptSubmit","handlerRef":"pause","timeoutMs":10000}]
        }),
        [("AGENTS.md".to_owned(), "test".into())].into(),
    )?;
    let mut profile = Profile::new("local-demo", "bridge-v1", "scope", "demo", "1")?;
    profile.policy_ref = Some("demo".into());
    profile.agent_ref = Some("fake".into());
    profile.grant_native(&["stream", "approval"])?;
    let mut builder = AppBuilder::new(definition);
    builder.profile(profile)?;
    builder.hook("pause", move |args| {
        let pending = pending.clone();
        async move {
            if args["input"] == "block" {
                pending.notify_one();
                std::future::pending::<()>().await;
            }
            Ok(json!({"decision":"allow"}))
        }
    })?;
    // An isolated synthetic bridge waits for approval. No real tool is bound.
    let script = r#"read -r prepare
echo '{"op":"ready","version":1,"sessionId":"check"}'
read -r run
echo '{"op":"accepted"}'
echo '{"op":"ask","kind":"approval","data":{"requestId":"request","callId":"call","title":"Continue?","options":[{"id":"yes","label":"Allow","effect":"allow","scope":"once"}]}}'
read -r reply
"#;
    let config = serde_json::from_value(json!({
        "workspaces":{"demo":std::env::temp_dir().canonicalize()?},
        "policies":{"demo":{"workspaces":["demo"],"backends":["bridge-v1"],"bridgeAgents":["fake"],"capabilities":["stream","approval"]}},
        "backends":{},"bridgeAgents":{"fake":{"program":{"command":"/bin/sh","args":["-c",script]},"capabilities":["stream","approval"]}},
        "timeoutSeconds":30
    }))?;
    let host = AgentApp::configured(
        builder.build()?,
        config,
        store.clone(),
        "owner",
        Limits::default(),
    )
    .await?;
    let owner = digest(&json!(["scope", "owner", "test"]))?;
    let (addr, stop, task) = run_service(host).await?;
    let active = query(
        addr,
        "/v1/sessions/first/runs",
        TOKEN,
        "",
        Some(json!({"requestId":"r1","input":"approval"})),
    )
    .await?;
    assert_eq!(active.code, 202, "{}", active.body);
    timeout(Duration::from_secs(4), async {
        loop {
            let row = store.history(&owner, "first", 0, 64).await?;
            if row.events.iter().any(|e| e["type"] == "approval.requested") {
                break Ok::<_, anyhow::Error>(());
            }
            ensure!(
                row.active.is_some(),
                "bridge exited early: {:?}",
                row.events
            );
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await??;
    let waiting = tokio::spawn(query(
        addr,
        "/v1/sessions/second/runs",
        TOKEN,
        "",
        Some(json!({"requestId":"r2","input":"block"})),
    ));
    timeout(Duration::from_secs(2), entered.notified()).await?;
    stop.cancel();
    timeout(Duration::from_secs(4), task).await???;
    assert_eq!(waiting.await??.code, 503);
    for session in ["first", "second"] {
        let row = store.history(&owner, session, 0, 64).await?;
        assert!(row.active.is_none());
        assert!(!row.events.iter().any(|e| e["type"] == "approval.resolved"));
        let ends: Vec<_> = row
            .events
            .iter()
            .filter(|e| e["type"] == "run.status")
            .collect();
        assert_eq!(ends.len(), 1);
        assert_eq!(ends[0]["data"]["status"], "cancelled", "{:?}", row.events);
    }
    Ok(())
}
