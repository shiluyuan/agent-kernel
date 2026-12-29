use super::call;
use serde_json::{Value, json};

#[test]
fn history_charges_title_separator_and_complete_pairs_before_summarizing() {
    let window = json!({
        "maxBytes":100, "maxMessages":6,"prior":9,"pairs":[31,31,31],
        "memories":1,"noteBytes":12,"titleBytes":25,"summaryBytes":4,"summarize":true,
    });
    let read = |arg| call("window", arg).unwrap();
    assert_eq!(
        read(window.clone()),
        json!({
            "keptTurns":2, "messages":6, "omittedTurns":0,"summarizedTurns":7,"memories":1
        })
    );
    let mut narrow = window;
    narrow["maxBytes"] = 99.into();
    assert_eq!(read(narrow.clone())["keptTurns"], 1);
    narrow["summarize"] = Value::Null;
    assert_eq!(read(narrow.clone())["keptTurns"], 2);
    narrow["prior"] = 1.into();
    assert!(read(narrow)["range"].is_string());
}

#[test]
fn pool_modes_follow_driver_support_and_one_use_grants() {
    let wire = call("wire", Value::Null).unwrap();
    let modes = &wire["strategies"];
    assert!(modes.get("acp-v1").is_none());
    assert!(modes["claude"]["allowed"].get("shared").is_none());
    assert_eq!(modes["dsh"]["allowed"]["shared"]["steering"], "ephemeral");
    assert_eq!(modes["codex"]["allowed"]["shared"]["steering"], "shared");
    assert_eq!(modes["codex"]["allowed"]["session"]["dynamic"], "ephemeral");
    for op in ["pool", "server"] {
        let bad = json!({"maxWorkers":1,"maxIdleWorkers":2});
        assert!(call(op, bad).unwrap()["error"].is_string());
        assert!(call(op, json!({"waitMs":null})).unwrap()["error"].is_string());
    }
    let pool = call("pool", json!({"maxActive":17,"maxWorkers":3})).unwrap();
    assert_eq!(pool["idle"], 3);
    assert_eq!(pool["init"][2], 17);
    assert!(call("pool", json!({"maxActive":2,"maxPerOwner":3})).unwrap()["error"].is_string());
}

#[test]
fn local_export_must_be_unique_and_bounded() {
    for facts in [
        json!([0, false, false, 0]),
        json!([2, true, true, 0]),
        json!([1, true, true, 15]),
    ] {
        assert!(call("mcpPage", facts).unwrap()["error"].is_string());
    }
    assert!(
        call("mcpPage", json!([1, false, false, 15]))
            .unwrap()
            .is_null()
    );
    assert!(
        call("mcpInput", json!([["string", 2048], ["number", "integer"]]))
            .unwrap()
            .is_null()
    );
    for facts in [json!([["string", 2049]]), json!([["integer", "number"]])] {
        assert!(call("mcpInput", facts).unwrap()["error"].is_string());
    }
}

#[test]
fn clients_reject_invalid_timer_values_and_untrusted_continuations() {
    for facts in [
        json!([0, 1]),
        json!([1, 2147483648u64]),
        json!([1, 1, 86400001]),
    ] {
        assert!(call("timeouts", facts).unwrap()["range"].is_string());
    }
    assert!(call("timeouts", json!([1, 1, 86400000])).unwrap().is_null());
    let native = call(
        "continuation",
        json!({"roles":[true],"bytes":24,"start":[false,true,false]}),
    )
    .unwrap();
    assert_eq!(native["code"], "RUNTIME_NATIVE_RESUME_FORBIDDEN");
}

#[test]
fn workflow_versions_do_not_share_control_or_checkpoint_fields() {
    let opts = |version, limited, extending, resuming| {
        call(
            "workflow",
            json!({
                "version":version,"callbacks":true,"timeout":1,"concurrency":64,
                "limited":limited,"extending":extending,"resuming":resuming
            }),
        )
        .unwrap()
    };
    assert!(opts(1, true, false, false).is_null());
    assert!(opts(2, false, true, true).is_null());
    assert_eq!(
        opts(1, false, false, false)["step"],
        json!(["id", "dependsOn"])
    );
    let identity: Value = "operationId".into();
    assert!(
        opts(2, false, false, true)["fixed"]
            .as_array()
            .unwrap()
            .contains(&identity)
    );
    assert!(
        !opts(2, false, true, false)["fixed"]
            .as_array()
            .unwrap()
            .contains(&identity)
    );
}
