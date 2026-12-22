use crate::{process::Pipes, wire};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use tokio::{io::AsyncWriteExt, process::ChildStdin, sync::mpsc, task::JoinHandle};
enum Writer {
    Direct(ChildStdin),
    Pooled(std::sync::Arc<crate::runtime::Lane>),
}
pub struct Native {
    input: Writer,
    rx: mpsc::Receiver<Result<Value>>,
    reader: Option<JoinHandle<()>>,
    buffer: Vec<Value>,
}
impl Native {
    pub fn new(mut p: Pipes) -> Self {
        let (tx, rx) = mpsc::channel(64);
        let reader = tokio::spawn(async move {
            loop {
                match wire::read_frame(&mut p.output).await {
                    Ok(Some(v)) => {
                        if tx.send(Ok(v)).await.is_err() {
                            break;
                        }
                    }
                    Ok(None) => break,
                    Err(e) => {
                        let _ = tx.send(Err(e)).await;
                        break;
                    }
                }
            }
        });
        Self {
            input: Writer::Direct(p.input),
            rx,
            reader: Some(reader),
            buffer: Vec::new(),
        }
    }
    pub fn pooled(
        lane: std::sync::Arc<crate::runtime::Lane>,
        rx: mpsc::Receiver<Result<Value>>,
    ) -> Self {
        Self {
            input: Writer::Pooled(lane),
            rx,
            reader: None,
            buffer: Vec::new(),
        }
    }
    pub fn bind(&self, id: &str) -> Result<()> {
        if let Writer::Pooled(lane) = &self.input {
            lane.bind(id)?;
        }
        Ok(())
    }
    pub async fn write(&mut self, v: Value) -> Result<()> {
        let input = match &mut self.input {
            Writer::Pooled(lane) => return lane.write(v).await,
            Writer::Direct(input) => input,
        };
        let mut b = serde_json::to_vec(&v)?;
        ensure!(b.len() <= wire::FRAME_LIMIT, "oversized engine request");
        b.push(b'\n');
        input.write_all(&b).await?;
        input.flush().await?;
        Ok(())
    }
    pub async fn recv(&mut self) -> Result<Value> {
        self.rx.recv().await.context("engine closed its stream")?
    }
    pub async fn request(&mut self, id: u64, method: &str, params: Value) -> Result<Value> {
        self.write(json!({"id":id,"method":method,"params":params}))
            .await?;
        loop {
            let v = self.recv().await?;
            if v["id"] == id && v.get("method").is_none() {
                ensure!(
                    v.get("error").is_none(),
                    "engine rejected {method}: {}",
                    v["error"]["code"]
                );
                return v.get("result").cloned().context("missing native result");
            }
            if v.get("method").is_some() && v.get("id").is_some() {
                self.write(json!({"id":v["id"],"error":{"code":-32601,"message":"request unavailable during initialization"}})).await?;
            } else {
                ensure!(self.buffer.len() < 256, "startup notification overflow");
                self.buffer.push(v);
            }
        }
    }
    pub fn take_buffer(&mut self) -> Vec<Value> {
        std::mem::take(&mut self.buffer)
    }
}
impl Drop for Native {
    fn drop(&mut self) {
        if let Some(task) = self.reader.take() {
            task.abort();
        }
    }
}
