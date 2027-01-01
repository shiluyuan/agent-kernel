mod claude;
mod dsh;
mod projection;
mod tools;

pub(crate) use projection::Projection;
pub(crate) use tools::Tools;

use crate::native::Native;
use crate::runtime::{Command, inbox::Inbox};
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

// An interruption while waiting for ownership occurs before native
// admission. Never turn an uncertain cleanup or a later failure into a
// reusable route. Older bridges report only their cleanup decision.
fn reusable(frame: &Value) -> bool {
    frame["clean"] == true
        && frame
            .get("handoffInterruptedAt")
            .is_none_or(|phase| phase == "preparing")
}

// Never block sibling sessions on a stalled SDK consumer. A full inbox drops
// only that route. Release still travels over the control channel.
pub(crate) async fn serve(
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
                    routes.insert(channel, Inbox::new(sink));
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
                        let _ = done.send(reusable(&frame));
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_clean_pre_admission_handoff_can_reuse_a_route() {
        assert!(reusable(&json!({"clean":true})));
        assert!(reusable(
            &json!({"clean":true,"handoffInterruptedAt":"preparing"})
        ));
        assert!(!reusable(
            &json!({"clean":false,"handoffInterruptedAt":"preparing"})
        ));
        for phase in [
            json!("ready"),
            json!("running"),
            json!("ended"),
            json!(null),
            json!(1),
        ] {
            assert!(!reusable(
                &json!({"clean":true,"handoffInterruptedAt":phase})
            ));
        }
    }
}
