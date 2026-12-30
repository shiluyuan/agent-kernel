use super::*;
use serde_json::json;

fn end(attempt: &str, seq: u64) -> Value {
    json!({"attemptId":attempt,"kind":"committed","eventType":"assistant/message","seq":seq})
}

fn success(s: &mut State) -> Value {
    s.call(
        "claude.finish",
        json!({"subtype":"success","isError":false}),
    )
    .unwrap()
}

#[test]
fn both_dsh_orders_settle_once_and_late_deltas_cannot_reopen() {
    for order in [true, false] {
        let mut s = State::default();
        let message = ("dsh.message", json!({"seq":4,"text":"final"}));
        let marker = ("dsh.end", end("a", 4));
        let (first, last) = if order {
            (&message, &marker)
        } else {
            (&marker, &message)
        };
        let delta = json!({"attemptId":"a","text":"draft"});
        for _ in 0..2 {
            assert_eq!(
                s.call("dsh.delta", delta.clone()).unwrap(),
                event("message.delta", "dsh-a", "draft")
            );
        }
        for _ in 0..2 {
            assert!(s.call(first.0, first.1.clone()).unwrap().is_null());
        }
        assert_eq!(
            s.call(last.0, last.1.clone()).unwrap(),
            event("message.completed", "dsh-a", "final")
        );
        for (op, arg) in [message, marker, ("dsh.delta", delta)] {
            assert!(s.call(op, arg).unwrap().is_null());
        }
        assert_eq!(s.call("verify", Value::Null).unwrap(), true);
    }
}

#[test]
fn dsh_retries_clear_only_their_own_preview() {
    for mut marker in [
        json!({"attemptId":"a","kind":"abandoned"}),
        json!({"attemptId":"a","kind":"committed","eventType":"assistant/attempt","seq":0}),
    ] {
        let mut s = State::default();
        s.call("dsh.delta", json!({"attemptId":"a","text":"old"}))
            .unwrap();
        assert_eq!(
            s.call("dsh.end", marker.clone()).unwrap(),
            event("message.completed", "dsh-a", "")
        );
        assert!(s.call("dsh.end", marker.clone()).unwrap().is_null());
        marker["attemptId"] = json!("b");
        if marker["kind"] == "committed" {
            marker["seq"] = json!(1);
        }
        assert!(s.call("dsh.end", marker).unwrap().is_null());
        assert_eq!(s.call("verify", Value::Null).unwrap(), true);
    }
}

#[test]
fn unmatched_dsh_inputs_never_pass_verification() {
    for (op, arg) in [
        ("dsh.delta", json!({"attemptId":"a","text":"draft"})),
        ("dsh.message", json!({"seq":1,"text":"ok"})),
        ("dsh.end", end("a", 1)),
    ] {
        let mut s = State::default();
        s.call(op, arg).unwrap();
        assert_eq!(s.call("verify", Value::Null).unwrap(), false);
    }
}

#[test]
fn conflicts_remain_fatal_after_a_callback_error() {
    for (op, arg) in [
        ("dsh.end", end("a", 2)),
        ("dsh.end", end("b", 1)),
        ("dsh.message", json!({"seq":1,"text":"different"})),
        ("dsh.end", end("b", 1 << 53)),
        ("dsh.end", end(" ", 3)),
        ("dsh.end", json!({"attemptId":"b","kind":"unknown"})),
    ] {
        let mut s = State::default();
        s.call("dsh.end", end("a", 1)).unwrap();
        s.call("dsh.message", json!({"seq":1,"text":"first"}))
            .unwrap();
        assert!(s.call(op, arg).is_err());
        assert_eq!(s.call("verify", Value::Null).unwrap(), false);
    }
}

#[test]
fn claude_authoritative_blocks_ignore_only_repeated_packet_identity() {
    let mut s = State::default();
    s.call("claude.start", json!({"id":"m"})).unwrap();
    assert_eq!(
        s.call("claude.delta", json!({"text":"draft"})).unwrap(),
        event("message.delta", "m", "draft")
    );
    for uuid in ["one", "one", "two"] {
        assert!(
            s.call("claude.text", json!({"id":"m","text":"hi","uuid":uuid}))
                .unwrap()
                .is_null()
        );
    }
    assert_eq!(
        s.call("claude.stop", Value::Null).unwrap(),
        event("message.completed", "m", "hihi")
    );
    assert!(s.call("claude.stop", Value::Null).unwrap().is_null());
    assert_eq!(success(&mut s), true);
}

#[test]
fn incomplete_claude_does_not_override_an_explicit_limit() {
    for stop in [true, false] {
        for reason in ["length", "end_turn"] {
            let mut s = State::default();
            s.call("claude.start", json!({"id":"m"})).unwrap();
            s.call("claude.delta", json!({"text":"draft"})).unwrap();
            if stop {
                s.call("claude.stop", Value::Null).unwrap();
            }
            assert_eq!(
                s.call(
                    "claude.finish",
                    json!({"subtype":"success","stopReason":reason})
                )
                .unwrap(),
                reason == "length"
            );
        }
    }
}

