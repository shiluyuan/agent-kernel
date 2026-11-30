use crate::{process::Pipes, wire};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use tokio::{io::AsyncWriteExt, process::ChildStdin, sync::mpsc, task::JoinHandle};
pub struct Native {
    input: ChildStdin,
    rx: mpsc::Receiver<Result<Value>>,
    reader: JoinHandle<()>,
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
            input: p.input,
            rx,
            reader,
            buffer: Vec::new(),
        }
    }
    pub async fn write(&mut self, v: Value) -> Result<()> {
        let mut b = serde_json::to_vec(&v)?;
        ensure!(b.len() <= wire::FRAME_LIMIT, "oversized engine request");
        b.push(b'\n');
        self.input.write_all(&b).await?;
        self.input.flush().await?;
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
        self.reader.abort();
    }
}
