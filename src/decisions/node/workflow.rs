//! Validate the public v1/v2 envelope before handing numeric rows to the
//! dedicated workflow engine. No step IDs, receipts or callbacks are needed.
use serde_json::{Value, json};

pub fn schema() -> Value {
    json!({
        "options":["id","version","steps","run","save","resume","extendFrom","reconcile","concurrency",
            "cancelTimeoutMs","planVersion","approvalDecision","maxSteps","maxCost","deadlineMs"],
        "when":["stepId","outcome"],
        "decision":["operationId","revision","decision"],
        "statuses":["pending","running","succeeded","failed","cancelled","unconfirmed","skipped","blocked"],
        "approvals":["pending","approved","denied"],
        "reasons":["step-limit","cost-limit","deadline"],
        "outcomes":["succeeded","failed","cancelled","unconfirmed"],
        "conditions":["succeeded","failed"],"decisions":["approve","deny"],
        "lease":["executionId","epoch","sessionId","runId"]
    })
}

pub fn validate(input: Value) -> Value {
    let invalid = Value::Null;
    if input["callbacks"] != true {
        return invalid;
    }
    if !input["concurrency"]
        .as_u64()
        .is_some_and(|n| (1..=64).contains(&n))
        || !input["timeout"]
            .as_u64()
            .is_some_and(|n| (1..=2_147_483_647).contains(&n))
    {
        return json!({"range":"Invalid workflow concurrency or cancelTimeoutMs"});
    }
    let controlled = match input["version"].as_u64() {
        Some(1) if input["limited"] == false => false,
        Some(2) => true,
        _ => return invalid,
    };
    if input["extending"] == true && (!controlled || input["resuming"] == true) {
        return invalid;
    }
    let mut step = vec!["id", "dependsOn"];
    let mut header = vec![
        "schemaVersion",
        "id",
        "version",
        "revision",
        "cancelled",
        "status",
        "steps",
    ];
    let mut row = vec!["id", "operationId", "dependsOn", "resultRef", "status"];
    let mut fixed = vec!["id"];
    if controlled {
        step.extend(["approval", "when", "repeat", "cost"]);
        header.extend(["planVersion", "planHash", "stopReason"]);
        row.extend([
            "sourceId",
            "iteration",
            "cost",
            "when",
            "approval",
            "decisionRevision",
        ]);
        fixed.extend(["sourceId", "iteration", "cost"]);
    }
    if input["extending"] != true {
        fixed.push("operationId");
    }
    json!({"controlled":controlled,"header":header,"step":step,"row":row,"fixed":fixed})
}
