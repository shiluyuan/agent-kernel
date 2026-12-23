use super::Command;
use crate::native::Native;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{collections::HashMap, time::Duration};
use tokio::{
    sync::{mpsc, watch},
    time::timeout,
};

// A write that timed out may already have sent a partial JSON line. Fail the
// driver in that case instead of continuing on a corrupt shared stream.
async fn send(rpc: &mut Native, packet: Value) -> Result<()> {
    timeout(Duration::from_secs(3), rpc.write(packet))
        .await
        .context("SDK writer stalled")?
}

// Never block sibling sessions on a stalled SDK consumer. A full inbox drops
// only that route. Release still travels over the control channel.
pub(super) async fn serve(
    mut rpc: Native,
    mut commands: mpsc::Receiver<Command>,
    retired: watch::Sender<bool>,
) -> Result<()> {
    let mut routes = HashMap::new();
    let mut pending = HashMap::new();
    loop {
        tokio::select! {
            command = commands.recv() => match command {
                None => return Ok(()),
                Some(Command::Open { channel, sink }) => {
                    routes.insert(channel, super::inbox::Inbox::new(sink));
                }
                Some(Command::Write { channel, frame }) => {
                    if routes.contains_key(&channel) {
                        send(&mut rpc, json!({"channel":channel, "frame":frame})).await?;
                    }
                }
                Some(Command::Release { channel, cancel, done }) => {
                    routes.remove(&channel);
                    pending.insert(channel.clone(), done);
                    let release = json!({"op":"release", "cancel":cancel});
                    send(&mut rpc, json!({"channel":channel, "frame":release})).await?;
                }
            },
            reply = rpc.recv() => {
                let mut reply = reply?;
                if reply["retire"] == true {
                    retired.send_replace(true);
                    continue;
                }
                let frame = reply["frame"].take();
                let channel = reply["channel"].as_str().context("missing SDK channel")?;
                ensure!(frame.is_object(), "invalid SDK frame");
                if frame["op"] == "released" {
                    if let Some(done) = pending.remove(channel) {
                        let _ = done.send(frame["clean"] == true);
                    }
                } else if let Some(sink) = routes.get_mut(channel)
                    && !sink.push(frame)
                {
                    routes.remove(channel);
                }
            }
        }
    }
}
