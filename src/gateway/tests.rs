use super::*;
use anyhow::Result;
use serde_json::{Value, json};

fn request() -> Value {
    json!({"model":"fixture", "stream":true, "input":"你好"})
}

fn route() -> Route {
    Route::new("fixture", Protocol::Responses, 400)
}

fn open() -> Result<Gateway> {
    let mut g = Gateway::new(route())?;
    g.prepare(request(), vec![], "", false)?;
    Ok(g)
}

fn frame(event: &Value) -> String {
    format!("data: {event}\r\n\r\n")
}

fn rejected(b: &Batch, code: &str) {
    assert!(b.terminal && !b.accepted && !b.completed);
    assert_eq!(b.failure, Some(code));
    assert!(b.events.is_empty() && b.tool.is_none() && b.output_bytes.is_empty());
    assert!(!json!(b).to_string().contains("PRIVATE"));
}

#[test]
fn transport_selects_paths_and_auth_without_handling_credentials() -> Result<()> {
    let official = "https://api.anthropic.com";
    let m = Protocol::Messages.transport(official, None)?;
    assert_eq!(m["path"], "messages");
    assert_eq!(m["auth"], "x-api-key");
    assert_eq!(m["headers"]["anthropic-version"], "2023-06-01");
    for (origin, auth) in [
        ("https://api.anthropic.com.example", None),
        (official, Some(Auth::Bearer)),
    ] {
        assert_eq!(
            Protocol::Messages.transport(origin, auth)?["auth"],
            "bearer"
        );
    }
    for (p, path) in [
        (Protocol::Responses, "responses"),
        (Protocol::ChatCompletions, "chat/completions"),
    ] {
        assert!(p.transport(official, Some(Auth::XApiKey)).is_err());
        assert_eq!(
            p.transport("https://api.openai.com", None)?,
            json!({
                "auth":"bearer", "path":path, "officialOpenai":true,
                "headers":{"content-type":"application/json"}
            })
        );
    }
    Ok(())
}

#[test]
fn responses_bind_host_selection_and_only_lower_the_token_limit() -> Result<()> {
    let mut r = route();
    r.effort = Some("bogus".into());
    assert!(Gateway::new(r.clone()).is_err());
    r.effort = Some("high".into());
    let mut g = Gateway::new(r)?;
    for (field, value) in [
        ("model", json!("unapproved")),
        ("stream", json!(false)),
        ("max_output_tokens", json!(0)),
        ("max_output_tokens", json!(1.25)),
        ("max_output_tokens", json!(1u64 << 53)),
    ] {
        let mut body = request();
        body[field] = value;
        assert!(g.prepare(body, vec![], "", false).is_err());
    }
    let allowed = json!({"type":"function","name":"lookup"});
    for (limit, expected) in [(800, 400), (100, 100)] {
        let mut body = request();
        body["max_output_tokens"] = limit.into();
        body["reasoning"] = json!({"effort":"none"});
        body["tools"] = json!([{"type":"function","name":"PRIVATE"}]);
        let wire = g.prepare(body, vec![allowed.clone()], "", false)?;
        assert_eq!(wire["model"], "fixture");
        assert_eq!(wire["max_output_tokens"], expected);
        assert_eq!(wire["reasoning"]["effort"], "high");
        assert_eq!(wire["tools"], json!([allowed]));
        g.cancel();
    }
    assert_eq!(
        g.prepare(request(), vec![], "", false)?["max_output_tokens"],
        400
    );
    Ok(())
}

#[test]
fn split_utf8_delta_arrives_before_completion_and_completion_before_eof() -> Result<()> {
    let mut g = open()?;
    let heartbeat = g.feed(b": keepalive\n\ndata: {\"type\":\"ping\"}\n\n")?;
    assert!(heartbeat.events.is_empty() && !heartbeat.accepted && !heartbeat.terminal);
    let event = json!({"type":"response.output_text.delta","delta":"\u{1f33f}你好 [DONE] response.completed"});
    let wire = frame(&event);
    for (i, byte) in wire.as_bytes().chunks(1).enumerate() {
        let b = g.feed(byte)?;
        assert!(!b.terminal);
        // The final CR dispatches immediately. Its optional LF is consumed later.
        if i + 2 == wire.len() {
            assert_eq!(b.events.as_slice(), std::slice::from_ref(&event));
        } else {
            assert!(b.events.is_empty());
        }
        assert_eq!(b.accepted, i + 2 >= wire.len());
    }
    let done = json!({"type":"response.completed","response":{"id":"r","output":[]}});
    let wire = frame(&done) + "data: {\"type\":\"error\"}\n\n";
    let b = g.feed(wire.as_bytes())?;
    assert!(b.terminal && b.completed && b.accepted && b.failure.is_none());
    assert_eq!(b.events, [done]);
    assert!(g.finish().is_err());
    Ok(())
}

