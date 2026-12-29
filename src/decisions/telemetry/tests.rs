use super::*;

#[test]
fn sequence_numbers_are_unsigned_decimal_and_never_wrap() -> Result<()> {
    let mut state = State {
        through: u64::MAX - 1,
        ..State::default()
    };
    for bad in ["+1", "01", "0", "18446744073709551616"] {
        assert_eq!(state.call("observe", json!({"sequence":bad}))?, "sequence");
    }
    let seq = json!({"sequence":u64::MAX.to_string()});
    assert!(state.call("observe", seq.clone())?.is_null());
    assert_eq!(state.through, u64::MAX);
    assert_eq!(state.call("observe", seq)?, false);
    Ok(())
}

#[test]
fn interleaved_half_surrogates_stay_with_their_message() -> Result<()> {
    let mut state = State::default();
    let part = |n: u32, id: &str, unit: u16| {
        json!({"sequence":n.to_string(),"run":true,
        "type":"reasoning.delta","messageId":id,"units":[unit]})
    };
    assert!(state.call("observe", part(1, "a", 0xd83d))?.is_null());
    assert!(state.call("observe", part(2, "b", 0xd83c))?.is_null());
    assert_eq!(state.call("observe", part(3, "a", 0xde00))?["text"], "😀");
    assert_eq!(state.call("observe", part(4, "b", 0xdf3f))?["text"], "🌿");
    Ok(())
}

#[test]
fn a_context_gauge_cannot_override_baseline_or_revision() {
    let mut meter = meter::Meter::new(&json!({
        "model":"sample","sessionBaseline":{"input":"1","output":"0"},
        "price":{"currency":"USD","model":"sample","version":"1",
            "perMillion":{"input":"0.000000000001","output":"0"}}
    }))
    .unwrap();
    let observation = |revision, counts: Value| {
        json!({
            "observationId":"first","scope":"session","mode":"cumulative","revision":revision,"counts":counts
        })
    };
    meter.record(&observation(99, json!({"contextUsed":"100"})));
    meter.record(&observation(2, json!({"input":"2","output":"0"})));
    meter.record(&observation(1, json!({"input":"0","output":"0"})));
    assert_eq!(meter.report(false)["cost"], "0.000000000000000001");
    meter.record(&observation(3, json!({"input":"0","output":"0"})));
    assert_eq!(meter.report(false)["costIssue"], "counter_reset");
}
