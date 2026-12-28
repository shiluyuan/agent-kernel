use super::Session;
use crate::{config::Launch, wire};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{OnceLock, atomic::Ordering},
};
use tokio::sync::oneshot;
use tokio::time::{Duration, timeout};

pub(super) struct Pending {
    kind: String,
    data: Value,
    tx: oneshot::Sender<Value>,
}

// Freeze the callback allow-list from this execution's resolved bindings.
// Only these names get slots. Requests cannot add names, and a new launch
// (including a new extension revision) never inherits a compiled schema.
pub(super) type CallbackTools =
    HashMap<String, OnceLock<Result<Box<jsonschema::Validator>, String>>>;

pub(super) fn callback_tools(launch: &Launch) -> CallbackTools {
    let direct = launch
        .spec
        .tools
        .iter()
        .filter(|t| t.transport == "callback")
        .map(|t| &t.name);
    let relayed = launch.relay.iter().flat_map(|r| &r.tools);
    direct
        .chain(relayed)
        .map(|name| (name.clone(), OnceLock::new()))
        .collect()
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
        let req = all.remove(id).context("request_expired")?;
        let _ = req.tx.send(value);
        ops.insert(key.into(), signature);
        Ok(())
    }
    fn tool_validator(&self, name: &str) -> Result<&jsonschema::Validator> {
        ensure!(!self.cancelling(), "tool not authorized");
        let slot = self
            .0
            .callback_tools
            .get(name)
            .context("tool not authorized")?;
        slot.get_or_init(|| {
            let definition = &self.launch().policy.tools[name];
            jsonschema::validator_for(&definition.input_schema)
                .map(Box::new)
                .map_err(|error| error.to_string())
        })
        .as_deref()
        .map_err(|message| anyhow::Error::msg(message.clone()))
    }
    pub async fn invoke(&self, call: &str, name: &str, input: Value) -> Result<Value> {
        ensure!(
            self.tool_validator(name)?.is_valid(&input),
            "tool input schema mismatch"
        );
        let cfg = self.launch();
        let id = format!("k:{}", self.0.next.fetch_add(1, Ordering::Relaxed));
        let (tx, rx) = oneshot::channel();
        {
            let mut p = self.0.pending.lock().await;
            ensure!(
                p.len() < 64 && !p.contains_key(&id),
                "callback capacity or identity conflict"
            );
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
        let sent = self.send(json!({"jsonrpc":"2.0","method":"host.tool.invoke","id":id,"params":{"executionId":s.execution_id,"epoch":s.epoch,"operationId":serde_json::to_string(&(&s.execution_id,&s.epoch,call))?,"callId":call,"tool":name,"input":input}})).await;
        if let Err(error) = sent {
            self.0.pending.lock().await.remove(&id);
            return Err(error);
        }
        let Some(ms) = cfg.policy.tool_timeout_ms else {
            return rx.await.context("tool callback closed");
        };
        let mut rx = rx;
        match timeout(Duration::from_millis(ms), &mut rx).await {
            Ok(reply) => reply.context("tool callback closed"),
            Err(_) => {
                // Both paths retire the same slot under the pending lock. If the
                // reply won the race its value has already been sent to rx.
                if self.0.pending.lock().await.remove(&id).is_none() {
                    return rx.await.context("tool callback closed");
                }
                Ok(json!({"status":"unknown","error":"host tool deadline exceeded"}))
            }
        }
    }
    pub async fn tool_response(&self, id: &str, v: Value) -> Result<()> {
        let mut all = self.0.pending.lock().await;
        ensure!(
            all.get(id).is_some_and(|p| p.kind == "callback"),
            "unknown callback"
        );
        let tx = all.remove(id).context("unknown callback")?.tx;
        if !wire::result("host.tool.invoke", &v) {
            // A malformed reply is ambiguous. Retire this operation even
            // when the policy has no separate callback deadline.
            let _ = tx.send(json!({"status":"unknown","error":"invalid tool response"}));
            bail!("invalid tool response");
        }
        let _ = tx.send(v);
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
                json!({"requestId":id,"reason":"dismissed"}),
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
                Some("multiple") => v.as_array().is_some_and(|xs| {
                    let mut distinct = std::collections::HashSet::new();
                    (!required || !xs.is_empty())
                        && xs
                            .iter()
                            .all(|x| valid(x) && x.as_str().is_some_and(|id| distinct.insert(id)))
                }),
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

#[test]
fn multiple_answers_must_be_distinct_offered_options() {
    let qs =
        json!([{"id":"q","kind":"multiple","required":true,"options":[{"id":"a"},{"id":"b"}]}]);
    for invalid in [json!([]), json!(["a", "a"]), json!(["a", "c"])] {
        assert!(validate_answers(&qs, &json!({"q":invalid})).is_err());
    }
    assert!(validate_answers(&qs, &json!({"q":["b","a"]})).is_ok());
}

#[cfg(test)]
mod tool_tests {
    use super::*;
    use crate::session::fixtures::test_session;

    #[tokio::test]
    async fn callbacks_reuse_compilation_but_check_each_call() {
        let (mut config, base, mut rx) = test_session(1);
        let policy = config.policies.get_mut("p").unwrap();
        policy.tool_timeout_ms = Some(5000);
        policy
            .capabilities
            .extend(["callback-tools".into(), "mcp".into()]);
        policy.tools = serde_json::from_value(json!({
            "lookup":{"description":"lookup","inputSchema":{"type":"object","required":["id"]}},
            "unused":{"description":"unused","inputSchema":true},
            "broken":{"description":"broken","inputSchema":{"type":"invalid"}},
            "external":{"description":"external","inputSchema":true,"mcpServer":"server"}
        }))
        .unwrap();
        policy.mcp_servers.insert(
            "server".into(),
            json!({"type":"stdio","command":"/bin/true"}),
        );
        let mut spec = base.launch().spec.clone();
        spec.tools = serde_json::from_value(json!([
            {"name":"lookup","transport":"callback"},
            {"name":"broken","transport":"callback"},
            {"name":"external","transport":"mcp"}
        ]))
        .unwrap();
        let session = Session::new(config.prepare(spec).unwrap(), base.0.out.clone());
        assert!(session.0.callback_tools["lookup"].get().is_none());
        let invocation = session.invoke("a", "lookup", json!({"id":1}));
        tokio::pin!(invocation);
        let request = tokio::select! {
            result = &mut invocation => panic!("missing callback: {result:?}"),
            request = rx.recv() => request.unwrap().json(),
        };
        assert_eq!(request["params"]["input"], json!({"id":1}));
        session
            .tool_response(
                request["id"].as_str().unwrap(),
                json!({"status":"succeeded"}),
            )
            .await
            .unwrap();
        assert_eq!(invocation.await.unwrap()["status"], "succeeded");
        let validator = session.0.callback_tools["lookup"]
            .get()
            .unwrap()
            .as_deref()
            .unwrap();
        let peer = session.clone();
        assert!(std::ptr::eq(
            validator,
            peer.tool_validator("lookup").unwrap()
        ));
        let error = peer.invoke("b", "lookup", json!({})).await.unwrap_err();
        assert_eq!(error.to_string(), "tool input schema mismatch");
        for name in ["unused", "external", "unknown"] {
            assert_eq!(
                peer.tool_validator(name).unwrap_err().to_string(),
                "tool not authorized"
            );
        }
        assert_eq!(session.0.callback_tools.len(), 2);
        assert!(session.0.callback_tools["broken"].get().is_none());
        assert!(session.tool_validator("broken").is_err());
        assert!(session.0.callback_tools["broken"].get().unwrap().is_err());
        session.cancel();
        assert_eq!(
            peer.tool_validator("lookup").unwrap_err().to_string(),
            "tool not authorized"
        );
        assert!(rx.try_recv().is_err());
        assert!(session.0.pending.lock().await.is_empty());
    }

    #[test]
    fn relayed_tool_uses_schema_from_its_own_extension_revision() {
        let (_, base, _) = test_session(1);
        let make_session = |revision: u64, field: &str| {
            let mut launch = base.launch().clone();
            launch.spec.backend = "claude".into();
            launch.spec.extensions = Some(vec!["lookup".into()]);
            launch.spec.extension_revision = Some(revision);
            launch.policy.capabilities.push("callback-tools".into());
            launch.features.push("mcp".into());
            let scope = serde_json::from_value(json!({
                "revision":revision,
                "entries":{"lookup":{"enabled":true,"definition":{
                    "kind":"tool","id":"lookup","description":"lookup",
                    "inputSchema":{"type":"object","required":[field]}
                }}}
            }))
            .unwrap();
            let relayed = crate::extensions::resolve(
                scope,
                &mut launch.spec,
                &mut launch.policy,
                &launch.features,
            )
            .unwrap();
            assert_eq!(relayed, ["lookup"]);
            launch.relay = Some(crate::relay::Endpoint::new(relayed).unwrap());
            Session::new(launch, base.0.out.clone())
        };
        let first = make_session(1, "id");
        let original = first.tool_validator("lookup").unwrap();
        let second = make_session(2, "key");
        let updated = second.tool_validator("lookup").unwrap();
        assert!(original.is_valid(&json!({"id":1})));
        assert!(!updated.is_valid(&json!({"id":1})));
        assert!(updated.is_valid(&json!({"key":1})));
        assert!(!original.is_valid(&json!({"key":1})));
    }
}
