use super::*;

mod invalid;

fn body() -> Value {
    json!({"model":"fixture","stream":true,"max_output_tokens":1500,"input":"请查询"})
}

fn lookup() -> Value {
    json!({"type":"function","name":"lookup","description":"scoped","parameters":{"type":"object"},"strict":false})
}

fn patch() -> Value {
    json!({"type":"custom","name":"apply_patch","description":"Patch."})
}

fn stream(history: &Chat) -> ChatStream {
    history
        .prepare(&body(), &[lookup()], "host", false, None)
        .unwrap()
        .1
}

fn chunk(delta: Value, finish: &str) -> Value {
    let reason = (!finish.is_empty()).then_some(finish);
    json!({"model":"reported","choices":[{"index":0,"delta":delta,"finish_reason":reason}]})
}

fn call(index: usize, id: &str, name: &str, args: &str) -> Value {
    json!({"index":index,"id":id,"type":"function","function":{"name":name,"arguments":args}})
}

#[test]
fn rebuilds_payload_from_approved_fields() -> Result<()> {
    let request = json!({
        "model":"fixture","stream":true,"max_output_tokens":1500,"instructions":"system",
        "input":[
            {"role":"developer","content":"rules"},
            {"type":"configuration_update"}, {"type":"reasoning","text":"hidden"},
            {"role":"assistant","content":[{"type":"output_text","text":"past"}]},
            {"role":"user","content":[{"type":"input_text","text":"请查询"},{"type":"text","text":"now"}]}
        ],
        "reasoning":{"effort":"none"},"metadata":{"private":true},
        "tool_choice":{"type":"function","name":"lookup"},"parallel_tool_calls":false,
        "tools":[{"type":"function","name":"shell"}]
    });
    let (payload, _) =
        Chat::default().prepare(&request, &[lookup()], "host", false, Some("max"))?;
    assert_eq!(
        payload,
        json!({
            "model":"fixture","stream":true,"stream_options":{"include_usage":true},
            "max_tokens":1500,"reasoning_effort":"max",
            "messages":[
                {"role":"system","content":"system"}, {"role":"system","content":"rules"},
                {"role":"assistant","content":"past"}, {"role":"user","content":"请查询\nnow"}
            ],
            "tools":[{"type":"function","function":{"name":"lookup","description":"scoped","parameters":{"type":"object"}}}],
            "tool_choice":{"type":"function","function":{"name":"lookup"}},"parallel_tool_calls":false
        })
    );
    Ok(())
}

#[test]
fn selects_budget_field_and_avoids_duplicate_system_instructions() -> Result<()> {
    for (model, official, modern) in [
        ("gpt-4o", true, true),
        ("gpt-4o", false, false),
        ("GPT-5-mini", false, true),
        ("OpenAI/o3-mini", false, true),
        ("other/o3", false, false),
    ] {
        let mut request = body();
        request["model"] = model.into();
        request["input"] = json!([{"role":"developer","content":"provided"}]);
        let (payload, _) =
            Chat::default().prepare(&request, &[], "host", official, Some("none"))?;
        assert_eq!(
            payload["messages"],
            json!([{"role":"system","content":"provided"}])
        );
        assert_eq!(payload["max_completion_tokens"] == 1500, modern);
        assert_eq!(payload["max_tokens"] == 1500, !modern);
        assert_eq!(payload["reasoning_effort"], "none");
        assert!(payload.get("tools").is_none());
    }
    Ok(())
}

