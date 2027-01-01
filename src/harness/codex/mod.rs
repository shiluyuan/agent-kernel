mod events;
mod mcp_approval;
mod pool;
mod requests;
pub(crate) use pool::serve;

use crate::{driver::Connection, native::Native};
use anyhow::{Context, Result, bail, ensure};
use events::{item, message_phase};
use requests::reverse;
use serde_json::{Value, json};
use tokio::task::JoinSet;
use tokio::time::{Duration, Instant, sleep_until};

pub(crate) async fn run(s: &Connection, mut rpc: Native) -> Result<&'static str> {
    rpc.request(1,"initialize",json!({"clientInfo":{"name":"agent-kernel","version":env!("CARGO_PKG_VERSION")},"capabilities":{"experimentalApi":true}})).await?;
    rpc.write(json!({"method":"initialized","params":{}}))
        .await?;
    let c = s.launch();
    let spec = &c.spec;
    let mut options = json!({"cwd":c.dir,"sandbox":c.policy.codex_sandbox,"approvalPolicy":if s.enabled("approval"){"on-request"}else{"never"}});
    options["config"] = json!({"mcp_servers":c.mcp()?});
    let mut input = Vec::new();
    if !spec.input.is_empty() {
        input.push(json!({"type":"text","text":spec.input,"text_elements":[]}));
    }
    for attachment in &spec.attachments {
        let block = attachment.block();
        if let Some((mime, data)) = attachment.image() {
            input.push(json!({"type":"image","url":format!("data:{mime};base64,{data}")}));
        } else {
            input.push(json!({"type":"text","text":block["text"],"text_elements":[]}));
        }
    }
    if !c.skills.is_empty() {
        let mut roots = std::collections::BTreeSet::new();
        for (name, path) in &c.skills {
            let root = path.parent().context("invalid skill directory")?;
            ensure!(root.parent().is_some(), "invalid skill root");
            roots.insert(root);
            input.push(json!({"type":"skill","name":name,"path":path}));
        }
        options["config"]["features"] = json!({"skill_mcp_dependency_install":false});
        rpc.request(4, "skills/extraRoots/set", json!({"extraRoots":roots}))
            .await?;
    }
    if let Some(model) = &spec.model {
        options["model"] = json!(model);
    }
    if let Some(prompt) = &spec.system_prompt {
        options["developerInstructions"] = json!(prompt);
    }
    let resume = spec.native_session_id.as_ref();
    if let Some(id) = resume {
        options["threadId"] = json!(id);
        // Codex owns the history. Returning all prior turns to our bounded
        // RPC reader can overflow a frame before the new turn even starts.
        options["excludeTurns"] = json!(true);
    } else {
        let tools=spec.tools.iter().filter(|t|t.transport=="callback").map(|t|{let k=&c.policy.tools[&t.name];json!({"type":"function","name":t.name,"description":k.description,"inputSchema":k.input_schema})}).collect::<Vec<_>>();
        if !tools.is_empty() {
            options["dynamicTools"] = json!(tools);
        }
    }
    let result = rpc
        .request(
            2,
            if resume.is_some() {
                "thread/resume"
            } else {
                "thread/start"
            },
            options,
        )
        .await?;
    let thread = result["thread"]["id"]
        .as_str()
        .context("missing Codex thread id")?
        .to_owned();
    ensure!(
        resume.is_none_or(|id| id == &thread),
        "native session identity drift"
    );
    rpc.bind(&thread)?;
    s.bind(&thread).await?;
    let mut turn_options = json!({"threadId":thread,"input":input});
    if let Some(effort) = &spec.reasoning_effort {
        // Codex app-server calls the normalized thinking budget `effort`.
        turn_options["effort"] = json!(effort);
    }
    let r = rpc.request(3, "turn/start", turn_options).await?;
    let turn = r["turn"]["id"]
        .as_str()
        .context("missing Codex turn id")?
        .to_owned();
    let mut steering = s.steering().lock().await.open(&turn);
    let mut injections = s.prompt_injection().lock().await.open();
    let mut requests = std::collections::BTreeMap::<u64, (String, bool, Instant)>::new();
    let receipt_timeout = Duration::from_millis(c.policy.steer_timeout_ms.unwrap_or(15_000));
    let mut next_request = 5_u64;
    let mut calls = mcp_approval::PendingCalls::default();
    let mut phases = std::collections::HashMap::new();
    s.accepted(&turn).await?;
    let mut pending = JoinSet::<(Option<String>, Value)>::new();
    let mut buffered = std::collections::VecDeque::from(rpc.take_buffer());
    let mut plan = crate::plan::Plan::new("turn-plan");
    let mut usage_revision = 0;
    loop {
        let f = if let Some(v) = buffered.pop_front() {
            v
        } else {
            // Request IDs and deadlines are monotonic. A lost reply must not
            // permanently occupy one of the 16 in-flight steering slots.
            let first = requests.first_key_value().map(|(_, (_, _, at))| *at);
            tokio::select! {
                _ = sleep_until(first.unwrap_or_else(Instant::now)), if first.is_some() => {
                    let (_, (client_id, injection, _)) = requests
                        .pop_first()
                        .context("missing input receipt")?;
                    let receipt = if injection {
                        s.prompt_injection().lock().await.resolve(&client_id, "unconfirmed")
                    } else {
                        s.steering().lock().await.resolve(&client_id, "unconfirmed")
                    };
                    if let Some(data) = receipt {
                        s.emit(
                            if injection {
                                "prompt.injection"
                            } else {
                                "input.receipt"
                            },
                            data,
                        )
                        .await?;
                    }
                    continue;
                },
                r = pending.join_next(), if !pending.is_empty() => {
                    let (call, mut reply) = r.unwrap()?;
                    if let Some(id) = call {
                        calls.revalidate(&id, &mut reply, s.cancelling());
                    }
                    rpc.write(reply).await?;
                    continue;
                },
                Some(cmd)=steering.recv(), if requests.len() < 16 => {
                    let id = next_request;
                    next_request += 1;
                    s.steering().lock().await.mark_sent(&cmd.id);
                    rpc.write(json!({"id":id,"method":"turn/steer","params":{"threadId":thread,"expectedTurnId":turn,"clientUserMessageId":cmd.id,"input":[{"type":"text","text":cmd.text,"text_elements":[]}]}})).await?;
                    requests.insert(id, (cmd.id, false, Instant::now() + receipt_timeout));
                    continue;
                },
                Some(cmd)=injections.recv(), if requests.len() < 16 => {
                    let id = next_request;
                    next_request += 1;
                    if !s.prompt_injection().lock().await.mark_sent(&cmd.id) { continue; }
                    rpc.write(json!({"id":id,"method":"turn/steer","params":{"threadId":thread,"expectedTurnId":turn,"clientUserMessageId":cmd.id,"input":[{"type":"text","text":cmd.text,"text_elements":[]}]}})).await?;
                    requests.insert(id, (cmd.id, true, Instant::now() + receipt_timeout));
                    continue;
                },
                v=rpc.recv()=>v?,
            }
        };
        let method = f["method"].as_str().unwrap_or("");
        if method.is_empty() {
            if let Some((_, (client_id, injection, _))) =
                f["id"].as_u64().and_then(|id| requests.remove_entry(&id))
            {
                let state = if f.get("error").is_some() {
                    "rejected"
                } else if f["result"]["turnId"] == turn {
                    "accepted"
                } else {
                    "unconfirmed"
                };
                let receipt = if injection {
                    s.prompt_injection().lock().await.resolve(&client_id, state)
                } else {
                    s.steering().lock().await.resolve(&client_id, state)
                };
                if let Some(data) = receipt {
                    s.emit(
                        if injection {
                            "prompt.injection"
                        } else {
                            "input.receipt"
                        },
                        data,
                    )
                    .await?;
                }
            }
            continue;
        }
        let data = &f["params"];
        if f.get("id").is_some() && !method.is_empty() {
            ensure!(pending.len() < 64, "too many native requests");
            let (session, id, body, m) =
                (s.clone(), f["id"].clone(), data.clone(), method.to_owned());
            if data["threadId"] != thread || data["turnId"] != turn {
                rpc.write(
                    json!({"id":id,"error":{"code":-32602,"message":"wrong native execution"}}),
                )
                .await?;
                continue;
            }
            let call_id = if method == "mcpServer/elicitation/request" {
                calls.take(data)
            } else {
                None
            };
            pending.spawn(async move {
                let reply = match reverse(&session, &m, &id, &body, call_id.as_deref()).await {
                    Ok(v) => json!({"id":id,"result":v}),
                    Err(_) => json!({"id":id,"error":{"code":-32601,"message":"unsupported or denied request"}}),
                };
                (call_id, reply)
            });
            continue;
        }
        if !owns_notice(data, &thread, &turn) {
            continue;
        }
        match method {
            "thread/tokenUsage/updated" => {
                let source = &data["tokenUsage"]["total"];
                let mut counts = serde_json::Map::new();
                for (native, key) in [
                    ("inputTokens", "input"),
                    ("outputTokens", "output"),
                    ("cachedInputTokens", "cacheRead"),
                    ("cacheWriteInputTokens", "cacheWrite"),
                    ("reasoningOutputTokens", "reasoning"),
                ] {
                    if let Some(n) = source[native].as_u64() {
                        counts.insert(key.into(), json!(n.to_string()));
                    }
                }
                if !counts.is_empty() {
                    usage_revision += 1;
                    s.emit("usage.observed",json!({"observationId":format!("thread-usage-{turn}"),"revision":usage_revision,"scope":"session","mode":"cumulative","counts":counts})).await?;
                }
            }
            "item/reasoning/summaryTextDelta" => {
                if let (Some(item), Some(index), Some(text)) = (
                    data["itemId"].as_str(),
                    data.get("summaryIndex").map_or(Some(0), Value::as_u64),
                    data["delta"].as_str(),
                ) {
                    s.emit("reasoning.delta",json!({"messageId":format!("{item}:{index}"),"text":text,"visibility":"public-summary"})).await?;
                }
            }
            "item/agentMessage/delta" => {
                let mut body =
                    json!({"messageId":data["itemId"],"role":"assistant","text":data["delta"]});
                if let Some(phase) = data["itemId"].as_str().and_then(|id| phases.get(id)) {
                    body["phase"] = json!(phase);
                }
                s.emit("message.delta", body).await?;
            }
            "item/started" | "item/completed" => {
                let v = &data["item"];
                let ended = method == "item/completed";
                calls.observe(v, ended)?;
                let mut phase = message_phase(v);
                if v["type"] == "agentMessage"
                    && let Some(id) = v["id"].as_str()
                {
                    if ended {
                        phase = phase.or(phases.remove(id));
                    } else if let Some(phase) = phase {
                        ensure!(
                            id.len() <= 2048 && phases.len() < 4096,
                            "Codex item overflow"
                        );
                        phases.insert(id.to_owned(), phase);
                    }
                }
                item(s, v, ended, phase).await?
            }
            "turn/diff/updated" if s.enabled("file-diffs") => {
                if let Some(diff) = data["diff"].as_str() {
                    s.turn_patch(&turn, diff).await?;
                }
            }
            "item/commandExecution/outputDelta" if s.enabled("terminal-output") => {
                if let (Some(id), Some(delta)) = (data["itemId"].as_str(), data["delta"].as_str()) {
                    s.terminal(id, delta, "delta").await?;
                }
            }
            "item/mcpToolCall/progress" => {
                s.emit(
                    "tool.progress",
                    json!({"callId":data["itemId"],"message":data["message"]}),
                )
                .await?;
            }
            "turn/plan/updated" => {
                s.update_plan(&mut plan, &data["plan"]).await?;
            }
            "turn/completed" => {
                let outcome = match data["turn"]["status"].as_str() {
                    Some("completed") => "succeeded",
                    Some("interrupted") => "interrupted",
                    Some("failed") => "failed",
                    _ => bail!("unknown Codex outcome"),
                };
                s.finish_plan(plan, outcome).await?;
                return if outcome == "failed" {
                    bail!("Codex reported a failed turn")
                } else {
                    Ok(outcome)
                };
            }
            _ => {}
        }
    }
}

// Some app-server versions send only the nested ID. If both are
// supplied, a conflicting identity must not complete another turn.
fn owns_notice(data: &Value, thread: &str, turn: &str) -> bool {
    let direct = data.get("turnId");
    let nested = data["turn"].get("id");
    data["threadId"] == thread
        && (direct.is_some() || nested.is_some())
        && direct.is_none_or(|v| v == turn)
        && nested.is_none_or(|v| v == turn)
}

#[cfg(test)]
#[test]
fn late_or_conflicting_completion_cannot_close_the_current_turn() {
    let current = |v: Value| owns_notice(&v, "thread", "current");
    assert!(current(
        json!({"threadId":"thread","turn":{"id":"current"}})
    ));
    assert!(current(json!({"threadId":"thread","turnId":"current"})));
    assert!(!current(json!({"threadId":"thread","turn":{"id":"prior"}})));
    assert!(!current(
        json!({"threadId":"thread","turn":{"id":"prior"},"turnId":"current"})
    ));
    assert!(!current(
        json!({"threadId":"other","turn":{"id":"current"}})
    ));
}
