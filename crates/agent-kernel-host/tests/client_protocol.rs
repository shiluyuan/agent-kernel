use agent_kernel::protocol::read_frame;
use agent_kernel_host::{client::WorkerConnection, turn::Lease};
use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{
    io::{AsyncWriteExt, BufReader, DuplexStream},
    time::timeout,
};

struct Peer(BufReader<DuplexStream>);
impl Peer {
    async fn read(&mut self) -> Value {
        timeout(Duration::from_secs(4), read_frame(&mut self.0))
            .await
            .unwrap()
            .unwrap()
            .unwrap()
    }
    async fn send(&mut self, channel: &Value, frame: Value) {
        let s = format!("{}\n", json!({"channel":channel,"frame":frame}));
        for b in s.as_bytes().chunks(17) {
            self.0.get_mut().write_all(b).await.unwrap();
        }
    }
    async fn init(&mut self) -> Value {
        let hello = self.read().await;
        assert_eq!(hello["frame"]["method"], "kernel.initialize");
        let id = hello["channel"].clone();
        self.send(
            &id,
            json!({"jsonrpc":"2.0","id":hello["frame"]["id"],"result":{
            "version":1,"kernelVersion":"test","features":["durable-ack","tool-cancel"],"backends":["codex","acp-v2"]}}),
        )
        .await;
        id
    }
}
fn pair() -> (WorkerConnection, Peer) {
    let (io, peer) = tokio::io::duplex(16384);
    let (r, w) = tokio::io::split(io);
    (WorkerConnection::connect(r, w), Peer(BufReader::new(peer)))
}
fn trace() -> Vec<Value> {
    include_str!("../../../docs/examples/host-trace.jsonl")
        .lines()
        .map(|s| serde_json::from_str::<Value>(s).unwrap()["frame"].clone())
        .collect()
}
fn lease() -> Lease {
    Lease {
        owner_id: "o".into(),
        session_id: "s-1".into(),
        execution_id: "exec-1".into(),
        run_id: "r-1".into(),
        epoch: "e-1".into(),
    }
}

#[tokio::test]
async fn raw_proxy_forwards_unmatched_response_frames() -> Result<()> {
    let (conn, mut peer) = pair();
    let (lane, channel) = tokio::join!(conn.open(), peer.init());
    let mut lane = lane?;
    lane.sender().send(json!({
        "jsonrpc": "2.0",
        "id": "h:proxy",
        "method": "run.preview",
        "params": trace()[2]["params"].clone(),
    }))?;
    let outbound = peer.read().await;
    assert_eq!(outbound["frame"]["id"], "h:proxy");
    peer.send(
        &channel,
        json!({
            "jsonrpc": "2.0",
            "id": "h:proxy",
            "result": {"valid": true},
        }),
    )
    .await;
    let response = tokio::time::timeout(Duration::from_secs(1), lane.next_frame())
        .await?
        .context("missing proxied response")?;
    assert_eq!(response["id"], "h:proxy");
    assert_eq!(response["result"]["valid"], true);
    Ok(())
}