#[test]
fn markers_do_not_prove_prompt_delivery() -> Result<()> {
    for allow in [true, false] {
        let mut r = route();
        r.allow_done = allow;
        let mut g = Gateway::new(r)?;
        g.prepare(request(), vec![], "", false)?;
        for e in [
            json!({"type":"response.created","response":{"id":""}}),
            json!({"type":"response.output_text.delta","delta":""}),
        ] {
            let b = g.feed(frame(&e).as_bytes())?;
            assert!(!b.accepted && !b.terminal);
        }
        let b = g.feed(b"data: [DONE]\n\n")?;
        assert!(b.terminal && !b.accepted);
        assert_eq!(b.completed, allow);
    }
    Ok(())
}

#[test]
fn truncated_or_cancelled_exchange_cannot_supply_the_next_terminal() -> Result<()> {
    let mut g = open()?;
    assert!(g.prepare(request(), vec![], "", false).is_err());
    let start = json!({"type":"response.created","response":{"id":"r"}});
    assert!(g.feed(frame(&start).as_bytes())?.accepted);
    let done = json!({"type":"response.completed","response":{"id":"r"}});
    let wire = frame(&done);
    assert!(!g.feed(wire.trim_end().as_bytes())?.terminal);
    rejected(&g.finish()?, "INVALID_REQUEST");
    g.prepare(request(), vec![], "", false)?;
    g.feed(b"data: [DON")?;
    g.cancel();
    assert!(g.feed(b"E]\n\n").is_err());
    g.prepare(request(), vec![], "", false)?;
    assert!(!g.feed(b"\n\n")?.accepted);
    assert!(g.feed(wire.as_bytes())?.completed);
    Ok(())
}

#[test]
fn tool_authority_binds_declaration_kind_and_item_id_per_exchange() -> Result<()> {
    let mut g = Gateway::new(route())?;
    let function = "function_call_arguments";
    let custom = "custom_tool_call_input";
    for (tool, kind, field, other) in [
        ("function", "function_call", function, custom),
        ("custom", "custom_tool_call", custom, function),
    ] {
        let tools = vec![json!({"type":tool,"name":"lookup"})];
        let item = json!({"id":"i","name":"lookup","type":kind,"call_id":"c"});
        let added = json!({"type":"response.output_item.added","item":item});
        let delta = json!({"type":format!("response.{field}.delta"),"item_id":"i","delta":"{}"});
        g.prepare(request(), tools.clone(), "", false)?;
        let wire = frame(&added) + &frame(&delta);
        assert_eq!(
            g.feed(wire.as_bytes())?.events,
            [added.clone(), delta.clone()]
        );
        let wrong = json!({"type":format!("response.{other}.done"),"item_id":"i"});
        rejected(&g.feed(frame(&wrong).as_bytes())?, "INVALID_REQUEST");
        g.prepare(request(), tools.clone(), "", false)?;
        let duplicate = frame(&added).repeat(2);
        rejected(&g.feed(duplicate.as_bytes())?, "INVALID_REQUEST");
        g.prepare(request(), tools, "", false)?;
        rejected(&g.feed(frame(&delta).as_bytes())?, "INVALID_REQUEST");
    }
    Ok(())
}

#[test]
fn deserialized_route_rejects_unregistered_tools_including_final_output() -> Result<()> {
    let r: Route = serde_json::from_value(json!({
        "model":"fixture","protocol":"openai-responses","maxTokens":400
    }))?;
    let mut g = Gateway::new(r)?;
    let bad = json!({"id":"i","type":"function_call","name":"PRIVATE"});
    for event in [
        json!({"type":"response.output_item.added","item":bad}),
        json!({"type":"response.output_item.added","item":{"id":"","type":"function_call","name":"lookup"}}),
        json!({"type":"response.output_item.done","item":{"type":"custom_tool_call","name":"lookup"}}),
        json!({"type":"response.output_item.done","item":{"type":"function_call","name":"lookup","namespace":"PRIVATE"}}),
        json!({"type":"response.completed","response":{"id":"r","output":[{"type":"message"},bad]}}),
        json!({"type":"response.function_call_arguments.extra","item_id":"i"}),
        json!({"type":"response.custom_tool_call_input.delta","item_id":"i"}),
    ] {
        g.prepare(
            request(),
            vec![json!({"type":"function","name":"lookup"})],
            "",
            false,
        )?;
        rejected(&g.feed(frame(&event).as_bytes())?, "INVALID_REQUEST");
    }
    Ok(())
}

