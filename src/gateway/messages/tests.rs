use super::*;

fn request() -> Value {
    json!({
        "model":"fixture","stream":true,"max_tokens":4096,"system":"host",
        "messages":[{"role":"user","content":"query"}]
    })
}

fn start() -> Value {
    json!({"type":"message_start","message":{
        "model":"reported","id":"msg","role":"assistant","content":[],
        "usage":{"input_tokens":5,"cache_read_input_tokens":2,
                 "cache_creation_input_tokens":3,"debug":"private"}
    }})
}

fn open(index: u32, content: Value) -> Value {
    json!({"type":"content_block_start","index":index,"content_block":content})
}

fn delta(index: u32, part: Value) -> Value {
    json!({"type":"content_block_delta","index":index,"delta":part})
}

fn close(index: u32) -> Value {
    json!({"type":"content_block_stop","index":index})
}

fn end(reason: &str) -> Value {
    json!({"type":"message_delta","delta":{"stop_reason":reason,"stop_sequence":"private"},
           "usage":{"output_tokens":8}})
}

fn stop() -> Value {
    json!({"type":"message_stop"})
}

fn tool(index: u32) -> Value {
    open(
        index,
        json!({"type":"tool_use","id":"tool_1","name":"lookup","input":{}}),
    )
}

fn arguments(index: u32, value: &str) -> Value {
    delta(
        index,
        json!({"type":"input_json_delta","partial_json":value}),
    )
}

fn stream() -> MessageStream {
    MessageStream::new(vec!["lookup".into()], true)
}

#[test]
fn opt_in_thinking_respects_provider_limits() -> Result<()> {
    assert_eq!(thinking(None, Some("high"), 4096)?, json!({}));
    for mode in ["adaptive", "budget"] {
        assert_eq!(thinking(Some(mode), None, 4096)?, json!({}));
        assert_eq!(
            thinking(Some(mode), Some("none"), 512)?,
            json!({"thinking":{"type":"disabled"}})
        );
    }
    for effort in ["low", "medium", "high", "xhigh", "max"] {
        assert_eq!(
            thinking(Some("adaptive"), Some(effort), 8192)?,
            json!({"thinking":{"type":"adaptive"},"output_config":{"effort":effort}})
        );
    }
    for (effort, limit, budget) in [
        ("low", 8192, 1024),
        ("medium", 8192, 2048),
        ("high", 8192, 4096),
        ("high", 4096, 3072),
        ("high", 1025, 1024),
    ] {
        assert_eq!(
            thinking(Some("budget"), Some(effort), limit)?,
            json!({"thinking":{"type":"enabled","budget_tokens":budget}})
        );
    }
    assert!(thinking(Some("budget"), Some("high"), 1024).is_err());
    assert!(thinking(Some("budget"), Some("max"), 8192).is_err());
    assert!(thinking(Some("adaptive"), Some("minimal"), 8192).is_err());
    assert!(thinking(Some("adaptive"), Some("unknown"), 8192).is_err());
    Ok(())
}

#[test]
fn builds_only_host_selected_provider_options() -> Result<()> {
    let history = Messages::default();
    let mut body = request();
    body["messages"]
        .as_array_mut()
        .unwrap()
        .push(json!({"role":"system","content":"worker reminder"}));
    body["thinking"] = json!({"type":"adaptive"});
    body["output_config"] = json!({"effort":"high"});
    body["metadata"] = json!({"id":"worker"});
    body["tools"] = json!([{"name":"unauthorized"}]);
    let (wire, _) = history.prepare(&body, &[], None, None)?;
    assert_eq!(wire, request());
    for (key, value) in [
        ("max_tokens", json!(0)),
        ("max_tokens", json!(1.5)),
        ("max_tokens", json!(MAX_INTEGER + 1)),
        ("model", json!("")),
        ("stream", json!(false)),
        ("messages", json!([])),
        (
            "messages",
            json!([{"role":"assistant","content":"unfinished"}]),
        ),
        (
            "messages",
            json!([{"role":"user","content":[{"type":"thinking"}]}]),
        ),
    ] {
        let mut invalid = request();
        invalid[key] = value;
        assert!(history.prepare(&invalid, &[], None, None).is_err());
    }
    Ok(())
}

