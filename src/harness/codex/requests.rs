use crate::driver::Connection;
use anyhow::{Context, Result, bail};
use serde_json::{Value, json};

pub(super) async fn reverse(
    s: &Connection,
    method: &str,
    id: &Value,
    p: &Value,
    call_id: Option<&str>,
) -> Result<Value> {
    let req = format!("codex:{id}");
    match method {
        "mcpServer/elicitation/request" => super::mcp_approval::answer(s, &req, p, call_id).await,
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
