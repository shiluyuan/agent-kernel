use super::Session;
use crate::wire;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::sync::atomic::Ordering;
use tokio::sync::oneshot;

pub(super) struct Pending {
    kind: String,
    data: Value,
    tx: oneshot::Sender<Value>,
}

impl Session {
    pub async fn ask(&self, kind: &str, data: Value) -> Result<Value> {
        ensure!(
            self.enabled(kind) && !self.cancelling(),
            "interaction not permitted"
        );
        let id = data["requestId"]
            .as_str()
            .context("missing request ID")?
            .to_owned();
        let (tx, rx) = oneshot::channel();
        {
            let mut p = self.0.pending.lock().await;
            ensure!(
                p.len() < 64 && !p.contains_key(&id),
                "pending request conflict"
            );
            p.insert(
                id.clone(),
                Pending {
                    kind: kind.into(),
                    data: data.clone(),
                    tx,
                },
            );
        }
        self.emit(&format!("{kind}.requested"), data).await?;
        rx.await.context("interactive request closed")
    }
    pub async fn resolve(&self, method: &str, p: &Value) -> Result<()> {
        let key = p["clientRequestId"].as_str().context("clientRequestId")?;
        let mut ops = self.0.operations.lock().await;
        let signature = json!([method, p]);
        if let Some(prev) = ops.get(key) {
            ensure!(prev == &signature, "identity_conflict");
            return Ok(());
        }
        ensure!(!self.cancelling() && !self.closed(), "request_expired");
        let id = p["requestId"].as_str().context("requestId")?;
        let mut all = self.0.pending.lock().await;
        let req = all.get(id).context("request_expired")?;
        let (fact, value) = match method {
            "approval.resolve" => {
                ensure!(
                    req.kind == "approval"
                        && req.data["options"]
                            .as_array()
                            .is_some_and(|a| a.iter().any(|o| o["id"] == p["optionId"])),
                    "unoffered option"
                );
                (
                    "approval.resolved",
                    json!({"requestId":id,"optionId":p["optionId"]}),
                )
            }
            "interaction.answer" => {
                ensure!(req.kind == "interaction", "request kind mismatch");
                validate_answers(&req.data["questions"], &p["answers"])?;
                (
                    "interaction.answered",
                    json!({"requestId":id,"answers":p["answers"]}),
                )
            }
            _ => bail!("unknown resolution"),
        };
        ensure!(ops.len() < 8192, "operation limit");
        self.emit(fact, value.clone()).await?;
        let req = all.remove(id).unwrap();
        let _ = req.tx.send(value);
        ops.insert(key.into(), signature);
        Ok(())
    }
    pub async fn invoke(&self, call: &str, name: &str, input: Value) -> Result<Value> {
        let cfg = self.launch();
        ensure!(
            !self.cancelling()
                && (cfg
                    .spec
                    .tools
                    .iter()
                    .any(|t| t.name == name && t.transport == "callback")
                    || cfg
                        .relay
                        .as_ref()
                        .is_some_and(|r| r.tools.iter().any(|t| t == name))),
            "tool not authorized"
        );
        let definition = &cfg.policy.tools[name];
        ensure!(
            jsonschema::validator_for(&definition.input_schema)?.is_valid(&input),
            "tool input schema mismatch"
        );
        let id = format!("k:{}", self.0.next.fetch_add(1, Ordering::Relaxed));
        let (tx, rx) = oneshot::channel();
        {
            let mut p = self.0.pending.lock().await;
            ensure!(p.len() < 64, "too many callbacks");
            p.insert(
                id.clone(),
                Pending {
                    kind: "callback".into(),
                    data: Value::Null,
                    tx,
                },
            );
        }
        let s = &cfg.spec;
        self.send(json!({"jsonrpc":"2.0","method":"host.tool.invoke","id":id,"params":{"executionId":s.execution_id,"epoch":s.epoch,"operationId":serde_json::to_string(&(&s.execution_id,&s.epoch,call))?,"callId":call,"tool":name,"input":input}})).await?;
        rx.await.context("tool callback closed")
    }
    pub async fn tool_response(&self, id: &str, v: Value) -> Result<()> {
        let mut all = self.0.pending.lock().await;
        ensure!(
            all.get(id).is_some_and(|p| p.kind == "callback"),
            "unknown callback"
        );
        ensure!(
            wire::result("host.tool.invoke", &v),
            "invalid tool response"
        );
        let _ = all.remove(id).unwrap().tx.send(v);
        Ok(())
    }
    pub async fn expire_one(&self, kind: &str, id: &str) -> Result<()> {
        ensure!(
            matches!(kind, "interaction" | "approval"),
            "invalid request kind"
        );
        let mut pending = self.0.pending.lock().await;
        if pending.get(id).is_some_and(|p| p.kind == kind) {
            self.emit(
                &format!("{kind}.expired"),
                json!({"requestId":id,"reason":"native request withdrawn"}),
            )
            .await?;
            pending.remove(id);
        }
        Ok(())
    }
    pub async fn expire(&self) {
        let mut all = self.0.pending.lock().await;
        for (id, p) in all.drain() {
            if p.kind != "callback" {
                let _ = self
                    .emit(
                        &format!("{}.expired", p.kind),
                        json!({"requestId":id,"reason":"run_closed"}),
                    )
                    .await;
            }
        }
    }
}
fn validate_answers(questions: &Value, answers: &Value) -> Result<()> {
    let qs = questions.as_array().context("invalid questions")?;
    let a = answers.as_object().context("invalid answers")?;
    ensure!(
        a.keys().all(|id| qs.iter().any(|q| q["id"] == id.as_str())),
        "unknown question"
    );
    for q in qs {
        let id = q["id"].as_str().context("missing question id")?;
        let required = q["required"] == true;
        let Some(v) = a.get(id) else {
            ensure!(!required, "missing answer");
            continue;
        };
        let valid = |v: &Value| {
            q["options"]
                .as_array()
                .is_some_and(|os| os.iter().any(|o| o["id"] == *v))
        };
        ensure!(
            match q["kind"].as_str() {
                Some("single") => valid(v),
                Some("multiple") => v
                    .as_array()
                    .is_some_and(|xs| (!required || !xs.is_empty()) && xs.iter().all(valid)),
                Some("text") => v
                    .as_str()
                    .is_some_and(|s| !required || !s.trim().is_empty()),
                _ => false,
            },
            "invalid answer"
        );
    }
    Ok(())
}
