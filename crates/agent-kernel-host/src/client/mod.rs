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
