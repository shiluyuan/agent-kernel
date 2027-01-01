use super::*;
type Inbox = mpsc::Receiver<Result<Value>>;

fn router() -> Router {
    Router::new(json!({"userAgent":"test"}), watch::channel(false).0)
}

fn open(r: &mut Router, name: &str, capacity: usize) -> Inbox {
    let (sink, rx) = mpsc::channel(capacity);
    r.command(Command::Open {
        channel: name.into(),
        sink,
    })
    .unwrap();
    rx
}
fn write(r: &mut Router, name: &str, frame: Value) {
    r.command(Command::Write {
        channel: name.into(),
        frame,
    })
    .unwrap();
}
fn request(r: &mut Router, name: &str, id: u64, method: &str, params: Value) -> Value {
    write(r, name, json!({"id":id,"method":method,"params":params}));
    let msg = r.out.pop().unwrap();
    assert_eq!(msg["method"], method);
    msg["id"].clone()
}
fn release(r: &mut Router, name: &str) -> oneshot::Receiver<bool> {
    let (done, rx) = oneshot::channel();
    r.command(Command::Release {
        channel: name.into(),
        done,
        cancel: true,
    })
    .unwrap();
    rx
}
fn got(rx: &mut Inbox) -> Value {
    rx.try_recv().unwrap().unwrap()
}
fn ready(r: &mut Router, name: &str, capacity: usize) -> Inbox {
    let mut rx = open(r, name, capacity);
    let id = request(r, name, 2, "thread/start", json!({}));
    r.receive(json!({"id":id,"result":{"thread":{"id":name}}}))
        .unwrap();
    assert_eq!(got(&mut rx)["id"], 2);
    rx
}
fn running(r: &mut Router, name: &str, capacity: usize) -> Inbox {
    let mut rx = ready(r, name, capacity);
    let id = request(r, name, 3, "turn/start", json!({"threadId":name}));
    r.receive(json!({"id":id,"result":{"turn":{"id":"turn"}}}))
        .unwrap();
    assert_eq!(got(&mut rx)["id"], 3);
    rx
}
fn terminal(name: &str, turn: &str) -> Value {
    json!({"method":"turn/completed","params":{"threadId":name,"turn":{"id":turn,"status":"interrupted"}}})
}
fn callback(name: &str, turn: &str, id: u64) -> Value {
    json!({"method":"item/tool/call","id":id,"params":{"threadId":name,"turnId":turn,"callId":"reused"}})
}

#[test]
fn out_of_order_responses_reuse_local_ids_and_never_broadcast() {
    let mut r = router();
    let mut a = open(&mut r, "a", 8);
    let mut b = open(&mut r, "b", 8);
    for lane in ["a", "b"] {
        write(
            &mut r,
            lane,
            json!({"method":"initialize","id":1,"params":{}}),
        );
        write(&mut r, lane, json!({"method":"initialized","params":{}}));
    }
    assert!(r.out.is_empty());
    assert_eq!(got(&mut a)["result"]["userAgent"], "test");
    assert_eq!(got(&mut b)["result"]["userAgent"], "test");
    let first = request(&mut r, "a", 2, "thread/start", json!({}));
    let second = request(&mut r, "b", 2, "thread/start", json!({}));
    assert_ne!(first, second);
    r.receive(json!({"id":second,"result":{"thread":{"id":"B"}}}))
        .unwrap();
    assert_eq!(got(&mut b), json!({"id":2,"result":{"thread":{"id":"B"}}}));
    assert!(a.is_empty());
    r.receive(json!({"id":first,"result":{"thread":{"id":"A"}}}))
        .unwrap();
    assert_eq!(got(&mut a)["result"]["thread"]["id"], "A");
    let id = request(&mut r, "b", 3, "turn/start", json!({"threadId":"B"}));
    r.receive(terminal("B", "stale")).unwrap();
    r.receive(callback("B", "new", 42)).unwrap();
    assert!(a.is_empty() && b.is_empty());
    r.receive(json!({"id":id,"result":{"turn":{"id":"new"}}}))
        .unwrap();
    assert_eq!(got(&mut b)["id"], 3);
    assert_eq!(got(&mut b), callback("B", "new", 42));
    write(&mut r, "a", json!({"id":42,"result":{"success":false}}));
    assert!(r.out.is_empty());
    write(&mut r, "b", json!({"id":42,"result":{"success":true}}));
    assert_eq!(r.out.pop().unwrap()["result"]["success"], true);
    assert!(a.is_empty() && b.is_empty());
}

