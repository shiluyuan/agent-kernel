//! Authorize one mutation from facts read under the owning session lock.
//! Only comparisons and bounded protocol tags cross the adapter boundary.
//! The caller keeps files, user identity and externally signed callbacks.
use anyhow::Result;
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
enum Command {
    Register,
    Complete,
    Consume,
    Confirm,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskChange {
    command: Command,
    status: Option<String>,
    consumed: bool,
    late: bool,
    same_registration: bool,
    same_status: bool,
    same_result: bool,
    same_input: bool,
    same_answer: bool,
    after_input: bool,
    run_succeeded: bool,
}

impl TaskChange {
    /// Idempotent observations are permitted after expiry. A late completion
    /// may be recorded, but it cannot make a new model input valid.
    fn plan(self) -> Value {
        use Command::*;
        let conflict = || json!({"error":"CONFLICT"});
        let expired = || json!({"error":"EXPIRED"});
        let state = self.status.as_deref();
        match self.command {
            Register if state.is_some() && !self.same_registration => conflict(),
            Register if state.is_some() => json!({}),
            Register if self.late => expired(),
            Register => json!({"write":"task.register"}),
            _ if state.is_none() => json!({"error":"NOT_FOUND"}),
            Complete if state == Some("pending") => json!({"write":"task.complete"}),
            Complete if self.same_status && self.same_result => json!({}),
            Complete => conflict(),
            Consume if state != Some("succeeded") || !self.same_result => conflict(),
            Consume if self.consumed && !self.same_input => conflict(),
            Consume if self.consumed => json!({}),
            Consume if self.late => expired(),
            Consume => json!({"write":"task.consume"}),
            Confirm
                if self.run_succeeded
                    && self.consumed
                    && self.same_result
                    && self.after_input
                    && self.same_answer =>
            {
                json!({"write":"task.confirm"})
            }
            Confirm => conflict(),
        }
    }
}

fn verdict(error: Option<&str>) -> Value {
    match error {
        Some(code) => json!({"error":code}),
        None => json!({}),
    }
}

pub(super) fn call(op: &str, arg: Value) -> Result<Value> {
    Ok(match op {
        "task" => serde_json::from_value::<TaskChange>(arg)?.plan(),
        "completion" => {
            let (status, supplied): (Option<String>, bool) = serde_json::from_value(arg)?;
            verdict(
                (!matches!(
                    (status.as_deref(), supplied),
                    (Some("succeeded"), true) | (Some("failed" | "cancelled"), false)
                ))
                .then_some("INVALID_INPUT"),
            )
        }
        "revision" => {
            let (kind, [same_session, restricted @ ..]): (Option<String>, [bool; 6]) =
                serde_json::from_value(arg)?;
            verdict(
                if !matches!(
                    (kind.as_deref(), same_session),
                    (Some("branch"), false) | (Some("regenerate"), true)
                ) {
                    Some("INVALID_INPUT")
                } else if restricted.contains(&true) {
                    Some("UNSUPPORTED")
                } else {
                    None
                },
            )
        }
        "target" => {
            let [branch, same_question, empty, bound]: [bool; 4] = serde_json::from_value(arg)?;
            verdict((!bound || branch == same_question || (branch && !empty)).then_some("CONFLICT"))
        }
        "source" => {
            let [complete, restricted @ ..]: [bool; 7] = serde_json::from_value(arg)?;
            verdict(if !complete {
                Some("CONFLICT")
            } else if restricted.contains(&true) {
                Some("UNSUPPORTED")
            } else {
                None
            })
        }
        "share" => {
            let (complete, tasks): (bool, Vec<(bool, bool)>) = serde_json::from_value(arg)?;
            verdict(
                (!complete
                    || tasks
                        .into_iter()
                        .any(|(required, matches)| required && !matches))
                .then_some("NOT_FOUND"),
            )
        }
        "review" => {
            let (author, same_revision, same_reviewer, state, approve): (
                bool,
                bool,
                bool,
                String,
                bool,
            ) = serde_json::from_value(arg)?;
            let target = if approve { "approved" } else { "rejected" };
            match state.as_str() {
                _ if author => verdict(Some("DENIED")),
                _ if !same_revision => verdict(Some("CONFLICT")),
                "pending" => json!({"write":target}),
                current if current == target && same_reviewer => verdict(None),
                _ => verdict(Some("CONFLICT")),
            }
        }
        "file" => {
            let (reserved, invalid_name, valid_mime): (bool, bool, bool) =
                serde_json::from_value(arg)?;
            verdict((reserved || invalid_name || !valid_mime).then_some("INVALID_INPUT"))
        }
        "archive" => {
            let bytes: u64 = serde_json::from_value(arg)?;
            verdict((bytes > 16 * 1024 * 1024).then_some("TOO_LARGE"))
        }
        _ => anyhow::bail!("invalid delivery operation"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use Command::*;

    #[test]
    fn review_is_bound_to_the_revision_and_original_reviewer() {
        let review =
            |a, r, same, state: &str| call("review", json!([a, r, same, state, true])).unwrap();
        assert_eq!(review(true, true, false, "pending")["error"], "DENIED");
        assert_eq!(review(false, false, false, "pending")["error"], "CONFLICT");
        assert_eq!(review(false, true, false, "pending")["write"], "approved");
        assert_eq!(review(false, true, true, "approved"), json!({}));
        assert_eq!(review(false, true, false, "approved")["error"], "CONFLICT");
        assert_eq!(review(false, true, true, "rejected")["error"], "CONFLICT");
    }

    fn command(command: Command) -> TaskChange {
        TaskChange {
            command,
            status: Some("succeeded".into()),
            consumed: true,
            late: true,
            same_registration: true,
            same_status: true,
            same_result: true,
            same_input: true,
            same_answer: true,
            after_input: true,
            run_succeeded: true,
        }
    }

    #[test]
    fn deadlines_block_new_inputs_but_never_invalidate_a_replay() {
        for kind in [Register, Complete, Consume] {
            assert_eq!(command(kind).plan(), json!({}));
        }
        assert_eq!(
            TaskChange {
                status: None,
                ..command(Register)
            }
            .plan()["error"],
            "EXPIRED"
        );
        assert_eq!(
            TaskChange {
                consumed: false,
                ..command(Consume)
            }
            .plan()["error"],
            "EXPIRED"
        );
        assert_eq!(
            TaskChange {
                same_input: false,
                ..command(Consume)
            }
            .plan()["error"],
            "CONFLICT"
        );
        assert_eq!(
            TaskChange {
                status: Some("pending".into()),
                ..command(Complete)
            }
            .plan()["write"],
            "task.complete"
        );
    }

    #[test]
    fn confirm_cannot_retroactively_rewrite_a_delivery() {
        for task in [
            TaskChange {
                same_answer: false,
                ..command(Confirm)
            },
            TaskChange {
                after_input: false,
                ..command(Confirm)
            },
            TaskChange {
                consumed: false,
                ..command(Confirm)
            },
            TaskChange {
                run_succeeded: false,
                ..command(Confirm)
            },
            TaskChange {
                same_result: false,
                ..command(Confirm)
            },
        ] {
            assert_eq!(task.plan()["error"], "CONFLICT");
        }
        assert_eq!(command(Confirm).plan()["write"], "task.confirm");
    }

    #[test]
    fn references_never_confer_permission_to_share_or_copy_side_effects() -> Result<()> {
        assert_eq!(
            call("share", json!([true, [[false, false], [true, true]]]))?,
            json!({})
        );
        assert_eq!(
            call("share", json!([true, [[true, false]]]))?["error"],
            "NOT_FOUND"
        );
        for branch in [false, true] {
            let target = |same, empty, bound| call("target", json!([branch, same, empty, bound]));
            assert_eq!(target(!branch, true, true)?, json!({}));
            assert_eq!(target(branch, true, true)?["error"], "CONFLICT");
            assert_eq!(target(!branch, true, false)?["error"], "CONFLICT");
            assert_eq!(target(!branch, false, true)?["error"] == "CONFLICT", branch);
        }
        for i in 1..7 {
            let mut facts = [false; 7];
            facts[0] = true;
            facts[i] = true;
            assert_eq!(call("source", json!(facts))?["error"], "UNSUPPORTED");
        }
        Ok(())
    }
}
