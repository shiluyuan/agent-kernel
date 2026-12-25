//! Durable model-facing input that can be added without interrupting a run.
//!
//! The host admission path accepts an injection before a native adapter has
//! opened its turn. The adapter drains the FIFO when it becomes ready and
//! reports a terminal receipt only after the provider confirms delivery.
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use tokio::sync::mpsc;

#[derive(Clone)]
pub struct Input {
    pub id: String,
    pub text: String,
}

struct Delivery {
    text: String,
    state: &'static str,
    sent: bool,
}

#[derive(Default)]
pub struct PromptInjection {
    sender: Option<mpsc::Sender<Input>>,
    deliveries: BTreeMap<String, Delivery>,
}

impl PromptInjection {
    pub fn open(&mut self) -> mpsc::Receiver<Input> {
        let (tx, rx) = mpsc::channel(256);
        self.sender = Some(tx.clone());
        for (id, delivery) in &self.deliveries {
            if delivery.state == "deferred" && !delivery.sent {
                if tx
                    .try_send(Input {
                        id: id.clone(),
                        text: delivery.text.clone(),
                    })
                    .is_ok()
                {
                    // The message is now owned by the adapter receiver. Keep
                    // `sent` false until that receiver writes it to the SDK.
                }
            }
        }
        rx
    }

    pub fn submit(&mut self, id: &str, text: &str, cancelling: bool) -> Result<Value> {
        ensure!(
            !id.trim().is_empty() && id.len() <= 512,
            "invalid client request ID"
        );
        ensure!(
            !text.trim().is_empty() && text.len() <= 65_536,
            "invalid prompt injection"
        );
        if let Some(old) = self.deliveries.get(id) {
            ensure!(old.text == text, "identity_conflict");
            return Ok(json!({"state":old.state}));
        }
        ensure!(!cancelling, "turn_closed");
        ensure!(
            self.deliveries.len() < 256,
            "prompt injection capacity reached"
        );
        let delivery = Delivery {
            text: text.into(),
            state: "deferred",
            sent: false,
        };
        if let Some(tx) = &self.sender {
            tx.try_send(Input {
                id: id.into(),
                text: text.into(),
            })
            .map_err(|_| anyhow::anyhow!("prompt injection queue unavailable"))?;
        }
        self.deliveries.insert(id.into(), delivery);
        Ok(json!({"state":"deferred"}))
    }

    pub fn mark_sent(&mut self, id: &str) {
        if let Some(d) = self.deliveries.get_mut(id) {
            d.sent = true;
        }
    }

    pub fn resolve(&mut self, id: &str, state: &'static str) -> Option<Value> {
        let d = self.deliveries.get_mut(id)?;
        if !matches!(d.state, "deferred" | "submitted") {
            return None;
        }
        d.state = state;
        Some(json!({"clientRequestId":id,"state":state}))
    }

    pub fn close(&mut self) -> Vec<Value> {
        self.sender.take();
        let pending: Vec<_> = self
            .deliveries
            .iter()
            .filter(|(_, d)| matches!(d.state, "deferred" | "submitted"))
            .map(|(id, d)| {
                (
                    id.clone(),
                    if d.sent { "unconfirmed" } else { "rejected" },
                )
            })
            .collect();
        pending
            .into_iter()
            .filter_map(|(id, state)| self.resolve(&id, state))
            .collect()
    }
}

