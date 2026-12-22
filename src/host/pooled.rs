//! Multiplex complete v1 connections. Only the outer envelope is shared.
//! A channel has its own Host and task, so callbacks, counters and replay cannot
//! collide, even when two clients use the same JSON-RPC request numbers.
use super::{Host, handle};
use crate::{config::Config, runtime::Pool, wire};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{collections::HashMap, time::Duration};
use tokio::{
    io::{AsyncBufRead, AsyncWrite, AsyncWriteExt},
    sync::mpsc,
    task::JoinSet,
    time::timeout,
};

async fn connection(
    config: Config,
    pool: Pool,
    channel: String,
    mut input: mpsc::Receiver<Value>,
    output: mpsc::Sender<Value>,
) -> String {
    let (writer, mut rx) = mpsc::channel(128);
    let route = channel.clone();
    let forward = tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            if output
                .send(json!({"channel":route,"frame":frame}))
                .await
                .is_err()
            {
                break;
            }
        }
    });
    let mut host = Host {
        config,
        pool: Some(pool),
        writer,
        session: None,
        started: None,
        initialized: false,
        job: None,
        replay: None,
    };
    while let Some(v) = input.recv().await {
        if !matches!(handle(&mut host, &v).await, Ok(false)) {
            break;
        }
    }
    if let Some(s) = &host.session {
        s.cancel()
    }
    if let Some(task) = host.replay.take() {
        task.abort()
    }
    if let Some(task) = host.job.take() {
        let _ = task.await;
    }
    drop(host);
    let _ = forward.await;
    channel
}

pub async fn serve_pool_until<R, W>(
    config: Config,
    mut input: R,
    mut output: W,
    stopping: impl std::future::Future<Output = ()>,
    shared: bool,
    capacity: usize,
) -> Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let pool = Pool::new(shared, capacity)?;
    let (writer, mut rx) = mpsc::channel::<Value>(128);
    let mut writing = tokio::spawn(async move {
        while let Some(v) = rx.recv().await {
            let mut b = serde_json::to_vec(&v)?;
            b.push(b'\n');
            timeout(Duration::from_secs(5), async {
                output.write_all(&b).await?;
                output.flush().await
            })
            .await
            .context("pool writer stalled")??;
        }
        Ok::<_, anyhow::Error>(())
    });
    let mut jobs = JoinSet::new();
    let mut channels = HashMap::<String, mpsc::Sender<Value>>::new();
    let mut retiring = pool.retired.subscribe();
    let mut writer_done = false;
    let run = async {
        loop {
            // read_frame is not cancellation safe. Keep this future alive on
            // lane completion and runtime retirement, including split UTF-8.
            let read = wire::read_frame(&mut input);
            tokio::pin!(read);
            let packet = loop {
                tokio::select! {
                    biased;
                    status = &mut writing => {
                        writer_done = true;
                        return status.context("pool output failed")?;
                    }
                    _ = retiring.changed() => {
                        writer.send(json!({"retire":true})).await?;
                        if channels.is_empty() {
                            return Ok(());
                        }
                    }
                    Some(done) = jobs.join_next(), if !jobs.is_empty() => {
                        let id = done?;
                        channels.remove(&id);
                        let retired = *retiring.borrow();
                        writer.send(json!({"channel":id,"closed":true,"retire":retired})).await?;
                        if retired && channels.is_empty() {
                            return Ok(());
                        }
                    }
                    v = &mut read => break v?,
                }
            };
            let Some(mut packet) = packet else {
                return Ok(());
            };
            let id = packet["channel"]
                .as_str()
                .context("missing channel")?
                .to_owned();
            ensure!(uuid::Uuid::try_parse(&id).is_ok(), "invalid channel");
            if packet["close"] == true {
                channels.remove(&id);
                continue;
            }
            let frame = packet["frame"].take();
            if !channels.contains_key(&id) {
                // Ignore late ACKs/callbacks sent while a failed lane was closing.
                if frame["method"] != "kernel.initialize" {
                    continue;
                }
                if jobs.len() >= capacity || *retiring.borrow() {
                    writer
                        .send(json!({"channel":id,"closed":true,"retire":*retiring.borrow()}))
                        .await?;
                    continue;
                }
                let (tx, rx) = mpsc::channel(128);
                channels.insert(id.clone(), tx);
                jobs.spawn(connection(
                    config.clone(),
                    pool.clone(),
                    id.clone(),
                    rx,
                    writer.clone(),
                ));
            }
            let tx = channels.get(&id).unwrap();
            if tx.try_send(frame).is_err() {
                // A stalled client loses its lane. No unbounded command backlog.
                channels.remove(&id);
            }
        }
    };
    let result = tokio::select! { _ = stopping => Ok(()), r = run => r };
    drop(channels);
    while jobs.join_next().await.is_some() {}
    let clean = pool.shutdown().await;
    drop(writer);
    if !writer_done {
        writing.await??;
    }
    ensure!(clean, "pool cleanup unconfirmed");
    result
}