#[tokio::test]
async fn event_before_start_ack_and_out_of_order_callbacks() -> Result<()> {
    let (conn, mut peer) = pair();
    let (lane, c) = tokio::join!(conn.open(), peer.init());
    let transcript = trace();
    let exec = async {
        lane?
            .run(
                &lease(),
                transcript[2]["params"].clone(),
                Duration::from_secs(8),
                |v| async move { Ok(v["runtimeSequence"].as_str().unwrap().parse()?) },
                |p| async move { Ok(json!({"status":"succeeded","output":p["tool"]})) },
            )
            .await
    };
    let remote = async {
        let start = peer.read().await;
        for (i, frame) in transcript
            .iter()
            .filter(|f| f["method"] == "runtime.event")
            .enumerate()
        {
            peer.send(&c, frame.clone()).await;
            let ack = peer.read().await;
            assert_eq!(ack["frame"]["params"]["through"], (i + 1).to_string());
            if i == 0 {
                peer.send(
                    &c,
                    json!({"jsonrpc":"2.0","id":start["frame"]["id"],"result":{"accepted":true}}),
                )
                .await;
            }
            peer.send(&c,json!({"jsonrpc":"2.0","id":ack["frame"]["id"],"result":{"through":(i+1).to_string()}})).await;
            if i == 5 {
                let tool = transcript
                    .iter()
                    .find(|f| f["method"] == "host.tool.invoke")
                    .unwrap();
                peer.send(&c, tool.clone()).await;
                let reply = peer.read().await;
                assert_eq!(reply["frame"]["id"], tool["id"]);
                assert_eq!(reply["frame"]["result"]["status"], "succeeded");
            }
        }
    };
    let (end, _) = tokio::join!(exec, remote);
    assert_eq!(end?["type"], "run.closed");
    Ok(())
}

#[tokio::test]
async fn failed_commit_or_gap_never_acked_and_peer_can_still_open() -> Result<()> {
    for seq in ["1", "4"] {
        let (conn, mut peer) = pair();
        let (lane, id) = tokio::join!(conn.open(), peer.init());
        let sender = async {
            let _ = peer.read().await;
            let mut first = trace()[4].clone();
            first["params"]["runtimeSequence"] = json!(seq);
            peer.send(&id, first).await;
            let closed = peer.read().await;
            assert_eq!(closed["close"], true);
        };
        let exec = async {
            lane?
                .run(
                    &lease(),
                    trace()[2]["params"].clone(),
                    Duration::from_secs(2),
                    |_| async { bail!("disk unavailable") },
                    |_| async { unreachable!() },
                )
                .await
        };
        let (done, _) = tokio::join!(exec, sender);
        assert!(done.is_err());
        let (sibling, other) = tokio::join!(conn.open(), peer.init());
        assert_ne!(id, other);
        sibling?;
    }
    Ok(())
}

#[tokio::test]
async fn early_controls_wait_for_start_enqueue_but_not_for_acceptance() -> Result<()> {
    for (backend, scope) in [("codex", "turn"), ("acp-v2", "session")] {
        let (conn, mut peer) = pair();
        let (lane, channel) = tokio::join!(conn.open(), peer.init());
        let lane = lane?;
        let control = lane.control(&lease());
        let stale = lane.control(&Lease {
            owner_id: "foreign".into(),
            ..lease()
        });
        let cancel = async move { control.cancel("cmd").await };
        tokio::pin!(cancel);
        assert!(
            timeout(Duration::from_millis(10), &mut cancel)
                .await
                .is_err()
        );
        let mut spec = trace()[2]["params"].clone();
        spec["backend"] = json!(backend);
        let task = async {
            lane.run(
                &lease(),
                spec,
                Duration::from_secs(3),
                |_| async { unreachable!() },
                |_| async { unreachable!() },
            )
            .await
        };
        let remote = async {
            let start = peer.read().await;
            assert_eq!(start["frame"]["method"], "run.start");
            let cmd = peer.read().await;
            assert_eq!(cmd["frame"]["method"], "run.cancel");
            assert_eq!(cmd["frame"]["params"]["scope"], scope);
            assert!(stale.cancel("stale").await.is_err());
            peer.send(
                &channel,
                json!({"jsonrpc":"2.0","id":cmd["frame"]["id"],"result":{"state":"requested"}}),
            )
            .await;
            tokio::task::yield_now().await;
            peer.send(&channel,json!({"jsonrpc":"2.0","id":start["frame"]["id"],"error":{"code":-1,"message":"fixture rejected"}})).await;
        };
        let (run, reply, _) = tokio::join!(task, &mut cancel, remote);
        assert!(run.is_err());
        assert_eq!(reply?["state"], "requested");
    }
    Ok(())
}

