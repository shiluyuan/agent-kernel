//! Native workflow recovery without a JS runtime. A host commits the proposal
//! before dispatch. A prior side effect is queried by its original operation ID.
//! The in-memory store here models one writer and one immutable plan.
use agent_kernel::policy::workflow::{
    Action, Checkpoint, Error, Execution, Limits, Plan, Row, Status, Step,
};

fn plan() -> Result<Plan, Error> {
    Plan::compile(
        vec![
            Step::default(),
            Step {
                parents: vec![0],
                ..Step::default()
            },
        ],
        Limits {
            steps: Some(2),
            ..Limits::default()
        },
        0,
    )
}

fn main() -> Result<(), Error> {
    // A real product scopes these IDs to the owner, workflow and plan version.
    let operations = ["case42/v1/review", "case42/v1/summary"];
    let mut receipts = std::collections::HashMap::new();
    let mut saved = None;
    let mut revision = 0;
    let mut lookups = 0;
    let mut execution = Execution::new(plan()?, None, 1, true, None)?;
    loop {
        match execution.poll(0)? {
            Action::Save { expected } => {
                if expected != revision {
                    return execution.acknowledge(expected, false);
                }
                // Persist rows and increment revision in the same transaction.
                revision += 1;
                saved = Some(Checkpoint {
                    revision,
                    cancelled: execution.cancelled(),
                    reason: execution.reason(),
                    rows: execution
                        .states()
                        .iter()
                        .enumerate()
                        .map(|(i, state)| Row {
                            state: *state,
                            decision_revision: execution.decision_revision(i),
                            has_result: false,
                        })
                        .collect(),
                });
                execution.acknowledge(expected, true)?;
            }
            Action::Run(i) => {
                let id = operations[i];
                assert_eq!(
                    saved.as_ref().unwrap().rows[i].state.status,
                    Status::Running
                );
                assert!(receipts.insert(id, Status::Succeeded).is_none());
                if i == 0 {
                    // Lose the callback after the external operation succeeded.
                    // The replacement owner only has the last saved checkpoint.
                    execution = Execution::new(plan()?, saved.take(), 1, true, None)?;
                } else {
                    execution.complete(i, receipts[id])?;
                }
            }
            Action::Reconcile(i) => {
                lookups += 1;
                let prior = receipts
                    .get(operations[i])
                    .copied()
                    .unwrap_or(Status::Unconfirmed);
                execution.complete(i, prior)?;
            }
            Action::Done => break,
            Action::Wait | Action::Abort => unreachable!("synchronous example without a deadline"),
        }
    }
    assert_eq!(execution.status(), Status::Succeeded);
    assert_eq!(receipts.len(), 2);
    assert_eq!(lookups, 1);
    println!("2 distinct operations, 1 read-only reconciliation, revision {revision}");
    Ok(())
}