#[test]
fn cancel_during_start_waits_for_matching_terminal_and_isolates_peer() {
    let mut r = router();
    let _a = ready(&mut r, "a", 8);
    let mut b = running(&mut r, "b", 8);
    let id = request(&mut r, "a", 3, "turn/start", json!({"threadId":"a"}));
    let mut done = release(&mut r, "a");
    assert!(done.try_recv().is_err() && r.out.is_empty());
    r.receive(json!({"id":id,"result":{"turn":{"id":"turn"}}}))
        .unwrap();
    let interrupt = r.out.pop().unwrap();
    assert_eq!(interrupt["method"], "turn/interrupt");
    assert_eq!(interrupt["params"], json!({"threadId":"a","turnId":"turn"}));
    r.receive(json!({"id":interrupt["id"],"result":{}}))
        .unwrap();
    r.receive(terminal("a", "stale")).unwrap();
    r.receive(callback("a", "turn", 7)).unwrap();
    assert!(r.out.pop().unwrap().get("error").is_some());
    r.receive(callback("b", "turn", 8)).unwrap();
    assert_eq!(got(&mut b), callback("b", "turn", 8));
    assert!(done.try_recv().is_err());
    r.receive(terminal("a", "turn")).unwrap();
    assert!(done.try_recv().unwrap());
    r.receive(terminal("b", "turn")).unwrap();
    assert_eq!(got(&mut b), terminal("b", "turn"));
    assert!(release(&mut r, "b").try_recv().unwrap());
    assert!(r.lanes.is_empty() && r.pending.is_empty());
}

#[test]
fn reserve_before_resume_and_reject_timed_out_thread() {
    let mut r = router();
    let mut a = open(&mut r, "a", 4);
    let mut b = open(&mut r, "b", 4);
    let request_frame = json!({"id":2,"method":"thread/resume","params":{"threadId":"session"}});
    write(&mut r, "a", request_frame.clone());
    let id = r.out.pop().unwrap()["id"].clone();
    write(&mut r, "b", request_frame.clone());
    assert!(r.out.is_empty());
    assert!(got(&mut b).get("error").is_some());
    r.receive(json!({"id":id,"result":{"thread":{"id":"session"}}}))
        .unwrap();
    assert_eq!(got(&mut a)["id"], 2);
    let id = request(&mut r, "a", 3, "turn/start", json!({"threadId":"session"}));
    r.receive(json!({"id":id,"result":{"turn":{"id":"turn"}}}))
        .unwrap();
    let mut done = release(&mut r, "a");
    assert_eq!(r.out.pop().unwrap()["method"], "turn/interrupt");
    r.expire(Instant::now() + CANCEL_WAIT);
    assert!(!done.try_recv().unwrap());
    write(&mut r, "b", request_frame);
    assert!(r.out.is_empty());
    assert!(got(&mut b).get("error").is_some());
}

#[test]
fn closed_reader_interrupts_only_its_turn_and_rejects_unanswered_callbacks() {
    let mut r = router();
    let a = running(&mut r, "a", 1);
    let mut b = running(&mut r, "b", 4);
    r.receive(callback("a", "turn", 41)).unwrap();
    drop(a);
    r.receive(callback("a", "turn", 42)).unwrap();
    assert_eq!(r.out[0]["method"], "turn/interrupt");
    assert_eq!(r.out[1], denied(json!(41)));
    assert_eq!(r.out[2], denied(json!(42)));
    r.receive(terminal("b", "turn")).unwrap();
    assert_eq!(got(&mut b), terminal("b", "turn"));
    assert!(release(&mut r, "b").try_recv().unwrap());
}

