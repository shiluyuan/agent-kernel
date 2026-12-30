//! Multi-channel client of agent-kernel.host/1. The caller owns durable storage.
mod transport;
use crate::turn::Lease;
use agent_kernel::protocol;
use anyhow::{Context, Result, anyhow, bail, ensure};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::{sync::mpsc, time::timeout};
use tokio_util::sync::CancellationToken;
pub use transport::WorkerConnection;
use transport::{Packet, Rpc};
mod dispatch;

pub struct Lane {
    rpc: Arc<Rpc>,
    rx: mpsc::Receiver<Packet>,
}
impl Drop for Lane {
    fn drop(&mut self) {
        self.rpc.fail();
    }
}

impl Lane {
    /// Expose the transport-facing half of a lane to a trusted Host
    /// supervisor. The supervisor can proxy the standard Worker JSON-RPC
    /// without taking ownership of the policy-aware `run` loop.
    pub fn sender(&self) -> LaneSender {
        LaneSender {
            rpc: self.rpc.clone(),
        }
    }

    /// Receive one validated Worker frame for the supervisor proxy. Frames
    /// retain the same bounded permits until they are handed to the caller.
    pub async fn next_frame(&mut self) -> Option<Value> {
        tokio::select! {
            frame = self.rx.recv() => frame.map(|Packet(frame, _budget)| frame),
            // `LaneSender::close` fences the RPC and cancels this token. This
            // makes the supervisor output task terminate promptly when a
            // caller closes a channel or when the Worker crashes, even though
            // the bounded mpsc sender is still owned by the Rpc object.
            _ = self.rpc.failed.cancelled() => None,
        }
    }

    pub async fn preview(&self, spec: Value) -> Result<Value> {
        self.rpc.request("run.preview", spec).await
    }
    pub fn control(&self, lease: &Lease) -> Control {
        Control {
            rpc: self.rpc.clone(),
            lease: lease.clone(),
        }
    }
}

#[derive(Clone)]
pub struct LaneSender {
    rpc: Arc<Rpc>,
}

impl LaneSender {
    pub fn send(&self, frame: Value) -> Result<()> {
        self.rpc.send(frame)
    }

    /// Bind a raw proxy lane at the first `run.start` frame. The Worker still
    /// validates all subsequent event leases in the Rust transport.
    pub fn bind_spec(&self, spec: &Value) -> Result<()> {
        let lease = Lease {
            // Worker v1 run.start intentionally carries only execution
            // identity. The product owner is bound by the Host admission
            // lease and is not part of the Worker wire envelope.
            owner_id: spec["ownerId"]
                .as_str()
                .unwrap_or("runtime-supervisor")
                .to_owned(),
            session_id: spec["sessionId"].as_str().unwrap_or_default().to_owned(),
            run_id: spec["runId"].as_str().unwrap_or_default().to_owned(),
            execution_id: spec["executionId"].as_str().unwrap_or_default().to_owned(),
            epoch: spec["epoch"].as_str().unwrap_or_default().to_owned(),
        };
        ensure!(
            !lease.session_id.is_empty()
                && !lease.run_id.is_empty()
                && !lease.execution_id.is_empty()
                && !lease.epoch.is_empty(),
            "missing runtime lease"
        );
        self.rpc.bind(&lease, spec["backend"] == "acp-v2")
    }

    pub fn close(&self) {
        self.rpc.fail();
    }
}
#[derive(Clone)]
pub struct Control {
    rpc: Arc<Rpc>,
    lease: Lease,
}
impl Control {
    pub async fn send(&self, method: &str, mut params: Value) -> Result<Value> {
        ensure!(
            matches!(
                method,
                "run.cancel"
                    | "run.steer"
                    | "run.inject"
                    | "interaction.answer"
                    | "approval.resolve"
            ),
            "invalid control"
        );
        ensure!(params.is_object(), "invalid parameters");
        let scope = self.rpc.cancel_scope(&self.lease).await?;
        if method == "run.cancel" && params.get("scope").is_none() {
            params["scope"] = json!(scope);
        }
        params["executionId"] = json!(self.lease.execution_id);
        params["epoch"] = json!(self.lease.epoch);
        self.rpc.request(method, params).await
    }
    pub async fn cancel(&self, request_id: &str) -> Result<Value> {
        self.send("run.cancel", json!({"clientRequestId":request_id}))
            .await
    }
}
