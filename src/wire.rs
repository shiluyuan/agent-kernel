use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::LazyLock};
use tokio::io::{AsyncBufRead, AsyncBufReadExt};

pub const FRAME_LIMIT: usize = 2 * 1024 * 1024;
pub async fn read_frame<R: AsyncBufRead + Unpin>(r: &mut R) -> Result<Option<Value>> {
    let mut frame = Vec::new();
    loop {
        let buf = r.fill_buf().await?;
        if buf.is_empty() {
            if frame.is_empty() {
                return Ok(None);
            }
            bail!("truncated frame");
        }
        let end = buf.iter().position(|b| *b == b'\n');
        let n = end.unwrap_or(buf.len());
        ensure!(frame.len() + n <= FRAME_LIMIT, "frame exceeds 2 MiB");
        frame.extend_from_slice(&buf[..n]);
        r.consume(n + usize::from(end.is_some()));
        if end.is_some() {
            return Ok(Some(serde_json::from_slice(&frame)?));
        }
    }
}
fn validator(s: &Value) -> jsonschema::Validator {
    jsonschema::validator_for(s).expect("bundled schema")
}
static METHODS: LazyLock<HashMap<String, jsonschema::Validator>> = LazyLock::new(|| {
    let s: Value =
        serde_json::from_str(include_str!("../docs/contracts/host-rpc.schema.json")).unwrap();
    let defs = s["$defs"].as_object().unwrap();
    let shared: serde_json::Map<_, _> = defs
        .iter()
        .filter(|(key, _)| !key.starts_with("params.") && !key.starts_with("result."))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    defs.iter()
        .filter(|(key, _)| key.starts_with("params.") || key.starts_with("result."))
        .map(|(key, value)| {
            let mut method = value.clone();
            method["$defs"] = Value::Object(shared.clone());
            (key.clone(), validator(&method))
        })
        .collect()
});
static EVENT: LazyLock<jsonschema::Validator> = LazyLock::new(|| {
    validator(
        &serde_json::from_str(include_str!("../docs/contracts/runtime-event.schema.json")).unwrap(),
    )
});
pub fn params(method: &str, v: &Value) -> bool {
    METHODS
        .get(&format!("params.{method}"))
        .is_some_and(|s| s.is_valid(v))
}
pub fn result(method: &str, v: &Value) -> bool {
    METHODS
        .get(&format!("result.{method}"))
        .is_some_and(|s| s.is_valid(v))
}
pub fn runtime(e: &Value) -> bool {
    EVENT.is_valid(e)
}
pub fn ok(id: &Value, result: Value) -> Value {
    json!({"jsonrpc":"2.0","id":id,"result":result})
}
pub fn error(id: &Value, code: i32, kind: &str, message: &str) -> Value {
    let retryable = matches!(kind, "registry_busy" | "backpressure");
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message,"data":{"kind":kind,"retryable":retryable}}})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn bounded_reader_handles_crlf_truncation_and_overflow() {
        let mut ok = &b"{\"v\":42}\r\nnull\n"[..];
        assert_eq!(read_frame(&mut ok).await.unwrap(), Some(json!({"v":42})));
        assert_eq!(read_frame(&mut ok).await.unwrap(), Some(Value::Null));
        assert_eq!(read_frame(&mut ok).await.unwrap(), None);
        let mut partial = &b"{}"[..];
        assert!(read_frame(&mut partial).await.is_err());
        let too_large = vec![b' '; FRAME_LIMIT + 1];
        assert!(read_frame(&mut too_large.as_slice()).await.is_err());
    }
    #[test]
    fn only_transient_rpc_errors_allow_retry_with_the_same_identity() {
        for kind in [
            "backpressure",
            "registry_busy",
            "replay_unavailable",
            "identity_conflict",
            "request_expired",
        ] {
            let frame = error(&json!("h:1"), -32001, kind, kind);
            assert_eq!(frame["id"], "h:1");
            assert_eq!(
                frame["error"]["data"]["retryable"],
                matches!(kind, "backpressure" | "registry_busy")
            );
        }
    }
    #[test]
    fn nested_event_contracts_and_host_answer_keys_remain_strict() {
        let mut event = json!({
            "eventVersion":1,"executionId":"e","epoch":"one","sessionId":"s","runId":"r",
            "scope":"run","runtimeSequence":"1","type":"approval.requested",
            "data":{"requestId":"q","title":"Export","options":[
                {"id":"yes","label":"Allow","effect":"allow","scope":"once"}
            ]}
        });
        assert!(runtime(&event));
        for (field, invalid) in [
            ("effect", "maybe"),
            ("scope", "all"),
            ("extra", "x"),
            ("id", "  "),
        ] {
            let option = &mut event["data"]["options"][0];
            let original = option.clone();
            option[field] = json!(invalid);
            assert!(!runtime(&event), "accepted {field}");
            event["data"]["options"][0] = original;
        }
        let mut reply = json!({
            "executionId":"e","epoch":"one","requestId":"q",
            "clientRequestId":"c","answers":{"topic":["a","b"]}
        });
        assert!(params("interaction.answer", &reply));
        for bad in [
            json!({"topic":["a","a"]}),
            json!({" ":"a"}),
            json!({"x":null}),
        ] {
            reply["answers"] = bad;
            assert!(!params("interaction.answer", &reply));
        }
    }

    #[test]
    fn child_attempts_and_revisions_require_safe_positive_numbers() {
        let mut event = json!({
            "eventVersion":1,"executionId":"e","epoch":"one","sessionId":"s","runId":"r",
            "scope":"run","runtimeSequence":"1","type":"delegation.observed",
            "data":{"nativeChildId":"c","phase":"updated","status":"running"}
        });
        assert!(runtime(&event));
        for key in ["attempt", "revision"] {
            for invalid in [json!(0), json!(-1), json!(1.5), json!(9007199254740992_u64)] {
                event["data"][key] = invalid;
                assert!(!runtime(&event));
            }
            event["data"][key] = json!(2);
            assert!(runtime(&event));
        }
    }

    #[test]
    fn example_trace_obeys_runtime_and_control_validators() {
        let spec = json!({"versions":[1],"requiredFeatures":["durable-ack"]});
        assert!(params("kernel.initialize", &spec));
        assert!(!params(
            "kernel.initialize",
            &json!({"versions":[1],"extra":true})
        ));
        assert!(!runtime(
            &json!({"type":"run.closed","data":{"outcome":"succeeded","cleanup":"unconfirmed"}})
        ));
    }
}
