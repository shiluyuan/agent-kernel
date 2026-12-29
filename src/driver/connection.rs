use crate::{
    config::Launch, plan::Plan, prompt_injection::PromptInjection, session::Session,
    steering::Steering, workspace,
};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use tokio::sync::Mutex;

/// Scoped to exactly one launch. Never expose Session, the raw output queue,
/// ACK/replay, cancellation writers or terminal-state publication to the adapter.
#[derive(Clone)]
pub(crate) struct Connection(Session);

impl Connection {
    pub(super) fn new(session: &Session) -> Self {
        Self(session.clone())
    }

    pub(crate) fn launch(&self) -> &Launch {
        self.0.launch()
    }
    pub(crate) fn enabled(&self, feature: &str) -> bool {
        self.0.enabled(feature)
    }
    pub(crate) fn cancelling(&self) -> bool {
        self.0.cancelling()
    }
    pub(crate) fn steering(&self) -> &Mutex<Steering> {
        self.0.steering()
    }
    pub(crate) fn prompt_injection(&self) -> &Mutex<PromptInjection> {
        self.0.prompt_injection()
    }

    /// Wait for the Host's durable acknowledgement before sending turn/start.
    pub(crate) async fn bind(&self, thread: &str) -> Result<()> {
        self.0
            .barrier("runtime.session_bound", json!({"nativeSessionId":thread}))
            .await
    }

    pub(crate) async fn accepted(&self, turn: &str) -> Result<()> {
        self.0
            .emit("run.input_accepted", json!({"nativeTurnId":turn}))
            .await?;
        Ok(())
    }

    /// Allow data observations only. The Session journal then enforces schema,
    /// execution identity, ordering, bounded backpressure and the phase machine.
    pub(crate) async fn emit(&self, kind: &str, data: Value) -> Result<()> {
        ensure!(
            matches!(
                kind,
                "message.delta"
                    | "message.completed"
                    | "usage.observed"
                    | "reasoning.delta"
                    | "reasoning.completed"
                    | "delegation.observed"
                    | "tool.started"
                    | "tool.input.ready"
                    | "tool.completed"
                    | "tool.progress"
                    | "input.receipt"
                    | "prompt.injection"
            ),
            "driver cannot publish lifecycle or control events"
        );
        self.0.emit(kind, data).await?;
        Ok(())
    }

    pub(crate) async fn ask(&self, kind: &str, data: Value) -> Result<Value> {
        ensure!(
            matches!(kind, "approval" | "interaction"),
            "invalid reverse request"
        );
        self.0.ask(kind, data).await
    }

    pub(crate) async fn invoke(&self, call: &str, tool: &str, input: Value) -> Result<Value> {
        self.0.invoke(call, tool, input).await
    }

    pub(crate) async fn update_plan(&self, plan: &mut Plan, entries: &Value) -> Result<()> {
        plan.update(&self.0, entries, "step", "inProgress").await
    }
    pub(crate) async fn finish_plan(&self, plan: Plan, outcome: &str) -> Result<()> {
        plan.finish(&self.0, outcome).await
    }
    pub(crate) async fn patch(
        &self,
        call: &str,
        index: usize,
        path: Option<&str>,
        diff: &str,
    ) -> Result<()> {
        workspace::patch(&self.0, call, index, path, diff).await
    }
    pub(crate) async fn turn_patch(&self, turn: &str, diff: &str) -> Result<()> {
        workspace::turn_patch(&self.0, turn, diff).await
    }
    pub(crate) async fn terminal(&self, id: &str, text: &str, mode: &str) -> Result<()> {
        workspace::terminal(&self.0, id, text, mode).await
    }
}

#[cfg(test)]
#[tokio::test]
async fn only_the_worker_can_close_or_authorize_a_turn() -> Result<()> {
    let (_, session, mut out) = crate::session::fixtures::test_session(10);
    let conn = Connection::new(&session);
    for kind in [
        "run.closed",
        "run.native_ended",
        "approval.resolved",
        "execution.prepared",
        "capabilities.updated",
    ] {
        assert!(conn.emit(kind, json!({})).await.is_err());
    }
    assert!(out.try_recv().is_err());
    conn.accepted("turn").await?;
    let text = json!({"messageId":"m","role":"assistant","text":"ok"});
    conn.emit("message.delta", text.clone()).await?;
    assert!(
        conn.emit(
            "reasoning.delta",
            json!({"messageId":"m","text":"not public","visibility":"private"})
        )
        .await
        .is_err()
    );
    session
        .emit(
            "run.closed",
            json!({"outcome":"interrupted","cleanup":"confirmed"}),
        )
        .await?;
    assert!(conn.emit("message.delta", text).await.is_err());
    for kind in ["run.input_accepted", "message.delta", "run.closed"] {
        assert_eq!(out.try_recv()?.json()["params"]["type"], kind);
    }
    assert!(out.try_recv().is_err());
    Ok(())
}
