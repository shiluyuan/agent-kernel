use super::*;

fn graph_input() -> Value {
    json!({
        "nodes":[
            {"issues":[], "requires":[1]},
            {"issues":[], "requires":[2]},
            {"issues":[], "requires":[]}
        ]
    })
}

#[test]
fn reverse_order_chain_handles_cycles_and_combines_causes() {
    let mut input = graph_input();
    input["nodes"][1]["requires"] = json!([null, 0, 2]);
    input["nodes"][2]["issues"] = json!([2, 1]);
    let report = call("evaluate", input).unwrap();
    assert_eq!(report["flags"], json!([4, 7, 0]));
    assert_eq!(report["states"], json!([0, 0, 1]));
}

#[test]
fn managed_selection_requires_full_closure_before_authorization() {
    let mut input = graph_input();
    input["selection"] = json!({"selected":[0], "explicit":false, "expected":[3,3,3]});
    assert_eq!(
        call("evaluate", input.clone()).unwrap()["selected"],
        json!([0])
    );
    input["selection"]["explicit"] = json!(true);
    for (selected, error) in [
        (json!([0]), "CONFLICT"),
        (json!([0, 1]), "CONFLICT"),
        (json!([2, 2]), "INVALID_CAPABILITIES"),
        (json!([null]), "CAPABILITY_NOT_FOUND"),
    ] {
        input["selection"]["selected"] = selected;
        assert_eq!(call("evaluate", input.clone()).unwrap()["error"], error);
    }
    input["selection"]["selected"] = json!([2, 0, 1]);
    assert_eq!(
        call("evaluate", input.clone()).unwrap()["selected"],
        json!([0, 1, 2])
    );
    input["selection"]["expected"][1] = json!(2);
    assert_eq!(
        call("evaluate", input).unwrap()["error"],
        "INVALID_CAPABILITIES"
    );
}

#[test]
fn one_provider_can_export_several_tools_but_distinct_providers_conflict() {
    let report = call(
        "extensions",
        json!([
            {"enabled":true, "available":true, "provides":[], "requires":[10,11,12,13]},
            {"enabled":true, "available":true, "provides":[10,10,11,12], "requires":[]},
            {"enabled":false, "available":false, "provides":[12], "requires":[]}
        ]),
    )
    .unwrap();
    assert_eq!(report, json!([[12, [1]], [0, []], [1, []]]));
}

#[test]
fn disabled_is_reversible_only_when_it_is_the_only_blocker() {
    for (facts, expected) in [
        (json!([true, false, true, [true]]), true),
        (json!([true, true, false, [true, false]]), false),
        (json!([true, false, false, []]), false),
        (json!([false, false, false, [false]]), true),
    ] {
        assert_eq!(call("toggle", facts).unwrap(), expected);
    }
}

#[test]
fn registry_checks_the_exact_runtime_and_first_matching_catalog_row() {
    let input = json!({
        "runtime":[1,2], "runtimes":[[1,0,true,[10,11,12]],[1,2,true,[11]]],
        "tools":[[20,10],[20,11]], "skills":[30], "skills_capability":12,
        "extensions":[[40,false],[40,true]],
        "requested":[[11,10],[20],[30],[40]]
    });
    assert_eq!(
        call("registry", input).unwrap(),
        json!([
            ["capability_unavailable", 0, 1],
            ["tool_unavailable", 1, 0],
            ["skill_unavailable", 2, 0],
            ["extension_unavailable", 3, 0]
        ])
    );
}