#[test]
fn streams_text_in_order_then_accounts_for_trailing_usage() -> Result<()> {
    let mut route = Chat::default();
    let mut s = stream(&route);
    let mut all = s.feed(chunk(
        json!({"role":"assistant","reasoning_content":"private"}),
        "",
    ))?;
    assert_eq!(all.len(), 1);
    all.extend(s.feed(chunk(json!({"content":"结果🐋"}), ""))?);
    assert_eq!(all[3]["delta"], "结果🐋");
    all.extend(s.feed(chunk(json!({"content":"完"}), "stop"))?);
    assert!(
        s.feed(json!({"model":"later", "choices":[], "usage":{
            "prompt_tokens":10,"completion_tokens":4,"prompt_tokens_details":{"cached_tokens":3}
        }}))?
        .is_empty()
    );
    all.extend(s.end(false, &mut route)?);
    assert!(!json!(all).to_string().contains("private"));
    let kinds = [
        "created",
        "output_item.added",
        "content_part.added",
        "output_text.delta",
        "output_text.delta",
        "output_text.done",
        "content_part.done",
        "output_item.done",
        "completed",
    ];
    assert_eq!(all.len(), kinds.len());
    for (i, kind) in kinds.iter().enumerate() {
        assert_eq!(all[i]["sequence_number"], i);
        assert_eq!(all[i]["type"], format!("response.{kind}"));
    }
    assert_eq!(all[1]["item"]["id"], all[4]["item_id"]);
    let final_response = &all[8]["response"];
    assert_eq!(final_response["id"], all[0]["response"]["id"]);
    assert_eq!(final_response["model"], "reported");
    assert_eq!(
        final_response["output"][0]["content"][0]["text"],
        "结果🐋完"
    );
    assert_eq!(
        final_response["usage"],
        json!({
            "input_tokens":10,"output_tokens":4,"total_tokens":14,"input_tokens_details":{"cached_tokens":3}
        })
    );
    assert!(s.end(true, &mut route).is_err());
    Ok(())
}

