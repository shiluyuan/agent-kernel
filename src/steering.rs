//! Admission and engine receipts for additional input to a single native turn.
use anyhow::{Context, Result, ensure};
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
pub struct Steering {
    turn: Option<String>,
    sender: Option<mpsc::Sender<Input>>,
    deliveries: BTreeMap<String, Delivery>,
}
impl Steering {
    pub fn open(&mut self, turn: &str) -> mpsc::Receiver<Input> {
        let (tx, rx) = mpsc::channel(16);
        self.turn = Some(turn.to_owned());
        self.sender = Some(tx);
        rx
    }
    pub fn submit(&mut self, turn: &str, id: &str, text: &str, cancelling: bool) -> Result<Value> {
        ensure!(self.turn.as_deref() == Some(turn), "stale_turn");
        if let Some(old) = self.deliveries.get(id) {
            ensure!(old.text == text, "identity_conflict");
            return Ok(json!({"state":old.state}));
        }
        let tx = self.sender.as_ref().context("turn_closed")?;
        ensure!(!cancelling && !tx.is_closed(), "turn_closed");
        ensure!(
            self.deliveries.len() < 256,
            "input receipt capacity reached"
        );
        let input = Input {
            id: id.into(),
            text: text.into(),
        };
        tx.try_send(input)
            .map_err(|_| anyhow::anyhow!("input queue unavailable"))?;
        self.deliveries.insert(
            id.into(),
            Delivery {
                text: text.into(),
                state: "submitted",
                sent: false,
            },
        );
        Ok(json!({"state":"submitted"}))
    }
    pub fn mark_sent(&mut self, id: &str) {
        if let Some(d) = self.deliveries.get_mut(id) {
            d.sent = true;
        }
    }
    pub fn resolve(&mut self, id: &str, state: &'static str) -> Option<Value> {
        let d = self.deliveries.get_mut(id)?;
        if d.state != "submitted" {
            return None;
        }
        d.state = state;
        Some(json!({"clientRequestId":id,"nativeTurnId":self.turn,"state":state}))
    }
    pub fn close(&mut self) -> Vec<Value> {
        self.sender.take();
        let pending: Vec<_> = self
            .deliveries
            .iter()
            .filter(|(_, d)| d.state == "submitted")
            .map(|(id, d)| (id.clone(), if d.sent { "unconfirmed" } else { "rejected" }))
            .collect();
        pending
            .into_iter()
            .filter_map(|(id, state)| self.resolve(&id, state))
            .collect()
    }
}