#[test]
fn unsubscribe_only_idle_threads_and_discard_late_steering_receipts() {
    let mut r = router();
    let mut active = running(&mut r, "active", 4);
    let mut late = Value::Null;
    for number in 0..=IDLE_THREADS {
        let key = number.to_string();
        let _rx = running(&mut r, &key, 4);
        late = request(
            &mut r,
            &key,
            5,
            "turn/steer",
            json!({"threadId":key,"expectedTurnId":"turn"}),
        );
        r.receive(terminal(&key, "turn")).unwrap();
        assert!(release(&mut r, &key).try_recv().unwrap());
    }
    assert_eq!(r.idle.len(), IDLE_THREADS);
    assert_eq!(r.out.len(), 1);
    let frame = r.out.pop().unwrap();
    assert_eq!(frame["method"], "thread/unsubscribe");
    assert_eq!(frame["params"]["threadId"], "0");
    r.receive(json!({"id":frame["id"],"result":{"status":"unsubscribed"}}))
        .unwrap();
    assert!(r.evicting.is_empty() && r.pending.is_empty());
    assert!(!*r.retired.borrow() && r.next_deadline().is_none());
    r.receive(json!({"id":late,"result":{"turnId":"turn"}}))
        .unwrap();
    r.receive(callback("active", "stale", 3)).unwrap();
    assert!(active.is_empty());
    r.receive(terminal("active", "turn")).unwrap();
    assert_eq!(got(&mut active), terminal("active", "turn"));
}

// Exercise the real idle-cache boundary with a long-running sibling present.
fn churn(r: &mut Router, count: usize) {
    for i in 0..count {
        let name = format!("short-{i}");
        let _short = running(r, &name, 4);
        r.receive(terminal(&name, "turn")).unwrap();
        assert!(release(r, &name).try_recv().unwrap());
    }
}

fn finish_sibling(r: &mut Router, sibling: &mut Inbox) {
    r.receive(callback("active", "turn", 42)).unwrap();
    assert_eq!(got(sibling), callback("active", "turn", 42));
    write(r, "active", json!({"id":42,"result":{"success":true}}));
    assert_eq!(r.out.pop().unwrap()["result"]["success"], true);
    let mut end = terminal("active", "turn");
    end["params"]["turn"]["status"] = json!("completed");
    r.receive(end.clone()).unwrap();
    assert_eq!(got(sibling), end);
    assert!(release(r, "active").try_recv().unwrap());
    assert!(r.lanes.is_empty() && r.out.is_empty());
}

#[test]
fn rejected_or_malformed_unsubscribe_drains_without_interrupting_a_turn() {
    for mut reply in [
        json!({"error":{"code":-32000}}),
        json!({"result":{"status":"unexpected"}}),
    ] {
        let mut r = router();
        let admission = r.retired.subscribe();
        let mut active = running(&mut r, "active", 4);
        churn(&mut r, IDLE_THREADS + 1);
        reply["id"] = r.out.pop().unwrap()["id"].clone();
        r.receive(reply).unwrap();
        assert!(*admission.borrow() && r.unavailable("short-0"));
        assert!(r.evicting.is_empty() && r.next_deadline().is_none());
        finish_sibling(&mut r, &mut active);
    }
}

#[test]
fn missing_unsubscribe_receipt_expires_and_late_success_does_not_unfence() {
    let mut r = router();
    let mut active = running(&mut r, "active", 4);
    churn(&mut r, IDLE_THREADS + 1);
    let frame = r.out.pop().unwrap();
    let deadline = r.next_deadline().unwrap();
    r.expire(deadline - Duration::from_millis(1));
    assert!(!*r.retired.borrow() && r.evicting.len() == 1);
    r.expire(deadline);
    assert!(*r.retired.borrow() && r.next_deadline().is_none());
    r.receive(json!({"id":frame["id"],"result":{"status":"unsubscribed"}}))
        .unwrap();
    assert!(r.unavailable("short-0"));
    finish_sibling(&mut r, &mut active);
}