#[test]
fn text_is_reindexed_and_opening_text_emitted_once() -> Result<()> {
    let mut stream = stream();
    assert!(!stream.started());
    assert_eq!(stream.receipt(), json!({}));
    let mut events = Vec::new();
    for event in [
        json!({"type":"ping"}),
        start(),
        open(0, json!({"type":"thinking"})),
        delta(0, json!({"type":"thinking_delta","thinking":"private"})),
        close(0),
        open(1, json!({"type":"text","text":"开🌿","meta":"private"})),
        delta(1, json!({"type":"text_delta","text":"始"})),
        close(1),
        open(2, json!({"type":"text","text":""})),
        close(2),
        end("stop_sequence"),
        stop(),
    ] {
        events.extend(stream.feed(event)?);
    }
    assert!(stream.started() && stream.complete());
    assert_eq!(events[1], open(0, json!({"type":"text","text":""})));
    assert_eq!(
        events[2],
        delta(0, json!({"type":"text_delta","text":"开🌿"}))
    );
    assert_eq!(
        events[3],
        delta(0, json!({"type":"text_delta","text":"始"}))
    );
    assert_eq!(events[4], close(0));
    assert_eq!(events[6], close(1));
    assert!(!json!(events).to_string().contains("private"));
    let mut history = Messages::default();
    assert_eq!(
        stream.finish(&mut history)?,
        json!({
            "model":"reported","text":"开🌿始","calls":[],"stopReason":"stop_sequence",
            "usage":{"inputTokens":5,"outputTokens":8,"cacheReadTokens":2,"cacheWriteTokens":3}
        })
    );
    assert!(stream.finish(&mut history).is_err());
    Ok(())
}

#[test]
fn private_blocks_stay_bound_to_their_turn_and_exact_tool_call() -> Result<()> {
    let mut history = Messages::default();
    let mut body = request();
    let tools = [json!({"name":"lookup","input_schema":{}})];
    let (wire, mut stream) = history.prepare(&body, &tools, Some("budget"), Some("medium"))?;
    assert_eq!(wire["tools"], json!(tools));
    assert_eq!(wire["thinking"]["budget_tokens"], 2048);
    for event in [
        start(),
        open(
            0,
            json!({"type":"thinking","thinking":"private-","signature":"prefix-"}),
        ),
        delta(0, json!({"type":"thinking_delta","thinking":"text"})),
        delta(
            0,
            json!({"type":"signature_delta","signature":"private-signature"}),
        ),
        close(0),
        open(
            1,
            json!({"type":"redacted_thinking","data":"private-redacted"}),
        ),
        close(1),
        tool(2),
        arguments(2, "{\"key\":\"ar"),
        arguments(2, "gument\",\"items\":[1.0,0.5]}"),
        close(2),
        end("tool_use"),
        stop(),
    ] {
        let frames = json!(stream.feed(event)?).to_string();
        assert!(!frames.contains("private") && !frames.contains("argument"));
    }
    assert!(stream.finish(&mut Messages::default()).is_err());
    let result = stream.finish(&mut history)?;
    assert_eq!(
        result["calls"],
        json!([{"id":"tool_1","name":"lookup","input":{"key":"argument","items":[1,0.5]}}])
    );
    assert!(
        !json!([result, stream.receipt()])
            .to_string()
            .contains("private")
    );
    let mut call = result["calls"][0].clone();
    call["type"] = json!("tool_use");
    let rows = body["messages"].as_array_mut().unwrap();
    rows.push(json!({"role":"assistant","content":[call]}));
    rows.push(json!({"role":"user","content":[
        {"type":"tool_result","tool_use_id":"tool_1","content":"result"}
    ]}));
    let (next, _) = history.prepare(&body, &[], Some("budget"), Some("medium"))?;
    assert_eq!(
        next["messages"][1]["content"],
        json!([
            {"type":"thinking","thinking":"private-text","signature":"prefix-private-signature"},
            {"type":"redacted_thinking","data":"private-redacted"},call
        ])
    );
    assert_eq!(next["messages"][2], body["messages"][2]);
    assert!(Messages::default().prepare(&body, &[], None, None).is_err());
    let (_, mut duplicate) = history.prepare(&body, &tools, None, None)?;
    for event in [
        start(),
        tool(0),
        arguments(0, "{}"),
        close(0),
        end("tool_use"),
        stop(),
    ] {
        duplicate.feed(event)?;
    }
    assert!(duplicate.finish(&mut history).is_err());
    body["messages"][1]["content"][0]["input"] = json!({"changed":true});
    assert!(history.prepare(&body, &[], None, None).is_err());
    Ok(())
}

