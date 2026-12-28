use super::Session;
use crate::{
    config::Launch,
    policy::contracts::{QUESTION_KINDS, answer_check},
    wire,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::sync::oneshot;
use tokio::time::{Duration, Instant, timeout_at};

pub(super) struct Pending {
    kind: String,
    data: Value,
    deadline: Option<Instant>,
    // For interactive requests either the journal publishes first, or
    // withdrawal suppresses both the request and its matching expiry.
    publication: Option<Arc<AtomicBool>>,
    tx: oneshot::Sender<Value>,
}

fn callback_expired() -> Value {
    json!({"status":"unknown","error":"host tool deadline exceeded"})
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
        let publication = Arc::new(AtomicBool::new(false));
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
                    deadline: None,
                    publication: Some(publication.clone()),
                    tx,
                },
            );
        }
        if let Err(error) = self
            .publish(&format!("{kind}.requested"), data, Some(&publication))
            .await
        {
            let mut pending = self.0.pending.lock().await;
            if pending
                .get(&id)
                .and_then(|p| p.publication.as_ref())
                .is_some_and(|v| Arc::ptr_eq(v, &publication))
            {
                pending.remove(&id);
            }
            return Err(error);
        }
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
        ensure!(
            req.publication
                .as_ref()
                .is_some_and(|p| p.load(Ordering::Acquire)),
            "request_expired"
        );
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
        self.invoke_until(call, name, input, std::future::pending())
            .await
    }
    pub(crate) async fn invoke_until(
        &self,
        call: &str,
        name: &str,
        input: Value,
        cancel: impl Future<Output = ()>,
    ) -> Result<Value> {
        ensure!(
            self.tool_validator(name)?.is_valid(&input),
            "tool input schema mismatch"
        );
        let cfg = self.launch();
        let id = format!("k:{}", self.0.next.fetch_add(1, Ordering::Relaxed));
        let (tx, mut rx) = oneshot::channel();
        let deadline = cfg
            .policy
            .callback_timeout_ms(name)
            .map(|ms| Instant::now() + Duration::from_millis(ms));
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
                    deadline,
                    publication: None,
                    tx,
                },
            );
        }
        let s = &cfg.spec;
        let mut dispatched = false;
        let dispatch = async {
            let permit = self.reserve_output().await?;
            let frame = self.0.out.encode(&json!({
                "jsonrpc":"2.0","method":"host.tool.invoke","id":id,
                "params":{
                    "executionId":s.execution_id,"epoch":s.epoch,
                    "operationId":serde_json::to_string(&(&s.execution_id,&s.epoch,call))?,
                    "callId":call,"tool":name,"input":input
                }
            }))?;
            if deadline.is_some_and(|d| Instant::now() >= d) {
                drop(permit);
                self.0.pending.lock().await.remove(&id);
                return Ok(callback_expired());
            }
            permit.send(frame);
            dispatched = true;
            (&mut rx).await.context("tool callback closed")
        };
        let wait = async {
            match deadline {
                None => Some(dispatch.await),
                Some(limit) => timeout_at(limit, dispatch).await.ok(),
            }
        };
        let uncertain = tokio::select! {
            biased;
            () = cancel => json!({"status":"unknown","error":"tool request cancelled"}),
            result = wait => {
                if let Some(result) = result {
                    if result.is_err() {
                        self.0.pending.lock().await.remove(&id);
                    }
                    return result;
                }
                callback_expired()
            }
        };
        // A winning reply removes this same slot before waking the waiter.
        // Once we remove it, any late response cannot complete a sibling.
        if self.0.pending.lock().await.remove(&id).is_none() {
            return rx.await.context("tool callback closed");
        }
        if dispatched && self.tool_cancel_enabled() {
            // Cancellation is advisory. A write might already have committed.
            // Never extend a deadline to wait for a saturated output queue.
            let _ = self.0.out.try_send(json!({
                "jsonrpc":"2.0","method":"host.tool.cancelled",
                "params":{
                    "executionId":s.execution_id, "epoch":s.epoch,
                    "requestId":id,"callId":call
                }
            }));
        }
        Ok(uncertain)
    }
    pub async fn tool_response(&self, id: &str, v: Value) -> Result<()> {
        let mut all = self.0.pending.lock().await;
        ensure!(
            all.get(id).is_some_and(|p| p.kind == "callback"),
            "unknown callback"
        );
        let Pending { tx, deadline, .. } = all.remove(id).context("unknown callback")?;
        // The host reader may run before the timeout task gets polled. A
        // success arriving after the deadline cannot win that scheduling race.
        if deadline.is_some_and(|d| Instant::now() >= d) {
            let _ = tx.send(callback_expired());
            return Ok(());
        }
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
        if let Some(req) = pending.get(id).filter(|p| p.kind == kind) {
            if !req
                .publication
                .as_ref()
                .is_some_and(|p| p.swap(true, Ordering::AcqRel))
            {
                pending.remove(id);
                return Ok(());
            }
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
            if p.publication
                .is_some_and(|flag| flag.swap(true, Ordering::AcqRel))
            {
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
        let value = a.get(id);
        let offered = |v: &Value| {
            v.is_string()
                && q["options"]
                    .as_array()
                    .is_some_and(|os| os.iter().any(|o| o["id"] == *v))
        };
        let kind = QUESTION_KINDS
            .iter()
            .position(|k| q["kind"] == *k)
            .context("invalid question kind")?;
        let (shape, nonempty, distinct, allowed) = match value {
            None => (0, false, false, false),
            Some(v @ Value::String(s)) => (1, !s.trim().is_empty(), true, offered(v)),
            Some(Value::Array(xs)) => {
                let mut seen = std::collections::HashSet::new();
                let distinct = xs
                    .iter()
                    .all(|x| x.as_str().is_some_and(|id| seen.insert(id)));
                (2, !xs.is_empty(), distinct, xs.iter().all(offered))
            }
            _ => (3, false, false, false),
        };
        ensure!(
            answer_check(kind, required, shape, nonempty, distinct, allowed) == 2,
            "invalid answer"
        );
    }
    Ok(())
}

#[test]
fn text_and_optional_answers_follow_the_same_contract_as_host_offers() {
    let questions = json!([
        {"id":"q", "kind":"text","required":true},
        {"id":"s", "kind":"single","required":false,"options":[{"id":"yes"}]},
    ]);
    for invalid in [
        json!({}),
        json!({"q":"\u{85}"}),
        json!({"q":["a"]}),
        json!({"q":"a","s":"hidden"}),
        json!({"q":"a","s":["yes"]}),
    ] {
        assert!(validate_answers(&questions, &invalid).is_err());
    }
    assert!(validate_answers(&questions, &json!({"q":"a"})).is_ok());
    assert!(validate_answers(&questions, &json!({"q":"a","s":"yes"})).is_ok());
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

    fn deadline_session(
        global: Option<u64>,
        local: Option<u64>,
    ) -> (Session, tokio::sync::mpsc::Receiver<wire::Frame>) {
        let (mut config, base, rx) = test_session(1);
        let policy = config.policies.get_mut("p").unwrap();
        policy.tool_timeout_ms = global;
        policy.capabilities.push("callback-tools".into());
        policy.tools = serde_json::from_value(json!({
            "lookup":{"description":"lookup","inputSchema":{"type":"object"}}
        }))
        .unwrap();
        policy.tool_descriptors = serde_json::from_value(json!({
            "lookup":{"timeoutMs":local}
        }))
        .unwrap();
        let mut spec = base.launch().spec.clone();
        spec.tools =
            serde_json::from_value(json!([{"name":"lookup","transport":"callback"}])).unwrap();
        (
            Session::new(config.prepare(spec).unwrap(), base.0.out.clone()),
            rx,
        )
    }

    #[tokio::test]
    async fn explicit_cancelled_receipt_survives_but_malformed_success_is_unknown() {
        let (session, mut rx) = deadline_session(None, None);
        for (status, reply) in [
            (
                "cancelled",
                json!({"status":"cancelled","error":"cancelled by service"}),
            ),
            ("unknown", json!({"status":"succeeded","extra":true})),
            ("unknown", json!({"status":"succeeded","error":42})),
        ] {
            let invocation = session.invoke(status, "lookup", json!({}));
            tokio::pin!(invocation);
            let request = tokio::select! {
                result = &mut invocation => panic!("missing callback: {result:?}"),
                request = rx.recv() => request.unwrap().json(),
            };
            let response = session
                .tool_response(request["id"].as_str().unwrap(), reply)
                .await;
            assert_eq!(response.is_ok(), status == "cancelled");
            assert_eq!(invocation.await.unwrap()["status"], status);
        }
    }

    #[tokio::test]
    async fn deadline_is_the_stricter_limit_and_never_retries() {
        for (global, local) in [
            (Some(5000), Some(20)),
            (Some(20), Some(5000)),
            (None, Some(20)),
            (Some(20), None),
        ] {
            let (session, mut rx) = deadline_session(global, local);
            let reply = tokio::time::timeout(
                Duration::from_secs(2),
                session.invoke("first", "lookup", json!({})),
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(reply, callback_expired());
            let request = rx.try_recv().unwrap().json();
            assert_eq!(request["params"]["callId"], "first");
            assert!(
                session
                    .tool_response(
                        request["id"].as_str().unwrap(),
                        json!({"status":"succeeded"})
                    )
                    .await
                    .is_err()
            );
            assert!(session.0.pending.lock().await.is_empty());
            assert!(rx.try_recv().is_err());
        }
        let (session, _) = deadline_session(None, None);
        assert_eq!(session.launch().policy.callback_timeout_ms("lookup"), None);
    }

    #[tokio::test]
    async fn negotiated_timeout_signals_only_dispatched_requests() {
        let (base, _) = deadline_session(None, Some(100));
        let (tx, mut rx) = tokio::sync::mpsc::channel(2);
        let session =
            Session::with_tool_cancel(base.launch().clone(), wire::Output::new(tx, None), true);
        let stopped = session
            .invoke_until("before", "lookup", json!({}), std::future::ready(()))
            .await
            .unwrap();
        assert_eq!(stopped["status"], "unknown");
        assert!(rx.try_recv().is_err());
        let expired = session.invoke("after", "lookup", json!({})).await.unwrap();
        assert_eq!(expired, callback_expired());
        let request = rx.try_recv().unwrap().json();
        assert_eq!(request["method"], "host.tool.invoke");
        let notification = rx.try_recv().unwrap().json();
        assert_eq!(notification["method"], "host.tool.cancelled");
        assert_eq!(notification["params"]["requestId"], request["id"]);
        assert_eq!(notification["params"]["callId"], "after");
        assert!(session.0.pending.lock().await.is_empty());
    }

    #[tokio::test]
    async fn late_reply_cannot_win_even_when_the_timer_task_has_not_polled() {
        let (session, mut rx) = deadline_session(None, Some(20));
        let invocation = session.invoke("late", "lookup", json!({}));
        tokio::pin!(invocation);
        let request = tokio::select! {
            result = &mut invocation => panic!("missing callback: {result:?}"),
            request = rx.recv() => request.unwrap().json(),
        };
        tokio::time::sleep(Duration::from_millis(40)).await;
        session
            .tool_response(
                request["id"].as_str().unwrap(),
                json!({"status":"succeeded"}),
            )
            .await
            .unwrap();
        assert_eq!(invocation.await.unwrap(), callback_expired());
        assert!(session.0.pending.lock().await.is_empty());
    }

    #[tokio::test]
    async fn deadline_during_backpressure_does_not_send_a_stale_callback() {
        let (session, mut rx) = deadline_session(None, Some(20));
        session.send(json!({"occupied":true})).await.unwrap();
        assert_eq!(
            session
                .invoke("blocked", "lookup", json!({}))
                .await
                .unwrap(),
            callback_expired()
        );
        assert_eq!(rx.recv().await.unwrap().json()["occupied"], true);
        assert!(session.0.pending.lock().await.is_empty());
        assert!(rx.try_recv().is_err());
    }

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
            assert_eq!(relayed.relay, ["lookup"]);
            launch.relay = Some(crate::relay::Endpoint::new(relayed.relay).unwrap());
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