#[test]
fn aborted_claude_blocks_are_not_direct_messages() {
    let mut s = State::default();
    s.call("claude.start", json!({"id":"old"})).unwrap();
    s.call("claude.abort", json!({"id":"old"})).unwrap();
    assert!(
        s.call("claude.text", json!({"id":"old","text":"late"}))
            .unwrap()
            .is_null()
    );
    let direct = json!({"id":"new","text":"yes"});
    assert_eq!(
        s.call("claude.text", direct.clone()).unwrap(),
        event("message.completed", "new", "yes")
    );
    assert!(s.call("claude.text", direct).unwrap().is_null());
    assert_eq!(success(&mut s), true);
}

#[test]
fn a_mismatched_claude_id_never_settles() {
    let mut s = State::default();
    s.call("claude.start", json!({"id":"first"})).unwrap();
    assert!(
        s.call("claude.text", json!({"id":"other","text":"x"}))
            .is_err()
    );
    assert_eq!(success(&mut s), false);
}

#[test]
fn claude_late_text_can_settle_its_own_stopped_stream_during_the_next_one() {
    let mut s = State::default();
    s.call("claude.start", json!({"id":"first"})).unwrap();
    s.call("claude.delta", json!({"text":"draft"})).unwrap();
    s.call("claude.stop", Value::Null).unwrap();
    s.call("claude.start", json!({"id":"second"})).unwrap();
    s.call("claude.abort", json!({"id":"other"})).unwrap();
    assert_eq!(
        s.call("claude.text", json!({"id":"first","text":"one"}))
            .unwrap(),
        event("message.completed", "first", "one")
    );
    assert!(
        s.call("claude.text", json!({"id":"second","text":"two"}))
            .unwrap()
            .is_null()
    );
    assert_eq!(
        s.call("claude.stop", Value::Null).unwrap(),
        event("message.completed", "second", "two")
    );
    assert_eq!(success(&mut s), true);
}

#[test]
fn claude_stopped_awaiting_text_can_still_be_aborted() {
    let mut s = State::default();
    s.call("claude.start", json!({"id":"m"})).unwrap();
    s.call("claude.delta", json!({"text":"draft"})).unwrap();
    s.call("claude.stop", Value::Null).unwrap();
    s.call("claude.abort", json!({"id":"m"})).unwrap();
    assert!(
        s.call("claude.text", json!({"id":"m","text":"late"}))
            .unwrap()
            .is_null()
    );
    assert_eq!(success(&mut s), true);
}

#[test]
fn native_activities_accept_only_approved_scalar_aliases() {
    let mut state = State::default();
    let step = json!({"turnId":7,"step":1,"title":"x".repeat(513),"name":"label","status":"running","reason":"blocked","payload":"private"});
    let project = |kind, input: Value| json!([kind, input]);
    assert_eq!(
        state
            .call("dsh.notice", project("step/start", step.clone()))
            .unwrap(),
        json!({"turn":"7","step":"1","title":"label","status":"running","reason":"blocked"})
    );
    let mut bad = step;
    bad["turnId"] = json!(1u64 << 53);
    bad["turn"] = json!(1);
    assert!(
        state
            .call("dsh.notice", project("step/end", bad))
            .unwrap()
            .is_null()
    );
    let tool =
        json!({"tool_use_id":"id","elapsed_time_seconds":2.8,"tool_name":"search","private":true});
    assert_eq!(
        state
            .call("claude.notice", project("tool_progress", tool.clone()))
            .unwrap(),
        json!({"callId":"id","elapsedSeconds":3,"toolName":"search"})
    );
    assert!(
        state
            .call("dsh.notice", project("tool_progress", tool))
            .unwrap()
            .is_null()
    );
    assert!(
        state
            .call(
                "claude.notice",
                project("task_started", json!({"task_id":"x".repeat(513)}))
            )
            .unwrap()
            .is_null()
    );
}

#[test]
fn results_only_commit_complete_text_and_safe_usage() {
    let result = json!({"subtype":"success","stopReason":"end_turn","isError":false,"usage":{"input_tokens":0,"output_tokens":1u64<<53,"extra":"secret"}});
    let mut state = State::default();
    let outcome = state.call("claude.result", result.clone()).unwrap();
    assert_eq!(outcome["usage"], json!({"input_tokens":0}));
    assert_eq!(outcome["claudeSubtype"], "success");
    let mut interrupted = State::default();
    interrupted.call("claude.start", json!({"id":"a"})).unwrap();
    assert!(interrupted.call("claude.result", result).unwrap().is_null());
    let mut dsh = State::default();
    dsh.call("dsh.delta", json!({"attemptId":"a","text":"draft"}))
        .unwrap();
    assert!(
        dsh.call("dsh.result", json!("completed"))
            .unwrap()
            .is_null()
    );
}
