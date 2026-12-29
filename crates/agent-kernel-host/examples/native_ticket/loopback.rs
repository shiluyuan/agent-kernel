//! Deterministic local Responses peer. A real Codex app-server must perform the
//! MCP approval, dynamic callback and native history round trip on the wire.
use super::{Fixture, MODEL, ticket_input};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    time::Duration,
};

pub fn mcp() -> Result<()> {
    for line in io::stdin().lock().lines() {
        let frame: Value = serde_json::from_str(&line?)?;
        let Some(id) = frame.get("id") else { continue };
        let result = match frame["method"].as_str() {
            Some("initialize") => {
                json!({"protocolVersion":frame["params"]["protocolVersion"],"capabilities":{"tools":{}},
                "serverInfo":{"name":"review","version":"1"}})
            }
            Some("tools/list") => {
                json!({"tools":[{"name":"approve_ticket","description":"Request permission for the example ticket.",
                "inputSchema":schema()}]})
            }
            Some("tools/call")
                if frame["params"]["name"] == "approve_ticket"
                    && frame["params"]["arguments"] == ticket_input() =>
            {
                json!({"content":[{"type":"text","text":"review accepted"}]})
            }
            Some("ping") => json!({}),
            _ => {
                println!(
                    "{}",
                    json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Unknown request"}})
                );
                continue;
            }
        };
        println!("{}", json!({"jsonrpc":"2.0","id":id,"result":result}));
    }
    Ok(())
}

pub fn schema() -> Value {
    json!({"type":"object","properties":{"summary":{"type":"string"}},"required":["summary"],"additionalProperties":false})
}

fn read_request(socket: &TcpStream, token: &str) -> Result<Value> {
    socket.set_read_timeout(Some(Duration::from_secs(10)))?;
    socket.set_write_timeout(Some(Duration::from_secs(10)))?;
    let mut input = BufReader::new(socket.take(2 * 1024 * 1024));
    let mut line = String::new();
    input.read_line(&mut line)?;
    ensure!(
        line.starts_with("POST /v1/responses HTTP/"),
        "unexpected URL"
    );
    let mut authorized = false;
    let mut length = None;
    loop {
        line.clear();
        ensure!(input.read_line(&mut line)? > 0, "truncated header");
        if line.trim().is_empty() {
            break;
        }
        let (key, value) = line.split_once(':').context("malformed header")?;
        if key.eq_ignore_ascii_case("authorization") {
            authorized = value.trim() == format!("Bearer {token}")
        }
        if key.eq_ignore_ascii_case("content-length") {
            length = Some(value.trim().parse::<usize>()?)
        }
    }
    let length = length.context("no body length")?;
    ensure!(
        authorized && length < 2 * 1024 * 1024,
        "unexpected HTTP request"
    );
    let mut body = vec![0; length];
    input.read_exact(&mut body)?;
    Ok(serde_json::from_slice(&body)?)
}

fn tool_call(name: &str, call_id: &str, mcp: bool) -> Value {
    let mut item = json!({"type":"function_call","id":format!("fc_{call_id}"),"call_id":call_id,
        "name":name,"arguments":ticket_input().to_string(),"status":"completed"});
    if mcp {
        item["namespace"] = "mcp__review".into()
    }
    item
}
fn message(n: usize, text: &str) -> Value {
    json!({"id":format!("msg_{n}"),"type":"message","role":"assistant","status":"completed","phase":"final_answer",
        "content":[{"type":"output_text","text":text,"annotations":[]}]})
}