#[tokio::test]
async fn a_slow_ack_does_not_block_callback_cancellation_or_the_next_commit() -> Result<()> {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    let (conn, mut peer) = pair();
    let (lane, channel) = tokio::join!(conn.open(), peer.init());
    let transcript = trace();
    let mut facts = transcript.iter().filter(|f| f["method"] == "runtime.event");
    let first = facts.next().unwrap().clone();
    let second = facts.next().unwrap().clone();
    let mut third = facts.next().unwrap().clone();
    third["params"]["runtimeSequence"] = json!("4");
    let tool = transcript
        .iter()
        .find(|f| f["method"] == "host.tool.invoke")
        .unwrap()
        .clone();
    let stopped = tokio_util::sync::CancellationToken::new();
    let started = tokio_util::sync::CancellationToken::new();
    let commits = Arc::new(AtomicUsize::new(0));
    let run = async {
        lane?
            .run(
                &lease(),
                transcript[2]["params"].clone(),
                Duration::from_secs(4),
                |p| {
                    commits.fetch_add(1, Ordering::SeqCst);
                    async move { Ok(p["runtimeSequence"].as_str().unwrap().parse()?) }
                },
                |_| {
                    let started = started.clone();
                    let stopped = stopped.clone();
                    async move {
                        let _guard = stopped.drop_guard();
                        started.cancel();
                        std::future::pending().await
                    }
                },
            )
            .await
    };
    let remote = async {
        let start = peer.read().await;
        peer.send(
            &channel,
            json!({"jsonrpc":"2.0","id":start["frame"]["id"],"result":{"accepted":true}}),
        )
        .await;
        peer.send(&channel, first).await;
        let ack = peer.read().await;
        assert_eq!(ack["frame"]["params"]["through"], "1");
        peer.send(&channel, second).await;
        peer.send(&channel, tool.clone()).await;
        timeout(Duration::from_secs(1), started.cancelled())
            .await
            .unwrap();
        assert_eq!(commits.load(Ordering::SeqCst), 2);
        peer.send(&channel,json!({"jsonrpc":"2.0","method":"host.tool.cancelled","params":{
            "executionId":"exec-1","epoch":"e-1","requestId":tool["id"],"callId":tool["params"]["callId"]
        }})).await;
        timeout(Duration::from_secs(1), stopped.cancelled())
            .await
            .unwrap();
        peer.send(
            &channel,
            json!({"jsonrpc":"2.0","id":ack["frame"]["id"],"result":{"through":"1"}}),
        )
        .await;
        let next = peer.read().await;
        assert_eq!(next["frame"]["params"]["through"], "2");
        peer.send(&channel, third).await;
        assert_eq!(peer.read().await["close"], true);
    };
    let (result, _) = tokio::join!(run, remote);
    assert!(result.unwrap_err().to_string().contains("non-contiguous"));
    Ok(())
}

#[tokio::test(start_paused = true)]
async fn partial_frames_and_missing_replies_expire_but_quiet_lanes_survive() -> Result<()> {
    let (conn, mut peer) = pair();
    tokio::time::sleep(Duration::from_secs(120)).await;
    let (lane, _) = tokio::join!(conn.open(), peer.init());
    let lane = lane?;
    let preview = lane.preview(trace()[2]["params"].clone()).await;
    assert!(preview.unwrap_err().to_string().contains("timed out"));
    let _ = peer.read().await;
    peer.0.get_mut().write_all(b"{").await?;
    tokio::time::sleep(Duration::from_secs(16)).await;
    assert!(conn.open().await.is_err());
    Ok(())
}

