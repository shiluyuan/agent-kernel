use crate::session::Session;
use anyhow::Result;
use serde_json::{Value, json};
const LIMIT: usize = 65536;
fn prefix(s: &str) -> &str {
    let mut end = s.len().min(LIMIT);
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}
fn base(call: &str, index: usize, path: Option<&str>) -> Value {
    let mut v = json!({"callId":call,"changeId":format!("change-{index}-{call}")});
    if let Some(path) = path {
        v["path"] = json!(path.chars().take(4096).collect::<String>());
    }
    v
}
pub async fn patch(
    s: &Session,
    call: &str,
    index: usize,
    path: Option<&str>,
    diff: &str,
) -> Result<()> {
    let mut v = base(call, index, path);
    v["patch"] = json!(prefix(diff));
    v["truncated"] = json!(diff.len() > LIMIT);
    s.emit("diff.updated", v).await?;
    Ok(())
}
pub async fn turn_patch(s: &Session, turn: &str, diff: &str) -> Result<()> {
    s.emit("diff.updated", json!({"changeId":format!("turn-{turn}"),"patch":prefix(diff),"truncated":diff.len()>LIMIT})).await?;
    Ok(())
}
pub async fn replacement(
    s: &Session,
    call: &str,
    index: usize,
    path: Option<&str>,
    before: Option<&str>,
    after: &str,
) -> Result<()> {
    let mut v = base(call, index, path);
    if let Some(before) = before {
        v["oldText"] = json!(prefix(before));
    }
    v["newText"] = json!(prefix(after));
    v["truncated"] = json!(after.len() > LIMIT || before.is_some_and(|b| b.len() > LIMIT));
    s.emit("diff.updated", v).await?;
    Ok(())
}
pub async fn terminal(s: &Session, id: &str, text: &str, mode: &str) -> Result<()> {
    let mut start = text.len().saturating_sub(LIMIT);
    while !text.is_char_boundary(start) {
        start += 1;
    }
    s.emit(
        "terminal.output",
        json!({"terminalId":id,"callId":id,"mode":mode,"text":&text[start..],"truncated":start>0}),
    )
    .await?;
    Ok(())
}