fn respond(f: &Fixture, n: usize, body: &Value) -> Result<Value> {
    ensure!(
        body["stream"] == true && body["model"] == MODEL,
        "unexpected model"
    );
    let history = body["input"].as_array().context("missing input")?;
    ensure!(
        history
            .iter()
            .any(|m| m["role"] == "user" && m["content"].to_string().contains(&f.marker)),
        "missing original session marker"
    );
    let output = |call: &str| -> Result<String> {
        let item = history
            .iter()
            .find(|m| m["type"] == "function_call_output" && m["call_id"] == call)
            .context("missing tool output")?;
        Ok(item["output"].to_string())
    };
    match n {
        1 => {
            let tools = body["tools"].as_array().context("tools")?;
            ensure!(
                tools.iter().any(|t| t["name"] == "create_ticket"),
                "missing callback"
            );
            ensure!(
                tools.iter().any(|t| t["name"] == "mcp__review"),
                "missing MCP"
            );
            Ok(tool_call("approve_ticket", "call_approval", true))
        }
        2 => {
            let allowed = output("call_approval")?.contains("review accepted");
            ensure!(allowed == (f.mode != "deny"), "unexpected approval result");
            Ok(if allowed {
                tool_call("create_ticket", "call_create", false)
            } else {
                message(n, "Denied")
            })
        }
        3 => {
            ensure!(
                f.mode == "allow" && output("call_create")?.contains("TICKET-1"),
                "missing business receipt"
            );
            Ok(message(n, "TICKET-1"))
        }
        4 => {
            ensure!(
                history
                    .iter()
                    .any(|m| m["role"] == "assistant"
                        && m["content"].to_string().contains("TICKET-1")),
                "missing prior assistant response on native resume"
            );
            ensure!(
                history
                    .iter()
                    .rev()
                    .find(|m| m["role"] == "user")
                    .is_some_and(|m| m["content"].to_string().contains("previous reference")),
                "missing follow-up"
            );
            Ok(message(n, &f.marker))
        }
        _ => bail!("unexpected extra model request"),
    }
}

fn stream(n: usize, item: Value) -> String {
    let mut response = json!({"id":format!("resp_{n}"),"object":"response","model":MODEL,"status":"in_progress","output":[]});
    let mut frames = vec![json!({"type":"response.created","response":response})];
    let mut draft = item.clone();
    draft["status"] = "in_progress".into();
    let id = &item["id"];
    if item["type"] == "function_call" {
        let args = &item["arguments"];
        draft["arguments"] = "".into();
        frames.extend([
            json!({"type":"response.output_item.added","output_index":0,"item":draft}),
            json!({"type":"response.function_call_arguments.delta","output_index":0,"item_id":id,"delta":args}),
            json!({"type":"response.function_call_arguments.done","output_index":0,"item_id":id,"arguments":args}),
        ]);
    } else {
        let part = &item["content"][0];
        draft["content"] = json!([]);
        frames.extend([
            json!({"type":"response.output_item.added","output_index":0,"item":draft}),
            json!({"type":"response.content_part.added","output_index":0,"item_id":id,"content_index":0,
                "part":{"type":"output_text","text":"","annotations":[]}}),
            json!({"type":"response.output_text.delta","output_index":0,"item_id":id,"content_index":0,"delta":part["text"]}),
            json!({"type":"response.output_text.done","output_index":0,"item_id":id,"content_index":0,"text":part["text"]}),
            json!({"type":"response.content_part.done","output_index":0,"item_id":id,"content_index":0,"part":part}),
        ]);
    }
    frames.push(json!({"type":"response.output_item.done","output_index":0,"item":item}));
    response["status"] = "completed".into();
    response["output"] = json!([item]);
    response["usage"] = json!({"input_tokens":50,"output_tokens":8,"total_tokens":58});
    frames.push(json!({"type":"response.completed","response":response}));
    let mut output = String::new();
    for (i, mut frame) in frames.into_iter().enumerate() {
        frame["sequence_number"] = i.into();
        output.push_str(&format!(
            "event: {}\ndata: {frame}\n\n",
            frame["type"].as_str().unwrap()
        ));
    }
    output
}

pub fn serve(listener: TcpListener, f: Fixture) -> Result<usize> {
    let total = if f.mode == "allow" { 4 } else { 2 };
    for n in 1..=total {
        let (mut socket, _) = listener.accept()?;
        let body = read_request(&socket, &f.token)?;
        let text = stream(n, respond(&f, n, &body)?);
        write!(
            socket,
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
            text.len()
        )?;
    }
    Ok(total)
}
