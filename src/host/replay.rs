use super::Host;
use crate::wire;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use tokio::time::{Duration, timeout};

impl Host {
    // Capture the high-water mark on the command loop, then release it to
    // process ACKs, cancellation and answers while the snapshot drains.
    pub(super) async fn start_replay(&mut self, id: &Value, p: &Value) -> Result<()> {
        ensure!(self.initialized, "handshake required");
        let s = self.session.as_ref().context("no active execution")?;
        ensure!(s.matches(p), "stale_execution");
        ensure!(
            self.replay.as_ref().is_none_or(|job| job.is_finished()),
            "backpressure"
        );
        let after = p["after"].as_str().context("missing cursor")?.parse()?;
        let (through, frames) = s.replay_snapshot(after).await?;
        let s = s.clone();
        let id = id.clone();
        self.replay = Some(tokio::spawn(async move {
            for frame in frames {
                if s.send_frame(frame).await.is_err() {
                    let failure = wire::error(&id, -32001, "backpressure", "replay stalled");
                    let _ = s.send(failure).await;
                    return;
                }
            }
            let result = wire::ok(&id, json!({"through": through.to_string()}));
            let _ = s.send(result).await;
        }));
        Ok(())
    }

    pub(super) async fn drain_replay(&mut self) {
        if let Some(mut job) = self.replay.take()
            && timeout(Duration::from_secs(5), &mut job).await.is_err()
        {
            job.abort();
        }
    }
}

#[tokio::test]
async fn busy_replay_accepts_ack_and_preserves_its_snapshot() {
    let (config, s, mut rx) = crate::session::fixtures::test_session(1);
    let mut host = Host {
        config: config.into(),
        writer: wire::Output::new(tokio::sync::mpsc::channel(1).0, None),
        pool: None,
        session: Some(s.clone()),
        started: None,
        initialized: true,
        tool_cancel: false,
        job: None,
        replay: None,
    };
    s.emit("run.input_accepted", json!({})).await.unwrap();
    let first = rx.recv().await.unwrap();
    s.emit("run.native_ended", json!({"outcome":"succeeded"}))
        .await
        .unwrap();
    let p = json!({"executionId":"e","epoch":"one","after":"0"});
    host.start_replay(&json!("h:1"), &p).await.unwrap();
    tokio::task::yield_now().await;
    assert_eq!(
        host.start_replay(&json!("h:2"), &p)
            .await
            .unwrap_err()
            .to_string(),
        "backpressure"
    );
    let ack = json!({"executionId":"e","epoch":"one","through":"2"});
    let result = timeout(Duration::from_secs(1), host.command("events.ack", &ack))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(result, json!({"through":"2"}));
    let second = rx.recv().await.unwrap();
    for live in [first, second] {
        let replay = rx.recv().await.unwrap();
        assert!(std::ptr::eq(live.as_bytes(), replay.as_bytes()));
    }
    assert_eq!(
        rx.recv().await.unwrap().json(),
        wire::ok(&json!("h:1"), json!({"through":"2"}))
    );
    host.drain_replay().await;
}