#[test]
fn replays_parallel_tool_history_in_both_request_styles() -> Result<()> {
    let mut route = Chat::default();
    let mut s = stream(&route);
    s.feed(chunk(json!({"reasoning_content":"private"}), ""))?;
    let first = call(0, "call_1", "look", r#"{"x":"#);
    let second = call(1, "functions.lookup:2", "lookup", "{}");
    assert!(s.feed(chunk(json!({"tool_calls":[first]}), ""))?.is_empty());
    let delta =
        json!({"tool_calls":[second,{"index":0,"function":{"name":"up","arguments":"1}"}}]});
    assert!(s.feed(chunk(delta, "tool_calls"))?.is_empty());
    let events = s.end(true, &mut route)?;
    assert!(!json!(events).to_string().contains("private"));
    assert_eq!(events[0]["item"]["arguments"], "");
    assert_eq!(events[1]["type"], "response.function_call_arguments.delta");
    assert_eq!(events[1]["delta"], r#"{"x":1}"#);
    assert_eq!(events[2]["arguments"], events[1]["delta"]);
    let response = &events[8]["response"];
    let output = &response["output"];
    assert_eq!(output[0]["call_id"], "call_1");
    let worker_id = output[1]["call_id"].as_str().unwrap();
    assert!(worker_id.starts_with("call_") && worker_id.len() <= 64);
    let result = |id| json!({"type":"function_call_output","call_id":id,"output":"result"});
    for incremental in [false, true] {
        let mut request = body();
        let mut input = vec![];
        if incremental {
            request["previous_response_id"] = response["id"].clone();
        } else {
            input.push(json!({"role":"user","content":"请查询"}));
            input.extend_from_slice(output.as_array().unwrap());
        }
        input.extend([result("call_1"), result(worker_id)]);
        request["input"] = Value::Array(input);
        let (next, _) = route.prepare(&request, &[lookup()], "host", false, None)?;
        assert_eq!(
            next["messages"],
            json!([
                {"role":"system","content":"host"}, {"role":"user","content":"请查询"},
                {"role":"assistant","content":null,"reasoning_content":"private","tool_calls":[
                    {"id":"call_1","type":"function","function":{"name":"lookup","arguments":r#"{"x":1}"#}},
                    {"id":"functions.lookup:2","type":"function","function":{"name":"lookup","arguments":"{}"}}
                ]},
                {"role":"tool","tool_call_id":"call_1","content":"result"},
                {"role":"tool","tool_call_id":"functions.lookup:2","content":"result"}
            ])
        );
    }
    Ok(())
}

#[test]
fn converts_patch_and_preserves_assistant_text_when_replayed() -> Result<()> {
    let mut route = Chat::default();
    let (request, mut s) = route.prepare(&body(), &[patch()], "", false, None)?;
    assert_eq!(
        request["tools"][0]["function"]["parameters"]["required"],
        json!(["input"])
    );
    let patch_call = call(0, "call_", "apply_patch", r#"{"input":"patch"}"#);
    s.feed(chunk(
        json!({"content":"plan","tool_calls":[patch_call]}),
        "tool_calls",
    ))?;
    let events = s.end(false, &mut route)?;
    assert_eq!(events[3]["output_index"], 1);
    assert_eq!(events[4]["type"], "response.custom_tool_call_input.delta");
    assert_eq!(events[5]["input"], "patch");
    let mut request = body();
    request["input"] = events[7]["response"]["output"].clone();
    assert_eq!(request["input"][1]["type"], "custom_tool_call");
    assert_ne!(request["input"][1]["call_id"], "call_");
    let (replay, _) = route.prepare(&request, &[patch()], "", false, None)?;
    assert_eq!(replay["messages"][0]["content"], "plan");
    assert_eq!(replay["messages"][0]["tool_calls"][0]["id"], "call_");
    assert_eq!(
        replay["messages"][0]["tool_calls"][0]["function"]["arguments"],
        r#"{"input":"patch"}"#
    );
    Ok(())
}

#[test]
fn incomplete_outputs_do_not_run_tools_or_replace_history() -> Result<()> {
    let mut route = Chat::default();
    let mut s = stream(&route);
    s.feed(chunk(json!({"content":"ok"}), ""))?;
    let id = s.end(true, &mut route)?[3]["response"]["id"].clone();
    for (finish, reason) in [
        ("length", "max_output_tokens"),
        ("content_filter", "content_filter"),
    ] {
        let mut s = stream(&route);
        let part = call(0, "broken", "lookup", "{");
        s.feed(chunk(json!({"tool_calls":[part]}), finish))?;
        s.feed(
            json!({"usage":{"prompt_tokens":4,"completion_tokens":6,"prompt_cache_hit_tokens":0}}),
        )?;
        let events = s.end(false, &mut route)?;
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["type"], "response.incomplete");
        let response = &events[0]["response"];
        assert_eq!(response["output"], json!([]));
        assert_eq!(response["incomplete_details"]["reason"], reason);
        assert_eq!(
            response["usage"]["input_tokens_details"]["cached_tokens"],
            0
        );
        let mut request = body();
        request["previous_response_id"] = id.clone();
        route.prepare(&request, &[], "", false, None)?;
        assert!(
            Chat::default()
                .prepare(&request, &[], "", false, None)
                .is_err()
        );
    }
    Ok(())
}

#[test]
fn gateway_streams_split_utf8_and_normalizes_the_final_receipt_once() -> Result<()> {
    use crate::gateway::{Gateway, Protocol, Route};
    let mut route = Route::new("fixture", Protocol::ChatCompletions, 500);
    route.effort = Some("high".into());
    let mut gateway = Gateway::new(route)?;
    let payload = gateway.prepare(body(), vec![lookup()], "host", false)?;
    assert_eq!(payload["max_tokens"], 500);
    assert_eq!(payload["reasoning_effort"], "high");

    let start = chunk(
        json!({"content":"查询🐋","reasoning_content":"private"}),
        "",
    );
    let data = format!("data: {start}\n\n");
    let split = data.find('🐋').unwrap() + 1;
    assert!(gateway.feed(&data.as_bytes()[..split])?.events.is_empty());
    let output = gateway.feed(&data.as_bytes()[split..])?;
    assert!(output.accepted && !output.terminal);
    assert_eq!(output.events.last().unwrap()["delta"], "查询🐋");
    assert!(!json!(output.events).to_string().contains("private"));

    let end = chunk(json!({"content":"完成"}), "stop");
    let usage = json!({"choices":[],"usage":{
        "prompt_tokens":10,"completion_tokens":4,"prompt_cache_hit_tokens":3
    }});
    let batch =
        gateway.feed(format!("data: {end}\n\ndata: {usage}\n\ndata: [DONE]\n\n").as_bytes())?;
    assert!(batch.completed && batch.terminal);
    assert_eq!(
        batch.receipt,
        json!({
            "reportedModel":"reported",
            "usage":{"inputTokens":7,"outputTokens":4,"cacheReadTokens":3,"totalTokens":14}
        })
    );
    assert!(gateway.finish().is_err());
    Ok(())
}