#[test]
fn failed_batch_discards_public_events_and_private_provider_diagnostics() -> Result<()> {
    for (hint, expected) in [
        ("authentication_error", "AUTH"),
        ("insufficient_quota", "QUOTA"),
        ("context_length_exceeded", "CONTEXT_WINDOW_EXCEEDED"),
        ("model_not_found", "UNKNOWN_MODEL"),
        ("rate_limit", "RATE_LIMIT"),
        ("overloaded_error", "SERVER"),
        ("other", "INVALID_REQUEST"),
    ] {
        let mut g = open()?;
        let first = json!({"type":"response.output_text.delta","delta":"PRIVATE"});
        let error = json!({"type":"response.failed","response":{
            "model":"reported","error":{"code":hint,"message":"PRIVATE"},"trace":"PRIVATE"
        }});
        let wire = frame(&first) + &frame(&error);
        let b = g.feed(wire.as_bytes())?;
        rejected(&b, expected);
        assert_eq!(b.receipt, json!({"reportedModel":"reported"}));
        assert!(g.finish().is_err());
    }
    assert_eq!(failure::classify_error(403, &json!("余额不足")), "AUTH");
    assert_eq!(
        failure::classify_error(429, &json!("余额不足 限流")),
        "QUOTA"
    );
    assert_eq!(
        failure::classify_error(429, &json!({})),
        "UNCLASSIFIED_LIMIT"
    );
    Ok(())
}

#[test]
fn failed_responses_cannot_masquerade_as_completed() -> Result<()> {
    let failed = json!({"id":"r","status":"failed","trace":"PRIVATE"});
    let auth = json!({"id":"r","error":{"code":"invalid_api_key","message":"PRIVATE"}});
    for (response, code) in [(failed, "INVALID_REQUEST"), (auth, "AUTH")] {
        let wire = frame(&json!({"type":"response.completed","response":response}));
        rejected(&open()?.feed(wire.as_bytes())?, code);
    }
    Ok(())
}

#[test]
fn receipts_count_cache_once_and_distinguish_truncation() -> Result<()> {
    for (reason, truncated) in [("max_output_tokens", true), ("content_filter", false)] {
        let event = json!({"type":"response.incomplete","response":{
            "id":"r", "model":"reported", "status":"incomplete",
            "incomplete_details":{"reason":reason},
            "usage":{"input_tokens":9,"output_tokens":3,"total_tokens":12,
                "input_tokens_details":{"cached_tokens":4}}
        }});
        let b = open()?.feed(frame(&event).as_bytes())?;
        assert!(b.terminal && b.accepted && !b.completed);
        assert_eq!(b.truncated, truncated);
        assert_eq!(
            b.receipt,
            json!({"reportedModel":"reported", "usage":{
                "inputTokens":5,"outputTokens":3,"cacheReadTokens":4,"totalTokens":12
            }})
        );
    }
    let mut r = json!({"usage":{"input_tokens":2,"output_tokens":1}});
    assert_eq!(
        responses::tokens(&r),
        Some(json!({"inputTokens":2,"outputTokens":1}))
    );
    r["usage"]["input_tokens_details"] = json!({"cached_tokens":0});
    assert_eq!(responses::tokens(&r).unwrap()["cacheReadTokens"], 0);
    r["usage"]["input_tokens_details"]["cached_tokens"] = 3.into();
    assert!(responses::tokens(&r).is_none());
    Ok(())
}

#[test]
fn catalog_limits_public_ids_and_normalizes_effort_levels() {
    let catalog = effort::catalog(&[
        json!({"id":" b ","reasoning_efforts":["high","low","high","PRIVATE"],"token":"PRIVATE"}),
        json!({"id":"a","supported_reasoning_levels":[{"effort":"medium","debug":"PRIVATE"}]}),
        json!({"id":"c","capabilities":{"reasoning":{"effort":["max"]}}}),
        json!({"id":"b"}),
        json!({"id":"bad id"}),
        json!({"id":"🌿".repeat(61)}),
    ]);
    assert_eq!(catalog["models"], json!(["a", "b", "c"]));
    assert!(!catalog.to_string().contains("PRIVATE"));
    for (name, levels) in [
        ("a", json!(["medium"])),
        ("b", json!(["low", "high"])),
        ("c", json!(["max"])),
    ] {
        assert!(
            catalog["policies"]
                .as_array()
                .unwrap()
                .contains(&json!({"model":name,"efforts":levels}))
        );
    }
    let rows: Vec<_> = (0..501).map(|id| json!({"id":id.to_string()})).collect();
    assert_eq!(
        effort::catalog(&rows)["models"].as_array().unwrap().len(),
        500
    );
}

#[test]
fn snapshot_pacing_rounds_up_without_overflow() {
    for (units, millis) in [
        (0, 50),
        (20_000, 50),
        (20_001, 51),
        (80_000, 200),
        (u32::MAX, 10_737_419),
    ] {
        assert_eq!(snapshot_interval_ms(units), millis);
    }
}
