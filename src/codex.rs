use crate::{native::Native, process::Pipes, session::Session};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use tokio::task::JoinSet;

pub async fn run(s: &Session, p: Pipes) -> Result<&'static str> {
    let mut rpc = Native::new(p);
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
    s.barrier("runtime.session_bound", json!({"nativeSessionId":thread}))
        .await?;
    let r = rpc
        .request(3, "turn/start", json!({"threadId":thread,"input":input}))
        .await?;
    let turn = r["turn"]["id"]
        .as_str()
        .context("missing Codex turn id")?
        .to_owned();
    let mut steering = s.steering().lock().await.open(&turn);
    let mut requests = std::collections::HashMap::new();
    let mut next_request = 5_u64;
    let mut phases = std::collections::HashMap::new();
    s.emit("run.input_accepted", json!({"nativeTurnId":turn}))
        .await?;
    let mut pending = JoinSet::new();
    let mut buffered = std::collections::VecDeque::from(rpc.take_buffer());
    let mut plan_revision = 0;
    let mut usage_revision = 0;
    loop {
        let f = if let Some(v) = buffered.pop_front() {
            v
        } else {
            tokio::select! {
                r=pending.join_next(),if !pending.is_empty()=>{rpc.write(r.unwrap()?).await?;continue;},
                Some(cmd)=steering.recv(), if requests.len() < 16 => {
                    let id = next_request;
                    next_request += 1;
                    s.steering().lock().await.mark_sent(&cmd.id);
                    rpc.write(json!({"id":id,"method":"turn/steer","params":{"threadId":thread,"expectedTurnId":turn,"clientUserMessageId":cmd.id,"input":[{"type":"text","text":cmd.text,"text_elements":[]}]}})).await?;
                    requests.insert(id,cmd.id);
                    continue;
                },
                v=rpc.recv()=>v?,
            }
        };
        let method = f["method"].as_str().unwrap_or("");
        if method.is_empty() {
            if let Some(id) = f["id"].as_u64().and_then(|id| requests.remove(&id)) {
                let state = if f.get("error").is_some() {
                    "rejected"
                } else if f["result"]["turnId"] == turn {
                    "accepted"
                } else {
                    "unconfirmed"
                };
                let receipt = s.steering().lock().await.resolve(&id, state);
                if let Some(data) = receipt {
                    s.emit("input.receipt", data).await?;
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
            pending.spawn(async move{match reverse(&session,&m,&id,&body).await{
                Ok(v)=>json!({"id":id,"result":v}),Err(_)=>json!({"id":id,"error":{"code":-32601,"message":"unsupported or denied request"}})
            }});
            continue;
        }
        if data["threadId"] != thread || (data["turnId"] != turn && data["turn"]["id"] != turn) {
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
                if v["type"] == "agentMessage"
                    && let Some(id) = v["id"].as_str()
                {
                    if method == "item/completed" {
                        phases.remove(id);
                    } else if let Some(phase) = message_phase(v) {
                        phases.insert(id.to_owned(), phase.to_owned());
                    }
                }
                item(s, v, method == "item/completed").await?
            }
            "turn/diff/updated" if s.enabled("file-diffs") => {
                if let Some(diff) = data["diff"].as_str() {
                    crate::workspace::turn_patch(s, &turn, diff).await?;
                }
            }
            "item/commandExecution/outputDelta" if s.enabled("terminal-output") => {
                if let (Some(id), Some(delta)) = (data["itemId"].as_str(), data["delta"].as_str()) {
                    crate::workspace::terminal(s, id, delta, "delta").await?;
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
                plan_revision += 1;
                let steps=data["plan"].as_array().into_iter().flatten().enumerate().map(|(i,v)|json!({"id":format!("step-{i}"),"label":v["step"],"status":match v["status"].as_str(){Some("completed")=>"succeeded",Some("inProgress")=>"running",_=>"pending"}})).collect::<Vec<_>>();
                s.emit("activity.snapshot",json!({"activityId":"turn-plan","revision":plan_revision,"kind":"plan","title":"Plan","status":"running","steps":steps})).await?;
            }
            "turn/completed" => {
                return match data["turn"]["status"].as_str() {
                    Some("completed") => Ok("succeeded"),
                    Some("interrupted") => Ok("interrupted"),
                    Some("failed") => bail!("Codex reported a failed turn"),
                    _ => bail!("unknown Codex outcome"),
                };
            }
            _ => {}
        }
    }
}
fn message_phase(v: &Value) -> Option<&str> {
    v["phase"]
        .as_str()
        .filter(|p| matches!(*p, "commentary" | "final_answer"))
}
async fn item(s: &Session, v: &Value, ended: bool) -> Result<()> {
    let id = &v["id"];
    let typ = v["type"].as_str().unwrap_or("");
    if ended && let Some(call) = id.as_str() {
        if typ == "fileChange" && s.enabled("file-diffs") {
            for (i, change) in v["changes"].as_array().into_iter().flatten().enumerate() {
                if let Some(diff) = change["diff"].as_str() {
                    crate::workspace::patch(s, call, i, change["path"].as_str(), diff).await?;
                }
            }
        }
        if typ == "commandExecution"
            && s.enabled("terminal-output")
            && let Some(output) = v["aggregatedOutput"].as_str()
        {
            crate::workspace::terminal(s, call, output, "snapshot").await?;
        }
    }
    if typ == "agentMessage" && ended {
        let mut body = json!({"messageId":id,"role":"assistant","text":v["text"]});
        if let Some(phase) = message_phase(v) {
            body["phase"] = json!(phase);
        }
        s.emit("message.completed", body).await?;
    } else if typ == "collabAgentToolCall" {
        for (child, state) in v["agentsStates"].as_object().into_iter().flatten() {
            let (phase, status) = match state["status"].as_str() {
                Some("pendingInit") => ("started", "pending"),
                Some("running") => ("updated", "running"),
                Some("completed") => ("ended", "succeeded"),
                Some("errored") => ("ended", "failed"),
                Some("interrupted") => ("ended", "interrupted"),
                Some("shutdown") => ("ended", "closed"),
                _ => ("updated", "unknown"),
            };
            s.emit(
                "delegation.observed",
                json!({"nativeChildId":child,"phase":phase,"status":status}),
            )
            .await?;
        }
    } else if typ == "reasoning" && ended {
        let item = id.as_str().context("missing reasoning item ID")?;
        for (index, text) in v["summary"].as_array().into_iter().flatten().enumerate() {
            if let Some(text) = text.as_str() {
                s.emit("reasoning.completed",json!({"messageId":format!("{item}:{index}"),"text":text,"visibility":"public-summary"})).await?;
            }
        }
    } else if [
        "commandExecution",
        "mcpToolCall",
        "dynamicToolCall",
        "fileChange",
        "webSearch",
    ]
    .contains(&typ)
    {
        let name = v["tool"].as_str().unwrap_or(typ);
        if ended {
            let status = match v["status"].as_str() {
                Some("completed") => "succeeded",
                Some("failed") => "failed",
                Some("declined") => "denied",
                None if typ == "webSearch" && v["results"].is_array() => "succeeded",
                _ => "unknown",
            };
            let search_summary;
            let output = if typ == "webSearch" {
                search_summary = v["results"]
                    .as_array()
                    .map(|results| json!({"resultCount": results.len()}));
                search_summary.as_ref()
            } else {
                v.get("result")
                    .or(v.get("aggregatedOutput"))
                    .or(v.get("contentItems"))
                    .or(v.get("changes"))
            };
            s.emit(
                "tool.completed",
                json!({"callId":id,"name":name,"status":status,"output":output}),
            )
            .await?;
        } else {
            let input = if typ == "webSearch" {
                v.get("query")
            } else {
                v.get("arguments").or(v.get("command")).or(v.get("changes"))
            };
            let data = json!({"callId":id,"name":name,"input":input});
            s.emit("tool.started", data).await?;
        }
    }
    Ok(())
}
async fn reverse(s: &Session, method: &str, id: &Value, p: &Value) -> Result<Value> {
    let req = format!("codex:{id}");
    match method {
        "item/tool/call" => {
            let call = p["callId"].as_str().context("callId")?;
            let tool = p["tool"].as_str().context("tool")?;
            let r = s.invoke(call, tool, p["arguments"].clone()).await?;
            Ok(
                json!({"success":r["status"]=="succeeded","contentItems":[{"type":"inputText","text":r.to_string()}]}),
            )
        }
        "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
            if !s.enabled("approval") {
                return Ok(json!({"decision":"decline"}));
            }
            let summary = p["command"]
                .as_str()
                .or(p["reason"].as_str())
                .unwrap_or("Approve this workspace change?");
            let answer=s.ask("approval",json!({"requestId":req,"callId":p["itemId"],"title":summary,"options":[{"id":"accept","label":"Allow once","effect":"allow","scope":"once"},{"id":"decline","label":"Deny","effect":"deny","scope":"once"}]})).await?;
            Ok(json!({"decision":answer["optionId"]}))
        }
        "item/tool/requestUserInput" => {
            let questions = p["questions"]
                .as_array()
                .context("questions")?
                .iter()
                .map(|q| {
                    let mut value =
                        json!({"id":q["id"],"prompt":q["question"],"kind":"text","required":true});
                    if let Some(opts) = q["options"]
                        .as_array()
                        .filter(|opts| !opts.is_empty() && q["isOther"] != true)
                    {
                        value["kind"] = json!("single");
                        value["options"] = json!(
                            opts.iter()
                                .map(|o| json!({"id":o["label"],"label":o["label"]}))
                                .collect::<Vec<_>>()
                        );
                    }
                    value
                })
                .collect::<Vec<_>>();
            let result = s
                .ask(
                    "interaction",
                    json!({"requestId":req,"title":"Input requested","questions":questions}),
                )
                .await?;
            let answers = result["answers"]
                .as_object()
                .context("answers")?
                .iter()
                .map(|(id, v)| {
                    (
                        id.clone(),
                        json!({"answers":if v.is_array(){v.clone()}else{json!([v])}}),
                    )
                })
                .collect::<serde_json::Map<_, _>>();
            Ok(json!({"answers":answers}))
        }
        _ => bail!("unsupported native request"),
    }
}
