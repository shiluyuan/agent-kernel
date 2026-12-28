//! Shared snapshot and close rules for the Codex and ACP plan streams.
use crate::session::Session;
use anyhow::Result;
use serde_json::{Value, json};

pub(crate) struct Plan {
    id: &'static str,
    revision: u64,
    complete: bool,
}

impl Plan {
    pub(crate) fn new(id: &'static str) -> Self {
        Self {
            id,
            revision: 0,
            complete: false,
        }
    }

    pub(crate) async fn update(
        &mut self,
        s: &Session,
        entries: &Value,
        label: &str,
        running: &str,
    ) -> Result<()> {
        let steps = entries
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .map(|(i, entry)| {
                let status = match entry["status"].as_str() {
                    Some("completed") => "succeeded",
                    Some(v) if v == running => "running",
                    _ => "pending",
                };
                json!({"id":format!("step-{i}"),"label":entry[label],"status":status})
            })
            .collect::<Vec<_>>();
        self.revision += 1;
        self.complete = !steps.is_empty() && steps.iter().all(|step| step["status"] == "succeeded");
        s.emit(
            "activity.snapshot",
            json!({
                "activityId":self.id,"revision":self.revision,"kind":"plan",
                "title":"Plan","status":"running","steps":steps
            }),
        )
        .await?;
        Ok(())
    }

    pub(crate) async fn finish(self, s: &Session, outcome: &str) -> Result<()> {
        // A successful turn alone does not prove that every step completed.
        if self.revision != 0 && (outcome != "succeeded" || self.complete) {
            s.emit(
                "activity.delta",
                json!({
                    "activityId":self.id, "baseRevision":self.revision,
                    "revision":self.revision + 1, "changes":{"status":outcome}
                }),
            )
            .await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::fixtures::test_session;

    #[tokio::test]
    async fn adapters_preserve_own_labels_and_finish_only_when_proven() -> Result<()> {
        for (id, label, running) in [
            ("agent-plan", "content", "in_progress"),
            ("turn-plan", "step", "inProgress"),
        ] {
            let (_, session, mut rx) = test_session(8);
            let update = json!([{label:"testing", "status":running}]);
            let mut plan = Plan::new(id);
            plan.update(&session, &update, label, running).await?;
            plan.finish(&session, "succeeded").await?;
            let item = rx.try_recv()?.json();
            let data = &item["params"]["data"];
            assert_eq!(data["activityId"], id);
            assert_eq!(
                data["steps"][0],
                json!({"id":"step-0","label":"testing","status":"running"})
            );
            assert!(rx.try_recv().is_err());
            for outcome in ["succeeded", "interrupted"] {
                let mut plan = Plan::new(id);
                plan.update(&session, &update, label, running).await?;
                let done = json!([{label:"testing","status":if outcome=="succeeded" {"completed"} else {running}}]);
                plan.update(&session, &done, label, running).await?;
                plan.finish(&session, outcome).await?;
                for version in 1..=3 {
                    let frame = rx.try_recv()?.json();
                    let data = &frame["params"]["data"];
                    assert_eq!(data["revision"], version);
                    if version == 3 {
                        assert_eq!(data["baseRevision"], 2);
                        assert_eq!(data["changes"]["status"], outcome);
                    }
                }
            }
        }
        Ok(())
    }
}
