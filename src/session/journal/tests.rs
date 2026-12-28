use super::*;
use crate::session::fixtures::{session_on, test_session};

#[tokio::test]
async fn pooled_replay_shares_the_encoded_line_and_counts_only_inner_bytes() {
    let channel = "c549a94c-3f26-4e87-81fe-42ae502f87af";
    let (_, s, mut rx) = session_on(1, Some(channel));
    let data = json!({"messageId":"m","text":"你好\n🚀\"\\","role":"assistant"});
    s.emit("message.delta", data.clone()).await.unwrap();
    let live = rx.recv().await.unwrap();
    let packet = live.json();
    assert_eq!(packet["channel"], channel);
    assert_eq!(packet["frame"]["params"]["data"], data);
    assert_eq!(live.as_bytes().last(), Some(&b'\n'));
    assert_eq!(live.as_bytes().iter().filter(|&&b| b == b'\n').count(), 1);
    let size = serde_json::to_vec(&packet["frame"]).unwrap().len();
    assert_eq!(s.0.journal.lock().await.bytes, size);
    let (_, frames) = s.replay_snapshot(0).await.unwrap();
    assert!(std::ptr::eq(live.as_bytes(), frames[0].as_bytes()));
}

#[tokio::test]
async fn pooled_size_limit_includes_the_envelope_and_excludes_the_line_feed() {
    let channel = "e34e77ba-094f-45ff-abd1-f96637f606ed";
    let (_, s, mut rx) = session_on(1, Some(channel));
    let emit = |bytes| {
        let text = format!("secret{}", "x".repeat(bytes));
        s.emit(
            "message.delta",
            json!({"messageId":"m","text":text,"role":"assistant"}),
        )
    };
    assert_eq!(emit(0).await.unwrap(), 1);
    let overhead = rx.recv().await.unwrap().as_bytes().len() - 1;
    let room = wire::FRAME_LIMIT - overhead;
    let error = emit(room + 1).await.unwrap_err();
    assert_eq!(error.to_string(), "oversized event");
    assert!(!format!("{error:#}").contains("secret"));
    assert!(rx.try_recv().is_err());
    assert!(s.ack(2).await.is_err());
    assert!(s.replay_snapshot(1).await.unwrap().1.is_empty());
    assert_eq!(emit(room).await.unwrap(), 2);
    assert_eq!(
        rx.recv().await.unwrap().as_bytes().len(),
        wire::FRAME_LIMIT + 1
    );
}

#[tokio::test]
async fn waiting_event_uses_a_fresh_sequence_if_a_reply_passes_it() {
    let (_, s, mut rx) = test_session(1);
    s.emit("run.input_accepted", json!({})).await.unwrap();
    rx.recv().await.unwrap();
    for _ in 1..MAX_EVENTS {
        s.emit(
            "message.delta",
            json!({"messageId":"m","text":"x","role":"assistant"}),
        )
        .await
        .unwrap();
        rx.recv().await.unwrap();
    }
    let waiting = s.emit(
        "message.delta",
        json!({"messageId":"m","text":"x","role":"assistant"}),
    );
    tokio::pin!(waiting);
    assert!(
        timeout(Duration::from_millis(10), &mut waiting)
            .await
            .is_err()
    );
    let reply = s
        .emit(
            "approval.resolved",
            json!({"requestId":"q","optionId":"yes"}),
        )
        .await
        .unwrap();
    let live_reply = rx.recv().await.unwrap();
    assert_eq!(reply, MAX_EVENTS as u64 + 1);
    // Two acknowledged events can now be evicted to fit the waiting event.
    s.ack(2).await.unwrap();
    assert_eq!(waiting.await.unwrap(), reply + 1);
    let live = rx.recv().await.unwrap();
    assert_eq!(
        live.json()["params"]["runtimeSequence"],
        (reply + 1).to_string()
    );
    assert!(s.replay_snapshot(1).await.is_err());
    assert_eq!(s.replay_snapshot(2).await.unwrap().1.len(), MAX_EVENTS);
    let (through, frames) = s.replay_snapshot(reply - 1).await.unwrap();
    assert_eq!(through, reply + 1);
    assert_eq!(frames.len(), 2);
    assert!(std::ptr::eq(live_reply.as_bytes(), frames[0].as_bytes()));
    assert!(std::ptr::eq(live.as_bytes(), frames[1].as_bytes()));
}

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
    assert_eq!(
        rx.recv().await.unwrap().json()["params"]["runtimeSequence"],
        "1"
    );
    assert_eq!(next.await.unwrap(), 2);
    assert_eq!(
        rx.recv().await.unwrap().json()["params"]["runtimeSequence"],
        "2"
    );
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
    let live = rx.recv().await.unwrap();
    assert!(std::ptr::eq(
        frames.last().unwrap().as_bytes(),
        live.as_bytes()
    ));
    assert!(s.ack(through + 1).await.is_err());
    assert_eq!(s.ack(through).await.unwrap(), through);
    assert_eq!(s.ack(1).await.unwrap(), through);
}

