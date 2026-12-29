//! Explicitly enabled, authenticated loopback HTTP/1. One bearer credential
//! belongs to one application owner, never an arbitrary scope in a request.
mod events;

use crate::AgentApp;
use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    body::{Body, Bytes, to_bytes},
    extract::{DefaultBodyLimit, Path, Request, State, rejection::JsonRejection},
    http::{HeaderValue, Method, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    future::Future,
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
use tokio::{net::TcpListener, sync::Semaphore};
use tokio_util::sync::CancellationToken;

struct Api {
    app: Arc<AgentApp>,
    token_digest: [u8; 32],
    stop: CancellationToken,
    rate: Mutex<(Instant, u32)>,
    streams: Arc<Semaphore>,
    requests: Semaphore,
}

type Shared = Arc<Api>;
type Reply = Result<Response, Fault>;

struct Fault(StatusCode, &'static str);

impl IntoResponse for Fault {
    fn into_response(self) -> Response {
        let mut response = (self.0, Json(json!({"error":{"code":self.1}}))).into_response();
        if self.0 == StatusCode::UNAUTHORIZED {
            response
                .headers_mut()
                .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
        }
        response
    }
}

const BODY_BYTES: usize = 128 * 1024;
const BAD_INPUT: Fault = Fault(StatusCode::BAD_REQUEST, "INVALID_INPUT");
const CURSOR: Fault = Fault(StatusCode::CONFLICT, "BAD_CURSOR");
const BUSY: Fault = Fault(StatusCode::TOO_MANY_REQUESTS, "RATE_LIMIT");
const UNAVAILABLE: Fault = Fault(StatusCode::SERVICE_UNAVAILABLE, "UNAVAILABLE");

impl From<anyhow::Error> for Fault {
    fn from(e: anyhow::Error) -> Self {
        // Never serialize a provider's error, local path, or request body.
        match e.to_string().split_whitespace().next() {
            Some("NOT_FOUND") => Self(StatusCode::NOT_FOUND, "NOT_FOUND"),
            Some("INVALID_INPUT" | "INVALID_ACTION" | "UNSUPPORTED_ACTION") => BAD_INPUT,
            Some("CONFLICT" | "BUSY" | "NOT_ACTIVE" | "STALE_LEASE" | "REQUEST_CONFLICT") => {
                Self(StatusCode::CONFLICT, "CONFLICT")
            }
            Some("PROFILE_REVISION_CHANGED" | "revision_changed") => {
                Self(StatusCode::CONFLICT, "PROFILE_REVISION_CHANGED")
            }
            Some(
                "DENIED" | "POLICY_DENIED" | "HOOK_DENIED" | "APPROVAL_REQUIRED" | "policy_denied",
            ) => Self(StatusCode::FORBIDDEN, "POLICY_DENIED"),
            Some("BACKPRESSURE" | "INSUFFICIENT_CAPACITY") => BUSY,
            Some("BAD_CURSOR" | "BAD_CURSOR_OR_RUN") => CURSOR,
            _ => UNAVAILABLE,
        }
    }
}

async fn authorize(State(api): State<Shared>, req: Request, next: Next) -> Response {
    let mut headers = req.headers().get_all(header::AUTHORIZATION).iter();
    let supplied = headers
        .next()
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or("");
    let hash: [u8; 32] = Sha256::digest(supplied.as_bytes()).into();
    if !bool::from(hash.ct_eq(&api.token_digest)) || headers.next().is_some() {
        return Fault(StatusCode::UNAUTHORIZED, "UNAUTHORIZED").into_response();
    }
    if api.stop.is_cancelled() {
        return UNAVAILABLE.into_response();
    }
    {
        let mut rate = api.rate.lock().unwrap();
        if rate.0.elapsed() >= Duration::from_secs(1) {
            *rate = (Instant::now(), 0);
        }
        if rate.1 >= 64 {
            return BUSY.into_response();
        }
        rate.1 += 1;
    }
    let Ok(_request) = api.requests.try_acquire() else {
        return BUSY.into_response();
    };
    // Bound slow uploads without abandoning an admitted run or callback.
    let req = if req.method() == Method::POST {
        let (parts, body) = req.into_parts();
        let bytes = tokio::select! {
            _ = api.stop.cancelled() => return UNAVAILABLE.into_response(),
            _ = tokio::time::sleep(Duration::from_secs(5)) => {
                return Fault(StatusCode::REQUEST_TIMEOUT, "BODY_TIMEOUT").into_response();
            }
            bytes = to_bytes(body, BODY_BYTES) => match bytes {
                Ok(bytes) => bytes,
                Err(_) => return Fault(StatusCode::PAYLOAD_TOO_LARGE, "INVALID_INPUT").into_response(),
            }
        };
        Request::from_parts(parts, Body::from(bytes))
    } else {
        req
    };
    let mut response = next.run(req).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Start {
    request_id: String,
    input: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Control {
    command_id: String,
    expected_revision: String,
    action: Action,
}

#[derive(Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Action {
    Cancel {},
    Approval {
        request_id: String,
        option_id: String,
    },
    Answer {
        request_id: String,
        answers: Value,
    },
}

async fn health() -> Json<Value> {
    Json(json!({"ok":true}))
}
async fn ready(State(api): State<Shared>) -> Reply {
    api.app.app.check(None).map_err(|_| UNAVAILABLE)?;
    api.app
        .store
        .read(|db| Ok(db.query_row("SELECT 1", [], |_| Ok(()))?))
        .await
        .map_err(|_| UNAVAILABLE)?;
    Ok(health().await.into_response())
}

async fn capabilities(State(api): State<Shared>) -> Reply {
    api.app.app.check(None)?;
    Ok(Json(
        json!({"definition":api.app.definition().plan(),"revision":api.app.app.revision(),
        "capabilities":api.app.app.report(None)?}),
    )
    .into_response())
}

fn no_fields(body: &[u8]) -> Result<(), Fault> {
    if !body.is_empty() && serde_json::from_slice::<Value>(body).ok() != Some(json!({})) {
        return Err(BAD_INPUT);
    }
    Ok(())
}

async fn create_session(State(api): State<Shared>, body: Bytes) -> Reply {
    no_fields(&body)?;
    api.app.app.check(None)?;
    // The first accepted turn persists the session in the owner's scope.
    let session = uuid::Uuid::new_v4().to_string();
    api.app.check_session(&session).await?;
    Ok((StatusCode::CREATED, Json(json!({"sessionId":session}))).into_response())
}

async fn preview(State(api): State<Shared>, body: Bytes) -> Reply {
    no_fields(&body)?;
    // The Worker preview is operator-only. Return only the Host capability
    // report, never its paths, program diagnostics, or model configuration.
    let report = api.app.preview().await?;
    Ok(Json(
        json!({"definition":report["definition"],"revision":report["revision"],
        "capabilities":report["profiles"]["primary"]["capabilities"]}),
    )
    .into_response())
}

async fn start(
    State(api): State<Shared>,
    Path(session): Path<String>,
    body: Result<Json<Start>, JsonRejection>,
) -> Reply {
    let Json(start) = body.map_err(|_| BAD_INPUT)?;
    let run = api
        .app
        .start(&session, &start.request_id, &start.input)
        .await?;
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({"runId":run.run_id,"sessionId":run.session_id,
        "cursor":run.cursor,"created":run.created,"revision":api.app.app.revision()})),
    )
        .into_response())
}

