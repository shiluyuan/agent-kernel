use super::{Session, mpsc};
use crate::{config::Config, wire};
use serde_json::json;

pub(crate) fn test_session(capacity: usize) -> (Config, Session, mpsc::Receiver<wire::Frame>) {
    session_on(capacity, None)
}

pub(crate) fn session_on(
    capacity: usize,
    channel: Option<&str>,
) -> (Config, Session, mpsc::Receiver<wire::Frame>) {
    let config: Config = serde_json::from_value(json!({
        "workspaces":{"test":std::env::current_dir().unwrap()},
        "policies":{"p":{
            "backends":["codex"],"workspaces":["test"],
            "capabilities":["approval","interaction"]
        }},
        "backends":{"codex":{"command":std::env::current_exe().unwrap()}}
    }))
    .unwrap();
    let input = serde_json::from_value(json!({
        "executionId":"e","epoch":"one","runId":"r","sessionId":"s",
        "backend":"codex","policyRef":"p","workspaceRef":"test",
        "input":"hello","requiredCapabilities":[]
    }))
    .unwrap();
    let (tx, rx) = mpsc::channel(capacity);
    let session = Session::new(
        config.prepare(input).unwrap(),
        wire::Output::new(tx, channel),
    );
    (config, session, rx)
}
