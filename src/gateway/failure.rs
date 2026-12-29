//! Convert only known dispositions to public error codes.
use crate::policy::provider::{Failure, Hints, classify};
use serde_json::Value;
pub fn classify_error(status: u32, body: &Value) -> &'static str {
    let err = body
        .pointer("/response/error")
        .filter(|v| !v.is_null())
        .or_else(|| body.get("error").filter(|v| !v.is_null()))
        .unwrap_or(body);
    let mut hint = String::new();
    for val in [&err["code"], &err["type"], &err["message"], err] {
        if let Some(s) = val.as_str() {
            hint.push(' ');
            for c in s.chars().take(2048) {
                if matches!(c, '_' | '-' | ' ') {
                    if !hint.ends_with(' ') {
                        hint.push(' ');
                    }
                } else {
                    hint.push(c.to_ascii_lowercase());
                }
            }
        }
    }
    let has = |arr: &[&str]| arr.iter().any(|s| hint.contains(s));
    let quota = has(&[
        "insufficient quota",
        "insufficient balance",
        "insufficient credit",
        "insufficient funds",
        "exceed quota",
        "exceeded quota",
        "exceeded current quota",
        "exceed current quota",
        "exceed your quota",
        "exceeded your quota",
        "exceeded your current quota",
        "exceed your current quota",
        "out of credits",
        "payment required",
        "额度不足",
        "余额不足",
        "余额用尽",
        "额度用尽",
        "配额不足",
        "余额耗尽",
        "配额用尽",
        "额度耗尽",
        "配额耗尽",
        "配额已用完",
        "额度已用完",
        "余额已用完",
        "欠费",
    ]) || ["quota", "credit", "balance", "budget", "billing hard limit"]
        .iter()
        .any(|key| {
            hint.match_indices(key).any(|(i, _)| {
                let s = &hint[(i + key.len())..];
                [
                    " exceeded",
                    " exhausted",
                    " depleted",
                    " insufficient",
                    " too low",
                    " reached",
                ]
                .iter()
                .any(|p| s.starts_with(p))
            })
        });
    match classify(
        status,
        Hints {
            quota,
            auth: has(&[
                "invalid api key",
                "authentication error",
                "permission denied",
                "permission error",
                "unauthorized",
                "access denied",
            ]),
            context: has(&["context length exceeded", "context window exceeded"]),
            model: has(&["model not found", "unknown model"]),
            rate: has(&[
                "rate limit",
                "too many requests",
                "requests per minute",
                "tokens per minute",
                "限流",
                "请求过于频繁",
            ]),
            server: has(&["overloaded error", "server error"]),
        },
    ) {
        Failure::InvalidRequest => "INVALID_REQUEST",
        Failure::Auth => "AUTH",
        Failure::Quota => "QUOTA",
        Failure::UnknownModel => "UNKNOWN_MODEL",
        Failure::Context => "CONTEXT_WINDOW_EXCEEDED",
        Failure::Rate => "RATE_LIMIT",
        Failure::UnclassifiedLimit => "UNCLASSIFIED_LIMIT",
        Failure::Timeout => "TIMEOUT",
        Failure::Server => "SERVER",
        Failure::Transport => "TRANSPORT",
    }
}

#[cfg(test)]
#[test]
fn quota_signals_survive_nullable_error_wrappers() {
    for message in [
        "exceed quota",
        "exceeded quota",
        "exceed current quota",
        "exceeded current quota",
        "exceeded your current quota",
    ] {
        assert_eq!(classify_error(0, &Value::from(message)), "QUOTA");
    }
    for body in [
        serde_json::json!({"response":{"error":null},"error":{"type":"insufficient_quota"}}),
        serde_json::json!({"error":null,"code":"insufficient_quota"}),
    ] {
        assert_eq!(classify_error(429, &body), "QUOTA");
    }
}