async fn get_run(State(api): State<Shared>, Path(run_id): Path<String>) -> Reply {
    let (run, status) = api.app.lookup_run(&run_id).await?;
    if status == "running" {
        return Ok(
            Json(json!({"runId":run_id,"status":status,"cursor":run.cursor})).into_response(),
        );
    }
    let receipt = api.app.result(&run).await?;
    Ok(Json(receipt).into_response())
}

async fn control(
    State(api): State<Shared>,
    Path(run_id): Path<String>,
    body: Result<Json<Control>, JsonRejection>,
) -> Reply {
    let Json(command) = body.map_err(|_| BAD_INPUT)?;
    if command.expected_revision != api.app.app.revision() {
        return Err(Fault(StatusCode::CONFLICT, "PROFILE_REVISION_CHANGED"));
    }
    let (run, _) = api.app.lookup_run(&run_id).await?;
    let reply = api
        .app
        .control(&run, &command.command_id, json!(command.action))
        .await?;
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({"accepted":true,"duplicate":reply["duplicate"]==true})),
    )
        .into_response())
}

fn router(api: Shared) -> Router {
    Router::new()
        .route("/healthz", get(health))
        .route("/readyz", get(ready))
        .route("/v1/capabilities", get(capabilities))
        .route("/v1/preview", post(preview))
        .route("/v1/sessions", post(create_session))
        .route("/v1/sessions/{session}/runs", post(start))
        .route("/v1/runs/{run}", get(get_run))
        .route("/v1/runs/{run}/controls", post(control))
        .route("/v1/runs/{run}/events", get(events::watch))
        .layer(DefaultBodyLimit::max(BODY_BYTES))
        .layer(middleware::from_fn_with_state(api.clone(), authorize))
        .with_state(api)
}

/// No implicit network listener and no default credential. Supply a fresh
/// random bearer token from the trusted deployment. Shutdown closes SSE
/// subscriptions before draining the same application instance.
pub async fn serve(
    app: AgentApp,
    addr: SocketAddr,
    token: String,
    stop: impl Future<Output = ()> + Send + 'static,
) -> Result<()> {
    ensure!(addr.ip().is_loopback(), "listen address must be loopback");
    ensure!(
        (32..=256).contains(&token.len())
            && token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-._~+/=".contains(&b)),
        "expected a random bearer token of 32 to 256 characters"
    );
    let token_digest = Sha256::digest(token.as_bytes()).into();
    drop(token);
    let app = Arc::new(app);
    let shutdown = CancellationToken::new();
    let api = Arc::new(Api {
        app: app.clone(),
        token_digest,
        stop: shutdown.clone(),
        rate: Mutex::new((Instant::now(), 0)),
        streams: Arc::new(Semaphore::new(16)),
        requests: Semaphore::new(32),
    });
    let listener = TcpListener::bind(addr).await?;
    let outcome = {
        let signal = shutdown.clone();
        let server = async move {
            axum::serve(listener, router(api))
                .with_graceful_shutdown(signal.cancelled_owned())
                .await
        };
        tokio::pin!(server);
        tokio::select! {
            result = &mut server => Ok(result),
            _ = stop => {
                shutdown.cancel();
                app.begin_shutdown();
                tokio::time::timeout(Duration::from_secs(5), &mut server)
                    .await.context("HTTP drain not confirmed")
            }
        }
    };
    shutdown.cancel();
    app.shutdown()
        .await
        .context("Host shutdown not confirmed")?;
    outcome??;
    Ok(())
}