#[test]
fn byte_reserve_is_bounded_even_for_large_answers() {
    let mut j = Journal::default();
    let frame = wire::Frame::encode(&Value::String("x".repeat(wire::FRAME_LIMIT - 2))).unwrap();
    assert_eq!(frame.payload_len(), wire::FRAME_LIMIT);
    for seq in 1..=REPLY_BYTES / wire::FRAME_LIMIT {
        assert!(j.make_room(wire::FRAME_LIMIT, limits("interaction.answered")));
        j.frames.push_back((seq as u64, frame.clone()));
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
        .unwrap()
        .json();
    assert_eq!(event["params"]["type"], "approval.requested");
    s.expire_one("approval", "q").await.unwrap();
    let expired = rx.recv().await.unwrap().json();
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
        let live = rx.recv().await.unwrap();
        assert!(std::ptr::eq(f.as_bytes(), live.as_bytes()));
    }
    let session = &frames[0].json()["params"];
    assert_eq!(session["scope"], "session");
    assert_eq!(session["runId"], Value::Null);
    assert_eq!(session["runtimeSequence"], "1");
    let run = &frames[1].json()["params"];
    assert_eq!(run["scope"], "run");
    assert_eq!(run["runId"], "r");
    assert_eq!(run["runtimeSequence"], "2");
}

#[tokio::test]
async fn early_end_can_close_but_cannot_report_success_or_double_acceptance() {
    let (_, s, mut rx) = test_session(2);
    assert!(!s.input_accepted().await);
    assert!(
        s.emit(
            "run.closed",
            json!({"outcome":"succeeded","cleanup":"confirmed"})
        )
        .await
        .is_err()
    );
    assert_eq!(s.emit("run.input_accepted", json!({})).await.unwrap(), 1);
    assert!(s.emit("run.input_accepted", json!({})).await.is_err());
    assert_eq!(
        s.emit(
            "run.closed",
            json!({"outcome":"cancelled","cleanup":"confirmed"})
        )
        .await
        .unwrap(),
        2
    );
    assert_eq!(
        rx.recv().await.unwrap().json()["params"]["type"],
        "run.input_accepted"
    );
    assert_eq!(
        rx.recv().await.unwrap().json()["params"]["type"],
        "run.closed"
    );
}

#[tokio::test]
async fn withdrawal_before_publication_creates_no_unpaired_receipt() {
    for disconnect in [false, true] {
        let (_, s, mut rx) = test_session(1);
        s.emit("run.input_accepted", json!({})).await.unwrap();
        let request = s.ask(
            "approval",
            json!({"requestId":"q","title":"Continue?",
            "options":[{"id":"yes","label":"Allow","effect":"allow","scope":"once"}]}),
        );
        tokio::pin!(request);
        assert!(
            timeout(Duration::from_millis(5), &mut request)
                .await
                .is_err()
        );
        if disconnect {
            s.expire().await
        } else {
            s.expire_one("approval", "q").await.unwrap()
        }
        rx.recv().await.unwrap();
        assert!(request.await.is_err());
        assert!(rx.try_recv().is_err());
        assert_eq!(
            s.emit(
                "run.closed",
                json!({"outcome":"cancelled","cleanup":"confirmed"})
            )
            .await
            .unwrap(),
            2
        );
    }
}
