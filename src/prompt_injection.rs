//! Model-facing input admitted while a run is in progress.
//!
//! The run may accept input before its native adapter opens a turn. Already
//! submitted input must never be resent on reconnect, even without a receipt.
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use tokio::sync::mpsc;

const CAPACITY: usize = 256;

#[derive(Clone)]
pub struct Input {
    pub id: String,
    pub text: String,
}

struct Delivery {
    input: Input,
    state: &'static str,
    sent: bool,
}

impl Delivery {
    fn receipt(&mut self, state: &'static str) -> Value {
        self.state = state;
        json!({"clientRequestId":self.input.id,"state":state})
    }
}

#[derive(Default)]
pub struct PromptInjection {
    sender: Option<mpsc::Sender<Input>>,
    // The per-run admission limit bounds lookup cost. Keep a single ordered
    // ledger for both FIFO dispatch and deduplication (including settled IDs).
    deliveries: Vec<Delivery>,
    closed: bool,
}

impl PromptInjection {
    pub fn open(&mut self) -> mpsc::Receiver<Input> {
        let (tx, rx) = mpsc::channel(CAPACITY);
        if !self.closed {
            for delivery in &self.deliveries {
                if delivery.state == "deferred" && !delivery.sent {
                    tx.try_send(delivery.input.clone())
                        .expect("fresh queue holds the complete bounded ledger");
                }
            }
            self.sender = Some(tx);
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
        if let Some(old) = self.deliveries.iter().find(|d| d.input.id == id) {
            ensure!(old.input.text == text, "identity_conflict");
            return Ok(json!({"state":old.state}));
        }
        ensure!(!self.closed && !cancelling, "turn_closed");
        ensure!(
            self.deliveries.len() < CAPACITY,
            "prompt injection capacity reached"
        );
        let input = Input {
            id: id.into(),
            text: text.into(),
        };
        if let Some(tx) = &self.sender {
            tx.try_send(input.clone())
                .map_err(|_| anyhow::anyhow!("prompt injection queue unavailable"))?;
        }
        self.deliveries.push(Delivery {
            input,
            state: "deferred",
            sent: false,
        });
        Ok(json!({"state":"deferred"}))
    }

    // Claim exactly once, including if an old receiver still holds a copy.
    pub fn mark_sent(&mut self, id: &str) -> bool {
        let Some(d) = self.deliveries.iter_mut().find(|d| d.input.id == id) else {
            return false;
        };
        if self.closed || d.sent || d.state != "deferred" {
            return false;
        }
        d.sent = true;
        true
    }

    pub fn resolve(&mut self, id: &str, state: &'static str) -> Option<Value> {
        let d = self.deliveries.iter_mut().find(|d| d.input.id == id)?;
        (d.sent && d.state == "deferred").then(|| d.receipt(state))
    }

    pub fn close(&mut self) -> Vec<Value> {
        self.closed = true;
        self.sender.take();
        self.deliveries
            .iter_mut()
            .filter(|d| d.state == "deferred")
            .map(|d| d.receipt(if d.sent { "unconfirmed" } else { "rejected" }))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preopen_and_live_messages_follow_admission_order_across_reopen() {
        let mut inbox = PromptInjection::default();
        for id in ["z", "a", "m"] {
            inbox.submit(id, id, false).unwrap();
        }
        inbox.submit("a", "a", false).unwrap();
        assert!(inbox.submit("a", "other", false).is_err());
        let mut rx = inbox.open();
        assert_eq!(rx.try_recv().unwrap().id, "z");
        assert!(inbox.mark_sent("z"));
        drop(rx);
        let mut rx = inbox.open();
        inbox.submit("b", "b", false).unwrap();
        for id in ["a", "m", "b"] {
            assert_eq!(rx.try_recv().unwrap().id, id);
            assert!(inbox.mark_sent(id));
            assert!(!inbox.mark_sent(id));
        }
        assert!(rx.try_recv().is_err());
        assert_eq!(
            inbox.resolve("z", "accepted"),
            Some(json!({"clientRequestId":"z","state":"accepted"}))
        );
        assert!(inbox.resolve("z", "rejected").is_none());
        assert_eq!(inbox.submit("z", "z", false).unwrap()["state"], "accepted");
    }

    #[test]
    fn close_settles_each_unconfirmed_or_unsent_request_once_and_seals_admission() {
        let mut inbox = PromptInjection::default();
        inbox.submit("z", "sent", false).unwrap();
        inbox.submit("a", "pending", false).unwrap();
        assert!(inbox.submit("cancel", "text", true).is_err());
        let mut rx = inbox.open();
        assert!(inbox.mark_sent(&rx.try_recv().unwrap().id));
        assert!(inbox.resolve("a", "accepted").is_none());
        assert_eq!(
            inbox.close(),
            vec![
                json!({"clientRequestId":"z","state":"unconfirmed"}),
                json!({"clientRequestId":"a","state":"rejected"})
            ]
        );
        assert!(!inbox.mark_sent("a"));
        assert!(inbox.submit("late", "text", false).is_err());
        assert!(inbox.resolve("z", "accepted").is_none());
        assert!(inbox.close().is_empty());
        assert!(inbox.open().is_closed());
    }
}
