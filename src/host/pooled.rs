//! Multiplex complete v1 connections. Only the outer envelope is shared.
//! A channel has its own Host and task, so callbacks, counters and replay cannot
//! collide, even when two clients use the same JSON-RPC request numbers.
use super::{Host, handle};
use crate::{config::Config, runtime::Pool, server::Target, wire};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc};
use tokio::{
    io::{AsyncBufRead, AsyncWrite},
    sync::mpsc,
    task::JoinSet,
};

async fn connection(
    config: Arc<Config>,
    pool: Option<Target>,
    channel: String,
    mut input: mpsc::Receiver<Value>,
    output: mpsc::Sender<wire::Frame>,
) -> String {
    let (tx, mut rx) = mpsc::channel(128);
    let writer = wire::Output::new(tx, Some(&channel));
    let forward = tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            if output.send(frame).await.is_err() {
                break;
            }
        }
    });
    let mut host = Host {
        config,
        pool,
        writer,
        session: None,
        started: None,
        initialized: false,
        tool_cancel: false,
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
    input: R,
    output: W,
    stopping: impl std::future::Future<Output = ()>,
    shared: bool,
    capacity: usize,
) -> Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let pool = Pool::new(shared, capacity)?;
    multiplex(
        config,
        input,
        output,
        stopping,
        Target::Fixed(pool),
        capacity,
    )
    .await
}

pub(crate) async fn multiplex<R, W>(
    config: Config,
    mut input: R,
    output: W,
    stopping: impl std::future::Future<Output = ()>,
    pool: Target,
    capacity: usize,
) -> Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let config = Arc::new(config);
    let (writer, rx) = mpsc::channel(128);
    let mut writing = tokio::spawn(wire::write_frames(output, rx, "pool writer stalled"));
    let mut jobs = JoinSet::new();
    // A closed input still owns its UUID until its last output is forwarded
    // and the task is joined. Never let that task close a replacement lane.
    let mut channels = HashMap::<String, Option<mpsc::Sender<Value>>>::new();
    let mut retiring = pool.retiring();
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
                        writer.send(wire::Frame::encode(&json!({"retire":true}))?).await?;
                        if channels.is_empty() {
                            return Ok(());
                        }
                    }
                    Some(done) = jobs.join_next(), if !jobs.is_empty() => {
                        let id = done?;
                        channels.remove(&id);
                        let retired = *retiring.borrow();
                        writer.send(wire::Frame::encode(&json!({"channel":id,"closed":true,"retire":retired}))?).await?;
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
            let frame = packet.get_mut("frame").map(Value::take).unwrap_or_default();
            let id = packet["channel"].as_str().context("missing channel")?;
            ensure!(uuid::Uuid::try_parse(id).is_ok(), "invalid channel");
            // Management requests never consume execution lanes. Older servers
            // ignore unknown non-initialize envelopes on a fresh channel.
            if frame.is_null() && !channels.contains_key(id) {
                if packet["drain"] == true {
                    match &pool {
                        Target::Server(manager) => manager.request_drain(),
                        Target::Fixed(pool) => pool.request_drain(),
                    }
                    continue;
                }
                let Target::Server(manager) = &pool else {
                    continue;
                };
                if packet["stats"] != true {
                    continue;
                }
                writer
                    .send(wire::Frame::encode(
                        &json!({"channel":id,"stats":manager.stats()}),
                    )?)
                    .await?;
                continue;
            }
            let closing = packet["close"] == true;
            let lane = if let Some(lane) = channels.get_mut(id) {
                lane
            } else {
                // Ignore late ACKs/callbacks sent while a failed lane was closing.
                if closing || frame["method"] != "kernel.initialize" {
                    continue;
                }
                if jobs.len() >= capacity || *retiring.borrow() {
                    let retired = *retiring.borrow();
                    writer
                        .send(wire::Frame::encode(
                            &json!({"channel":id,"closed":true,"retire":retired}),
                        )?)
                        .await?;
                    continue;
                }
                let (tx, rx) = mpsc::channel(128);
                // Older hosts validate run.closed with a closed schema. Only
                // opted-in channels may receive structured admission details.
                let mut target = pool.clone();
                if let Target::Server(manager) = &mut target {
                    manager.report_admission = packet["reportAdmission"] == true;
                }
                jobs.spawn(connection(
                    config.clone(),
                    Some(target),
                    id.to_owned(),
                    rx,
                    writer.clone(),
                ));
                channels.entry(id.to_owned()).or_insert(Some(tx))
            };
            if closing || lane.as_ref().is_some_and(|tx| tx.try_send(frame).is_err()) {
                // A stalled client loses its lane. No unbounded command backlog.
                *lane = None;
            }
        }
    };
    let result = tokio::select! { _ = stopping => Ok(()), r = run => r };
    drop(channels);
    while jobs.join_next().await.is_some() {}
    let clean = match pool {
        Target::Fixed(pool) => pool.shutdown().await,
        Target::Server(_) => true,
    };
    drop(writer);
    if !writer_done {
        writing.await??;
    }
    ensure!(clean, "pool cleanup unconfirmed");
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::fixtures::test_session;
    use tokio::io::{BufReader, duplex};

    fn initialize(channel: &str, id: &str) -> Value {
        json!({"channel":channel,"frame":{
            "jsonrpc":"2.0","id":id,"method":"kernel.initialize",
            "params":{"versions":[1],"requiredFeatures":[]}
        }})
    }

    #[tokio::test]
    async fn closing_uuid_cannot_be_reopened_while_its_output_is_draining() {
        let (config, _, _) = test_session(1);
        let a = "91a6e327-317d-4423-a595-4af10477d9e1";
        let b = "6c4c6ead-9ed8-4a70-9611-f62866d6143a";
        // Buffered commands on the current-thread executor arrive before
        // either connection task gets to run, making the close race deterministic.
        let mut input = Vec::new();
        for packet in [
            initialize(a, "h:old"),
            json!({"channel":a,"close":true}),
            initialize(a, "h:collision"),
            initialize(b, "h:peer"),
        ] {
            serde_json::to_writer(&mut input, &packet).unwrap();
            input.push(b'\n');
        }
        let (output, read) = duplex(4096);
        serve_pool_until(
            config,
            input.as_slice(),
            output,
            std::future::pending(),
            true,
            2,
        )
        .await
        .unwrap();
        let mut replies = Vec::new();
        let mut read = BufReader::new(read);
        while let Some(packet) = wire::read_frame(&mut read).await.unwrap() {
            replies.push((
                packet["channel"].as_str().unwrap().to_owned(),
                packet["frame"]["id"].as_str().unwrap().to_owned(),
            ));
        }
        replies.sort();
        assert_eq!(
            replies,
            [
                (b.to_owned(), "h:peer".to_owned()),
                (a.to_owned(), "h:old".to_owned())
            ]
        );
    }
}
