use crate::{config::Launch, wire};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};
use tokio::sync::{Mutex, mpsc, oneshot, watch};
use tokio::time::{Duration, Instant, sleep_until, timeout};

pub(crate) const ACK_TIMEOUT_REASON: &str = "host acknowledgement window timed out";
const ACK_WINDOW_WAIT: Duration = Duration::from_secs(15);
const MAX_EVENTS: usize = 2048;
const MAX_BYTES: usize = 8 * 1024 * 1024;
struct Journal {
    last: u64,
    ack: u64,
    bytes: usize,
    frames: VecDeque<(u64, Value, usize)>,
}
impl Journal {
    fn make_room(&mut self, size: usize) -> bool {
        while self.frames.len() >= MAX_EVENTS || self.bytes + size > MAX_BYTES {
            if self.frames.front().is_none_or(|frame| frame.0 > self.ack) {
                return false;
            }
            let old = self.frames.pop_front().expect("confirmed frame exists");
            self.bytes -= old.2;
        }
        true
    }
}
struct Pending {
    kind: String,
    data: Value,
    tx: oneshot::Sender<Value>,
}
#[derive(Clone)]
pub struct Session(Arc<Inner>);
struct Inner {
    launch: Launch,
    out: mpsc::Sender<Value>,
    journal: Mutex<Journal>,
    ack: watch::Sender<u64>,
    pub cancel: watch::Sender<bool>,
    pub closed: AtomicBool,
    ack_timed_out: watch::Sender<Option<String>>,
    pending: Mutex<HashMap<String, Pending>>,
    operations: Mutex<HashMap<String, Value>>,
    steering: Mutex<crate::steering::Steering>,
    next: AtomicU64,
}
impl Session {
    pub fn new(launch: Launch, out: mpsc::Sender<Value>) -> Self {
        Self(Arc::new(Inner {
            launch,
            out,
            journal: Mutex::new(Journal {
                last: 0,
                ack: 0,
                bytes: 0,
                frames: VecDeque::new(),
            }),
            ack: watch::channel(0).0,
            cancel: watch::channel(false).0,
            closed: AtomicBool::new(false),
            ack_timed_out: watch::channel(None).0,
            pending: Mutex::new(HashMap::new()),
            operations: Mutex::new(HashMap::new()),
            steering: Mutex::default(),
            next: AtomicU64::new(0),
        }))
    }
    pub fn launch(&self) -> &Launch {
        &self.0.launch
    }
    pub fn steering(&self) -> &Mutex<crate::steering::Steering> {
        &self.0.steering
    }
    pub fn closed(&self) -> bool {
        self.0.closed.load(Ordering::Acquire)
    }
    pub fn ack_timeout_reason(&self) -> Option<String> {
        self.0.ack_timed_out.borrow().clone()
    }
    fn record_ack_timeout(&self, reason: String) {
        self.0.ack_timed_out.send_if_modified(|current| {
            if current.is_some() {
                return false;
            }
            *current = Some(reason);
            true
        });
    }
    pub async fn wait_for_ack_timeout(&self) -> String {
        let mut rx = self.0.ack_timed_out.subscribe();
        rx.wait_for(Option::is_some)
            .await
            .expect("session owns the sender")
            .clone()
            .expect("timeout reason is present")
    }
    pub fn cancel(&self) {
        self.0.cancel.send_replace(true);
    }
    pub fn cancelling(&self) -> bool {
        *self.0.cancel.borrow()
    }
    pub async fn cancelled(&self) {
        let mut rx = self.0.cancel.subscribe();
        let _ = rx.wait_for(|v| *v).await;
    }
    pub fn matches(&self, p: &Value) -> bool {
        p["executionId"] == self.launch().spec.execution_id
            && p["epoch"] == self.launch().spec.epoch
    }
    pub fn enabled(&self, f: &str) -> bool {
        self.launch().features.iter().any(|v| v == f)
    }
    pub async fn send(&self, frame: Value) -> Result<()> {
        timeout(Duration::from_secs(5), self.0.out.send(frame))
            .await
            .context("host output stalled")?
            .map_err(|_| anyhow::anyhow!("host output closed"))
    }
    pub async fn emit(&self, typ: &str, data: Value) -> Result<u64> {
        // Host control handlers share their input loop with events.ack. A reply
        // to one of the bounded pending requests must not wait on its own loop.
        let control = matches!(
            typ,
            "input.receipt"
                | "run.native_ended"
                | "run.closed"
                | "approval.expired"
                | "interaction.expired"
                | "approval.resolved"
                | "interaction.answered"
        );
        let deadline = Instant::now() + ACK_WINDOW_WAIT;
        let mut ack = self.0.ack.subscribe();
        loop {
            let mut j = self.0.journal.lock().await;
            ensure!(!self.closed(), "event after closure");
            let s = &self.launch().spec;
            let seq = j.last + 1;
            let event = json!({"eventVersion":1,"executionId":s.execution_id,"epoch":s.epoch,"sessionId":s.session_id,"runId":s.run_id,"scope":"run","runtimeSequence":seq.to_string(),"type":typ,"data":data});
            ensure!(wire::runtime(&event), "invalid normalized event: {typ}");
            let frame = json!({"jsonrpc":"2.0","method":"runtime.event","params":event});
            let size = serde_json::to_vec(&frame)?.len();
            ensure!(size <= wire::FRAME_LIMIT, "oversized event");
            if !j.make_room(size) && !control {
                drop(j);
                tokio::select! {
                    biased;
                    _ = self.cancelled() => bail!("cancelled"),
                    _ = sleep_until(deadline) => {
                        self.record_ack_timeout(ACK_TIMEOUT_REASON.into());
                        bail!(ACK_TIMEOUT_REASON);
                    }
                    changed = ack.changed() => { changed.context("ack channel closed")?; }
                }
                continue;
            }
            self.send(frame.clone()).await?;
            j.frames.push_back((seq, frame, size));
            j.bytes += size;
            j.last = seq;
            if typ == "run.closed" {
                self.0.closed.store(true, Ordering::Release);
            }
            return Ok(seq);
        }
    }
    pub async fn ack(&self, n: u64) -> Result<u64> {
        let mut j = self.0.journal.lock().await;
        ensure!(n <= j.last, "ack beyond sent prefix");
        if n > j.ack {
            j.ack = n;
            self.0.ack.send_replace(n);
        }
        Ok(j.ack)
    }
    pub async fn replay(&self, after: u64) -> Result<u64> {
        let j = self.0.journal.lock().await;
        ensure!(
            after <= j.last
                && j.frames
                    .front()
                    .is_none_or(|x| x.0 <= after.saturating_add(1)),
            "replay_unavailable"
        );
        for (_, v, _) in j.frames.iter().filter(|x| x.0 > after) {
            self.send(v.clone()).await?;
        }
        Ok(j.last)
    }
    pub async fn barrier(&self, typ: &str, data: Value) -> Result<()> {
        let n = self.emit(typ, data).await?;
        let mut ack = self.0.ack.subscribe();
        tokio::select! {
            biased;
            _ = self.cancelled() => bail!("cancelled"),
            result = timeout(ACK_WINDOW_WAIT, ack.wait_for(|v| *v >= n)) => match result {
                Ok(received) => { received.context("ack channel closed")?; Ok(()) }
                Err(_) => {
                    let reason = format!("host acknowledgement timed out: {typ}");
                    self.record_ack_timeout(reason.clone());
                    bail!(reason)
                }
            }
        }
    }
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
