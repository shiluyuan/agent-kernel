//! Host hooks have no access to execution identities, policy or receipts.
//! Registration order is irrelevant. Manifest order determines priority.
use anyhow::{Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{future::Future, pin::Pin, sync::Arc, time::Duration};
use tokio_util::task::AbortOnDropHandle;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "decision", rename_all = "lowercase", deny_unknown_fields)]
pub enum Decision {
    Allow,
    Deny,
    /// Requests approval. A hook can never issue an approval.
    Approve,
    Modify {
        arguments: Value,
    },
    Review {
        note: String,
    },
}

/// Both native handlers and remote callbacks validate responses here.
pub fn decide(event: &str, reply: Value) -> Result<Decision> {
    ensure!(serde_json::to_vec(&reply)?.len() <= 65536, "HOOK_INVALID");
    let decision: Decision =
        serde_json::from_value(reply.clone()).map_err(|_| anyhow::anyhow!("HOOK_INVALID"))?;
    // serde accepts extra fields on some unit variants; forbid them too.
    ensure!(serde_json::to_value(&decision)? == reply, "HOOK_INVALID");
    match (event, &decision) {
        (
            "PreToolUse" | "UserPromptSubmit",
            Decision::Allow | Decision::Deny | Decision::Approve,
        )
        | ("PostToolUse", Decision::Allow) => {}
        ("PreToolUse", Decision::Modify { arguments }) if arguments.is_object() => {}
        ("PostToolUse", Decision::Review { note })
            if !note.trim().is_empty() && note.len() <= 1024 => {}
        _ => bail!("HOOK_INVALID"),
    }
    Ok(decision)
}

type Response = Pin<Box<dyn Future<Output = Result<Value>> + Send>>;
#[derive(Clone)]
pub(crate) struct Callback(Arc<dyn Fn(Value) -> Response + Send + Sync>);

impl Callback {
    pub(crate) fn new<F, Fut>(f: F) -> Self
    where
        F: Fn(Value) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Value>> + Send + 'static,
    {
        Self(Arc::new(move |args| Box::pin(f(args))))
    }
    pub(crate) async fn call(&self, args: Value, timeout_ms: u64) -> Result<Value> {
        let callback = self.0.clone();
        // Start inside the task so a handler panic cannot unwind the Host.
        // Dropping this future also aborts the application task.
        let task = AbortOnDropHandle::new(tokio::spawn(async move { callback(args).await }));
        match tokio::time::timeout(Duration::from_millis(timeout_ms), task).await {
            Ok(Ok(Ok(v))) => Ok(v),
            Ok(_) => bail!("CALLBACK_FAILED"),
            Err(_) => bail!("CALLBACK_TIMEOUT"),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Audit {
    pub event: String,
    pub handler_ref: String,
    pub request_id: String,
    pub outcome: String,
}
