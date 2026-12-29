use super::*;

#[test]
fn rejects_bad_content_unknown_choices_and_effort() {
    let history = Chat::default();
    let mut request = body();
    for input in [
        json!(null),
        json!([{"role":"developer","content":[{"type":"input_image","text":"hidden"}]}]),
        json!([{"role":"agent","content":"hidden"}]),
        json!([{"type":"function_call","name":"lookup","call_id":"id","arguments":{}}]),
        json!([{"type":"function_call_output","output":"hidden"}]),
    ] {
        request["input"] = input;
        assert!(history.prepare(&request, &[], "", false, None).is_err());
    }
    let mut request = body();
    request["tool_choice"] = json!({"type":"function","name":"shell"});
    assert!(
        history
            .prepare(&request, &[lookup()], "", false, None)
            .is_err()
    );
    assert!(
        history
            .prepare(&body(), &[], "", false, Some("unknown"))
            .is_err()
    );
    assert!(
        history
            .prepare(&body(), &[lookup(), lookup()], "", false, None)
            .is_err()
    );
    let unknown = json!({"type":"custom","name":"shell"});
    assert!(
        history
            .prepare(&body(), &[unknown], "", false, None)
            .is_err()
    );
}

#[test]
fn never_emits_a_partial_batch() -> Result<()> {
    let invalid = [
        call(1, "s", "shell", "{}"),
        call(1, "s", "lookup", "{"),
        call(1, "s", "lookup", "[]"),
        call(1, "s", "lookup", "null"),
        call(1, "same", "lookup", "{}"),
        call(1, "sp ace", "lookup", "{}"),
        call(1, "s", "apply_patch", r#"{"input":"patch","shell":true}"#),
        call(1, "s", "apply_patch", r#"{"input":1}"#),
    ];
    for bad in invalid {
        let mut history = Chat::default();
        let (_, mut s) = history.prepare(&body(), &[lookup(), patch()], "", false, None)?;
        let valid = call(0, "same", "lookup", "{}");
        let out = s.feed(chunk(json!({"tool_calls":[valid,bad]}), "tool_calls"))?;
        assert_eq!(out.len(), 1);
        assert_eq!(out[0]["type"], "response.created");
        let error = s.end(true, &mut history).unwrap_err();
        assert!(!error.to_string().contains("shell"));
        assert!(history.previous.is_none() && history.calls.is_empty());
        assert!(s.end(true, &mut history).is_err());
    }
    Ok(())
}

#[test]
fn malformed_deltas_fail_closed() {
    let mut history = Chat::default();
    for bad in [
        json!({"choices":[]}),
        json!({"choices":[{},{}]}),
        json!({"choices":[{"index":1}]}),
        chunk(json!({"content":false}), ""),
        chunk(json!({"role":"tool"}), ""),
        chunk(json!({"tool_calls":{}}), ""),
        chunk(json!({"tool_calls":[{"index":-1}]}), ""),
        chunk(json!({"tool_calls":[{"index":128}]}), ""),
        chunk(json!({"tool_calls":[{"id":"first"},{"id":"other"}]}), ""),
        chunk(json!({"tool_calls":[{"type":"custom"}]}), ""),
        chunk(json!({"tool_calls":[{"function":{"arguments":3}}]}), ""),
        chunk(
            json!({"tool_calls":[{"function":{"name":"🐋".repeat(129)}}]}),
            "",
        ),
        chunk(
            json!({"tool_calls":[{"function":{"arguments":"x".repeat(256*1024+1)}}]}),
            "",
        ),
        chunk(json!({"content":"partial"}), "unexpected"),
    ] {
        let mut s = stream(&history);
        assert!(s.feed(bad).is_err());
        assert!(s.feed(chunk(json!({"content":"ok"}), "stop")).is_err());
        assert!(s.end(true, &mut history).is_err());
    }
}

#[test]
fn requires_correct_finish_and_original_route() -> Result<()> {
    let mut history = Chat::default();
    let mut s = stream(&history);
    s.feed(chunk(json!({"content":"partial"}), ""))?;
    assert!(s.end(false, &mut history).is_err());
    for finish in ["", "stop"] {
        let mut s = stream(&history);
        s.feed(chunk(
            json!({"tool_calls":[call(0,"id","lookup","{}")]}),
            finish,
        ))?;
        assert!(s.end(true, &mut history).is_err());
    }
    let mut s = stream(&history);
    s.feed(chunk(json!({"content":"ok"}), "stop"))?;
    assert!(s.end(true, &mut Chat::default()).is_err());
    assert!(s.feed(chunk(json!({"content":"more"}), "stop")).is_err());
    assert!(s.end(true, &mut history).is_err());
    Ok(())
}

#[test]
fn redacts_provider_errors_and_rejects_unsafe_receipts() -> Result<()> {
    let mut history = Chat::default();
    let mut s = stream(&history);
    let out = s.feed(json!({
        "error":{"message":"private","code":"insufficient_quota"},
        "usage":{"prompt_tokens":1,"completion_tokens":2}
    }))?;
    assert_eq!(
        out,
        vec![json!({"type":"error","response":{"usage":{
            "input_tokens":1,"output_tokens":2,"total_tokens":3
        }}})]
    );
    assert!(s.end(true, &mut history).is_err());
    for usage in [
        json!({"prompt_tokens":-1,"completion_tokens":2}),
        json!({"prompt_tokens":1,"completion_tokens":0.5}),
        json!({"prompt_tokens":1,"completion_tokens":2,"prompt_cache_hit_tokens":3}),
        json!({"prompt_tokens":1,"completion_tokens":2,"total_tokens":9007199254740992u64}),
    ] {
        let mut s = stream(&history);
        s.feed(json!({"usage":usage}))?;
        assert!(s.receipt().get("usage").is_none());
    }
    Ok(())
}

#[test]
fn gateway_classifies_errors_without_losing_before_or_same_frame_usage() -> Result<()> {
    use crate::gateway::{Gateway, Protocol, Route};
    for same_frame in [false, true] {
        let route = Route::new("fixture", Protocol::ChatCompletions, 500);
        let mut gateway = Gateway::new(route)?;
        gateway.prepare(body(), vec![], "", false)?;
        let usage = json!({"prompt_tokens":10,"completion_tokens":4});
        let mut failure = json!({"error":{"code":"insufficient_quota","message":"private"}});
        if same_frame {
            failure["usage"] = usage;
        } else {
            let event = json!({"usage":usage,"choices":[]});
            gateway.feed(format!("data: {event}\n\n").as_bytes())?;
        }
        let batch = gateway.feed(format!("data: {failure}\n\n").as_bytes())?;
        assert_eq!(batch.failure, Some("QUOTA"));
        assert!(batch.terminal && !batch.completed && batch.events.is_empty());
        assert_eq!(batch.receipt["usage"]["totalTokens"], 14);
        assert!(!json!(batch).to_string().contains("private"));
    }
    Ok(())
}
