use super::*;
use crate::session::fixtures::test_session;

#[tokio::test]
async fn blocked_output_does_not_lock_ack_or_publish_an_unsent_sequence() {
    let (_, s, mut rx) = test_session(1);
    s.emit("run.input_accepted", json!({})).await.unwrap();
    let next = s.emit("run.native_ended", json!({"outcome":"succeeded"}));
    tokio::pin!(next);
    assert!(timeout(Duration::from_millis(10), &mut next).await.is_err());
    timeout(Duration::from_secs(1), async {
        assert_eq!(s.ack(1).await.unwrap(), 1);
        assert!(s.ack(2).await.is_err());
        assert_eq!(s.replay_snapshot(0).await.unwrap().0, 1);
    })
    .await
    .expect("ACK blocked by writer");
    assert_eq!(rx.recv().await.unwrap()["params"]["runtimeSequence"], "1");
    assert_eq!(next.await.unwrap(), 2);
    assert_eq!(rx.recv().await.unwrap()["params"]["runtimeSequence"], "2");
    drop(rx);
    assert!(s.emit("run.input_accepted", json!({})).await.is_err());
    assert_eq!(s.replay_snapshot(2).await.unwrap().0, 2);
}

#[tokio::test]
async fn overflow_reserves_a_terminal_and_never_evicts_unconfirmed_events() {
    let (_, s, mut rx) = test_session(1);
    for seq in 1..=MAX_EVENTS {
        let n = s
            .emit(
                "message.delta",
                json!({"messageId":"m","text":"z","role":"assistant"}),
            )
            .await
            .unwrap();
        assert_eq!(n, seq as u64);
        rx.recv().await.unwrap();
    }
    let reply = json!({"requestId":"q","optionId":"yes"});
    for _ in MAX_EVENTS..REPLY_EVENTS {
        s.emit("approval.resolved", reply.clone()).await.unwrap();
        rx.recv().await.unwrap();
    }
    assert_eq!(
        s.emit("approval.resolved", reply)
            .await
            .unwrap_err()
            .to_string(),
        "backpressure"
    );
    let expiry = json!({"requestId":"q","reason":"run_closed"});
    for _ in REPLY_EVENTS..DRAIN_EVENTS {
        s.emit("approval.expired", expiry.clone()).await.unwrap();
        rx.recv().await.unwrap();
    }
    assert!(s.emit("approval.expired", expiry).await.is_err());
    s.emit(
        "run.closed",
        json!({"outcome":"cancelled","cleanup":"confirmed"}),
    )
    .await
    .unwrap();
    let (through, frames) = s.replay_snapshot(0).await.unwrap();
    assert_eq!(through as usize, DRAIN_EVENTS + 1);
    assert_eq!(frames.len(), through as usize);
    assert_eq!(frames.last().unwrap().as_ref(), &rx.recv().await.unwrap());
    assert!(s.ack(through + 1).await.is_err());
    assert_eq!(s.ack(through).await.unwrap(), through);
    assert_eq!(s.ack(1).await.unwrap(), through);
}

#[test]
fn byte_reserve_is_bounded_even_for_large_answers() {
    let mut j = Journal::default();
    for seq in 1..=REPLY_BYTES / wire::FRAME_LIMIT {
        assert!(j.make_room(wire::FRAME_LIMIT, limits("interaction.answered")));
        j.frames
            .push_back((seq as u64, Arc::new(Value::Null), wire::FRAME_LIMIT));
        j.bytes += wire::FRAME_LIMIT;
    }
    assert!(!j.make_room(1, limits("interaction.answered")));
    assert!(j.make_room(METADATA_BYTES, limits("run.closed")));
    j.ack = 1;
    assert!(j.make_room(wire::FRAME_LIMIT, limits("interaction.answered")));
    assert_eq!(j.frames.front().unwrap().0, 2);
    assert_eq!(j.bytes, REPLY_BYTES - wire::FRAME_LIMIT);
}

#[tokio::test]
async fn withdrawing_a_native_request_records_a_valid_dismissal_once() {
    let (_, s, mut rx) = test_session(1);
    let ctx = s.clone();
    let task = tokio::spawn(async move {
        ctx.ask(
            "approval",
            json!({
                "requestId":"q","title":"Continue?",
                "options":[{"id":"yes","label":"Allow","effect":"allow","scope":"once"}]
            }),
        )
        .await
    });
    let event = timeout(Duration::from_secs(2), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(event["params"]["type"], "approval.requested");
    s.expire_one("approval", "q").await.unwrap();
    let expired = rx.recv().await.unwrap();
    assert_eq!(expired["params"]["type"], "approval.expired");
    assert_eq!(expired["params"]["data"]["reason"], "dismissed");
    assert!(task.await.unwrap().is_err());
    s.expire_one("approval", "q").await.unwrap();
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn session_state_shares_the_replay_sequence_without_claiming_the_run() {
    let (_, s, mut rx) = test_session(2);
    s.emit(
        "session.state_observed",
        json!({"nativeSessionId":"native","state":"running"}),
    )
    .await
    .unwrap();
    s.emit("run.input_accepted", json!({})).await.unwrap();
    let (last, frames) = s.replay_snapshot(0).await.unwrap();
    assert_eq!(last, 2);
    for f in &frames {
        assert_eq!(f.as_ref(), &rx.recv().await.unwrap());
    }
    let session = &frames[0]["params"];
    assert_eq!(session["scope"], "session");
    assert_eq!(session["runId"], Value::Null);
    assert_eq!(session["runtimeSequence"], "1");
    let run = &frames[1]["params"];
    assert_eq!(run["scope"], "run");
    assert_eq!(run["runId"], "r");
    assert_eq!(run["runtimeSequence"], "2");
}
