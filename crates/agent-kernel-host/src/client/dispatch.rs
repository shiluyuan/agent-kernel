use super::*;
use futures_util::{StreamExt, stream::FuturesUnordered};
use std::future::Future;
use tokio::{task::JoinSet, time::timeout_at};

async fn acknowledge(rpc: &Rpc, lease: &Lease, through: u64) -> Result<()> {
    let through = through.to_string();
    let reply = rpc
        .request(
            "events.ack",
            json!({
                "executionId":lease.execution_id,"epoch":lease.epoch,"through":through,
            }),
        )
        .await?;
    ensure!(reply["through"] == through, "wrong ACK cursor");
    Ok(())
}

async fn callback<F: Future<Output = Result<Value>>>(
    id: String,
    stop: CancellationToken,
    call: F,
) -> (String, Option<Value>) {
    let reply = tokio::select! {
        biased;
        _=stop.cancelled()=>None,
        outcome=timeout(Duration::from_secs(60),call)=>Some(match outcome {
            Ok(Ok(value)) if protocol::result("host.tool.invoke",&value)=>value,
            _=>json!({"status":"unknown","error":"Callback unconfirmed"}),
        }),
    };
    (id, reply)
}

impl Lane {
    /// Consume a fresh channel exactly once. commit must validate duplicate
    /// digests and return its durable high water mark. Lost replies are never
    /// interpreted as permission to submit a second input.
    pub async fn run<C, CF, T, TF>(
        mut self,
        lease: &Lease,
        spec: Value,
        limit: Duration,
        mut commit: C,
        invoke: T,
    ) -> Result<Value>
    where
        C: FnMut(Value) -> CF,
        CF: Future<Output = Result<u64>>,
        T: Fn(Value) -> TF,
        TF: Future<Output = Result<Value>> + Send + 'static,
    {
        ensure!(
            spec["executionId"] == lease.execution_id
                && spec["epoch"] == lease.epoch
                && spec["sessionId"] == lease.session_id
                && spec["runId"] == lease.run_id,
            "wrong lease"
        );
        let rpc = self.rpc.clone();
        rpc.bind(lease, spec["backend"] == "acp-v2")?;
        let start = rpc.request("run.start", spec);
        tokio::pin!(start);
        let mut started = false;
        let mut tasks = JoinSet::new();
        let mut last = 0_u64;
        let mut closed = None;
        let until = tokio::time::sleep(limit);
        tokio::pin!(until);
        // One in-flight ACK and one cumulative high-water mark per lane.
        // Neither an ACK round trip nor a slow callback blocks its siblings.
        let mut acks = FuturesUnordered::new();
        let mut pending = None;
        loop {
            if acks.is_empty()
                && let Some(through) = pending.take()
            {
                acks.push(acknowledge(&rpc, lease, through));
            }
            if started
                && acks.is_empty()
                && let Some(end) = closed.take()
            {
                return Ok(end);
            }
            tokio::select! {
                biased;
                _=&mut until=>bail!("execution deadline exceeded"),
                _=rpc.failed.cancelled()=>bail!("Worker channel lost"),
                result=&mut start,if !started => {result?;started=true;}
                Some(result)=acks.next(),if !acks.is_empty()=>result?,
                Some(Packet(mut frame,_permit))=self.rx.recv(),if closed.is_none()=>{
                    let p=frame["params"].take();
                    match frame["method"].as_str() {
                        Some("runtime.event")=>{
                            ensure!(protocol::runtime(&p)&& p["sessionId"]==lease.session_id &&
                                (p["runId"]==lease.run_id || (p["scope"]=="session" && p["runId"].is_null())),
                                "invalid fact or scope");
                            let seq=p["runtimeSequence"].as_str().context("sequence")?.parse::<u64>()?;
                            ensure!(seq<=last.saturating_add(1),"non-contiguous event stream");
                            if p["type"]=="run.closed"{
                                tasks.abort_all();
                                closed=Some(p.clone());
                            }
                            let through=timeout_at(until.deadline(),commit(p)).await.context("commit timed out")??;
                            ensure!(through==last.max(seq),"unconfirmed commit cursor");
                            last=through;
                            pending=Some(last);
                        }
                        Some("host.tool.invoke")=>{
                            let id=frame["id"].as_str().context("missing tool id")?.to_string();
                            let stop=rpc.callback(&id)?;
                            if stop.is_cancelled(){
                                rpc.finish_callback(&id,None)?;
                            }else{
                                let call = invoke(p);
                                tasks.spawn(async move {
                                    let _budget = _permit;
                                    callback(id, stop, call).await
                                });
                            }
                        }
                        _=>bail!("unsupported Worker message")
                    }
                }
                Some(result)=tasks.join_next(),if closed.is_none()=> {
                    let (id,reply)=result?;
                    rpc.finish_callback(&id,reply)?;
                }
            }
        }
    }
}
