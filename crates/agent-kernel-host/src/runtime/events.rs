use super::*;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub run_id: String,
    pub status: String,
    pub text: String,
    pub cursor: u64,
}
#[derive(Debug, Serialize)]
pub struct Page {
    pub events: Vec<Value>,
    pub cursor: u64,
    pub done: bool,
}
impl AgentApp {
    /// Public cursors are session scoped. Only the selected run is visible.
    /// A subscriber cannot stall Worker ACKs, or cancel by dropping a page.
    pub async fn events(&self, run: &Run, after: u64, wait: Duration) -> Result<Page> {
        let until = tokio::time::Instant::now() + wait.min(Duration::from_secs(15));
        let (real, _) = self.lookup_run(&run.run_id).await?;
        ensure!(real.session_id == run.session_id, "NOT_FOUND");
        let mut cursor = if after == 0 { real.cursor } else { after };
        if self.validate_cursor(&real, cursor).await? {
            return Ok(Page {
                events: vec![],
                cursor,
                done: true,
            });
        }
        loop {
            self.app.check(None)?;
            // Subscribe before the read so a commit racing with an empty
            // page cannot be missed. A different process may own this run.
            let updates = self
                .controls
                .lock()
                .unwrap()
                .get(&run.run_id)
                .map(|r| r.updates.subscribe());
            let history = self
                .store
                .history(&self.owner, &run.session_id, cursor, 64)
                .await?;
            let mut events = Vec::new();
            let mut done = false;
            let mut bytes = 0;
            for event in history.events {
                let matches = event["runId"] == run.run_id;
                if matches {
                    bytes += serde_json::to_vec(&event)?.len();
                    if !events.is_empty() && bytes > 512 * 1024 {
                        break;
                    }
                    ensure!(
                        bytes <= agent_kernel::protocol::FRAME_LIMIT - 4096,
                        "EVENT_LIMIT"
                    );
                }
                cursor = event["sequence"].as_u64().context("BAD_CURSOR")?;
                if matches {
                    done = event["type"] == "run.status";
                    events.push(event);
                    if done {
                        break;
                    }
                }
            }
            if events.is_empty() && cursor == history.latest {
                ensure!(
                    history
                        .active
                        .as_ref()
                        .is_some_and(|a| a.run_id == run.run_id),
                    "BAD_CURSOR_OR_RUN"
                );
                if tokio::time::Instant::now() < until {
                    let remaining = until.saturating_duration_since(tokio::time::Instant::now());
                    if let Some(mut rx) = updates {
                        let _ = timeout(remaining.min(Duration::from_secs(1)), rx.changed()).await;
                    } else {
                        sleep(remaining.min(Duration::from_millis(100))).await;
                    }
                    continue;
                }
            }
            return Ok(Page {
                events,
                cursor,
                done,
            });
        }
    }
    pub async fn result(&self, run: &Run) -> Result<Receipt> {
        let mut cursor = 0;
        let mut messages: Vec<(String, String)> = vec![];
        let mut size = 0usize;
        loop {
            let page = self.events(run, cursor, Duration::from_secs(10)).await?;
            cursor = page.cursor;
            for event in page.events {
                let data = &event["data"];
                match event["type"].as_str() {
                    Some("message.delta" | "message.completed") => {
                        let id = data["messageId"].as_str().context("MISSING_MESSAGE_ID")?;
                        let text = data["text"].as_str().context("INVALID_TEXT")?;
                        let idx = if let Some(i) = messages.iter().position(|(k, _)| k == id) {
                            i
                        } else {
                            ensure!(messages.len() < 1024, "ANSWER_LIMIT");
                            messages.push((id.into(), String::new()));
                            messages.len() - 1
                        };
                        let entry = &mut messages[idx].1;
                        if event["type"] == "message.completed" && !text.is_empty() {
                            size -= entry.len();
                            entry.clear();
                        }
                        size += text.len();
                        ensure!(size <= 1024 * 1024, "ANSWER_LIMIT");
                        entry.push_str(text)
                    }
                    Some("run.status") => {
                        return Ok(Receipt {
                            run_id: run.run_id.clone(),
                            cursor,
                            status: data["status"].as_str().context("MISSING_STATUS")?.into(),
                            text: messages
                                .into_iter()
                                .map(|(_, text)| text)
                                .collect::<Vec<_>>()
                                .join("\n"),
                        });
                    }
                    _ => (),
                }
            }
        }
    }
}