#[tokio::test]
async fn wrong_initialization_version_and_ack_cursor_fail_closed() -> Result<()> {
    let (conn, mut peer) = pair();
    let wrong = async {
        let packet = peer.read().await;
        peer.send(&packet["channel"],json!({"jsonrpc":"2.0","id":packet["frame"]["id"],"result":{
            "version":2,"kernelVersion":"fixture","features":["durable-ack"],"backends":["codex"]}})).await;
        assert_eq!(peer.read().await["close"], true);
    };
    let (result, _) = tokio::join!(conn.open(), wrong);
    assert!(result.is_err());
    let (lane, channel) = tokio::join!(conn.open(), peer.init());
    let run = async {
        lane?
            .run(
                &lease(),
                trace()[2]["params"].clone(),
                Duration::from_secs(3),
                |_| async { Ok(1) },
                |_| async { unreachable!() },
            )
            .await
    };
    let remote = async {
        let _ = peer.read().await;
        peer.send(&channel, trace()[4].clone()).await;
        let ack = peer.read().await;
        peer.send(
            &channel,
            json!({"jsonrpc":"2.0","id":ack["frame"]["id"],"result":{"through":"2"}}),
        )
        .await;
    };
    let (outcome, _) = tokio::join!(run, remote);
    assert!(
        outcome
            .unwrap_err()
            .to_string()
            .contains("wrong ACK cursor")
    );
    Ok(())
}

#[tokio::test]
async fn pending_commit_accepts_a_full_burst_without_blocking_a_sibling() -> Result<()> {
    let (conn, mut peer) = pair();
    let (lane, channel) = tokio::join!(conn.open(), peer.init());
    let transcript = trace();
    let release = tokio::sync::Notify::new();
    let mut committed = 0_u64;
    let run = async {
        lane?
            .run(
                &lease(),
                transcript[2]["params"].clone(),
                Duration::from_secs(12),
                |p| {
                    committed += 1;
                    let n = committed;
                    let gate = &release;
                    async move {
                        assert_eq!(p["runtimeSequence"], n.to_string());
                        if n == 1 {
                            gate.notified().await;
                        }
                        Ok(n)
                    }
                },
                |_| async { unreachable!() },
            )
            .await
    };
    let remote = async {
        let start = peer.read().await;
        peer.send(
            &channel,
            json!({"jsonrpc":"2.0","id":start["frame"]["id"],"result":{"accepted":true}}),
        )
        .await;
        let mut n = 0_u64;
        for frame in transcript.iter().filter(|f| f["method"] == "runtime.event") {
            let mut frame = frame.clone();
            let p = &mut frame["params"];
            let delta = p["type"] == "message.delta";
            if delta {
                p["data"]["text"] = json!("字");
            } else if p["type"] == "message.completed" {
                p["data"]["text"] = json!("字".repeat(2033));
            }
            // The trace contains 15 other events. Fill the normal Worker
            // window before allowing the Host to acknowledge anything.
            for _ in 0..if delta { 2033 } else { 1 } {
                n += 1;
                frame["params"]["runtimeSequence"] = json!(n.to_string());
                peer.send(&channel, frame.clone()).await;
            }
        }
        assert_eq!(n, 2048);
        // The second initialize response fences the shared reader. Its
        // success proves even a stalled store cannot block another lane.
        let (other, id) = tokio::join!(conn.open(), peer.init());
        let _sibling = other?;
        assert_ne!(id, channel);
        release.notify_one();
        let mut confirmed = 0;
        while confirmed < n {
            let ack = peer.read().await;
            assert_eq!(ack["channel"], channel);
            assert_eq!(ack["frame"]["method"], "events.ack");
            let through = &ack["frame"]["params"]["through"];
            let cursor = through.as_str().unwrap().parse::<u64>()?;
            assert!(cursor > confirmed && cursor <= n);
            peer.send(
                &channel,
                json!({"jsonrpc":"2.0","id":ack["frame"]["id"],"result":{"through":through}}),
            )
            .await;
            confirmed = cursor;
        }
        Ok::<_, anyhow::Error>(())
    };
    let (end, result) = tokio::join!(run, remote);
    result?;
    assert_eq!(end?["type"], "run.closed");
    assert_eq!(committed, 2048);
    Ok(())
}