#[test]
fn full_unsubscribe_backlog_stops_admission_but_preserves_the_active_turn() {
    let mut r = router();
    let mut active = running(&mut r, "active", 4);
    churn(&mut r, IDLE_THREADS + MAX_EVICTIONS);
    assert!(*r.retired.borrow());
    assert_eq!(r.evicting.len(), MAX_EVICTIONS);
    assert_eq!(r.idle.len(), IDLE_THREADS);
    let sent = std::mem::take(&mut r.out);
    assert_eq!(sent.len(), MAX_EVICTIONS);
    finish_sibling(&mut r, &mut active);
    for frame in sent {
        assert_eq!(frame["method"], "thread/unsubscribe");
        r.receive(json!({"id":frame["id"],"result":{"status":"notLoaded"}}))
            .unwrap();
    }
    assert!(*r.retired.borrow() && r.evicting.is_empty());
}

#[test]
fn resume_identity_drift_retires_connection_without_exposing_another_thread() {
    let mut r = router();
    let mut a = open(&mut r, "a", 4);
    let mut b = running(&mut r, "b", 4);
    let id = request(&mut r, "a", 2, "thread/resume", json!({"threadId":"a"}));
    r.receive(json!({"id":id,"result":{"thread":{"id":"b","preview":"foreign"}}}))
        .unwrap();
    assert_eq!(got(&mut a), denied(json!(2)));
    assert!(!release(&mut r, "a").try_recv().unwrap());
    assert!(r.quarantined.contains("a"));
    r.receive(terminal("b", "turn")).unwrap();
    assert_eq!(got(&mut b), terminal("b", "turn"));
    assert!(release(&mut r, "b").try_recv().unwrap());
}

#[test]
fn contradictory_or_unrecognized_terminal_cannot_confirm_cancellation() {
    let mut r = router();
    let _rx = running(&mut r, "a", 4);
    let mut done = release(&mut r, "a");
    let mut conflicting = terminal("a", "stale");
    conflicting["params"]["turnId"] = json!("turn");
    r.receive(conflicting).unwrap();
    assert!(done.try_recv().is_err());
    let mut malformed = terminal("a", "turn");
    malformed["params"]["turn"]["status"] = json!("inProgress");
    r.receive(malformed).unwrap();
    assert!(!done.try_recv().unwrap());
}

#[test]
fn corrupt_duplicate_inflight_reverse_id_is_never_forwarded() {
    let mut r = router();
    let mut a = running(&mut r, "a", 4);
    let b = running(&mut r, "b", 4);
    r.receive(callback("a", "turn", 12)).unwrap();
    assert_eq!(got(&mut a), callback("a", "turn", 12));
    assert!(r.receive(callback("b", "turn", 12)).is_err());
    assert!(r.out.is_empty() && b.is_empty());
}

#[tokio::test]
async fn rapid_deltas_survive_scheduling_delay_without_holding_peer() {
    let mut r = router();
    let mut a = running(&mut r, "a", 64);
    let mut b = running(&mut r, "b", 64);
    for index in 0..512 {
        r.receive(json!({"method":"item/agentMessage/delta","params":{
            "threadId":"a","turnId":"turn","delta":index.to_string()
        }}))
        .unwrap();
    }
    r.receive(terminal("a", "turn")).unwrap();
    r.receive(terminal("b", "turn")).unwrap();
    assert!(r.out.is_empty());
    assert_eq!(got(&mut b), terminal("b", "turn"));
    assert!(release(&mut r, "b").try_recv().unwrap());
    for index in 0..512 {
        let frame = a.recv().await.unwrap().unwrap();
        assert_eq!(frame["params"]["delta"], index.to_string());
    }
    assert_eq!(a.recv().await.unwrap().unwrap(), terminal("a", "turn"));
    assert!(release(&mut r, "a").try_recv().unwrap());
}