#[test]
fn truncated_tool_never_dispatches_but_is_billable() -> Result<()> {
    for reason in ["length", "max_tokens"] {
        let mut stream = stream();
        for event in [start(), tool(0), arguments(0, "{"), close(0)] {
            stream.feed(event)?;
        }
        assert!(stream.feed(end(reason)).is_err());
        assert!(stream.truncated() && !stream.done());
        assert!(stream.feed(stop()).is_err());
        assert!(stream.finish(&mut Messages::default()).is_err());
        assert_eq!(
            stream.receipt(),
            json!({
                "reportedModel":"reported",
                "usage":{"inputTokens":5,"outputTokens":8,"cacheReadTokens":2,"cacheWriteTokens":3}
            })
        );
    }
    Ok(())
}

#[test]
fn rejects_invalid_sequences_and_malformed_tools() {
    let mut bad_name = tool(0);
    bad_name["content_block"]["name"] = json!("unlisted");
    let mut bad_id = tool(0);
    bad_id["content_block"]["id"] = json!("../bad");
    let mut bad_input = tool(0);
    bad_input["content_block"]["input"] = json!({"injected":true});
    for events in [
        vec![stop()],
        vec![start(), start()],
        vec![start(), tool(1)],
        vec![start(), bad_name],
        vec![start(), bad_id],
        vec![start(), bad_input],
        vec![
            start(),
            tool(0),
            arguments(0, "{}"),
            close(0),
            end("tool_use"),
        ],
        vec![
            start(),
            tool(0),
            arguments(0, "[]"),
            close(0),
            end("tool_use"),
            stop(),
        ],
        vec![
            start(),
            tool(0),
            arguments(0, "{"),
            close(0),
            end("tool_use"),
            stop(),
        ],
        vec![start(), tool(0), arguments(0, "{}"), close(0), tool(1)],
        vec![
            start(),
            tool(0),
            arguments(0, "{}"),
            close(0),
            end("end_turn"),
        ],
        vec![start(), tool(0), arguments(0, &"🌿".repeat(131073))],
    ] {
        let mut stream = stream();
        let result = events
            .into_iter()
            .try_for_each(|event| stream.feed(event).map(drop))
            .and_then(|_| stream.finish(&mut Messages::default()));
        assert!(result.is_err());
    }
}

#[test]
fn missing_output_usage_is_not_zero_tokens() -> Result<()> {
    let mut stream = stream();
    let mut terminal = end("end_turn");
    terminal["usage"] = Value::Null;
    let text = open(0, json!({"type":"text","text":"ok"}));
    for event in [start(), text, close(0), terminal, stop()] {
        stream.feed(event)?;
    }
    assert_eq!(stream.receipt(), json!({"reportedModel":"reported"}));
    let step = stream.finish(&mut Messages::default())?;
    assert!(step.get("usage").is_none());
    Ok(())
}
