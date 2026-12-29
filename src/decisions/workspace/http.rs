//! Only the public response vocabulary and route shapes are shared.
//! No URL, header, body or principal is received by this module.
use serde_json::{Value, json};

pub fn contract() -> Value {
    let host = json!({
        "DENIED":403, "BUSY":409, "STALE_LEASE":409, "CONFLICT":409, "BAD_CURSOR":409,
        "INVALID":400, "INVALID_INPUT":400, "TOO_LARGE":413, "CLOSED":503
    });
    // Host errors have a narrower public vocabulary. In particular, a
    // storage NOT_FOUND must not reveal whether a hidden session exists.
    let mut workspace = host.clone();
    for (code, status) in [("NOT_FOUND", 404), ("UNSUPPORTED", 422), ("EXPIRED", 410)] {
        workspace[code] = status.into();
    }
    json!({
        "host":host,"workspace":workspace,
        "requestBytes":65536, "heartbeat":15000, "requestIdChars":512,
        "commands":{
            "/run":{"action":"run","method":"start","status":202,"ids":["clientRequestId"]},
            "/cancel":{"action":"cancel","method":"cancel","status":200,"ids":["runId"]},
            "/resolve":{"action":"resolve","method":"resolve","status":200,"ids":["runId","clientRequestId"]}
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn workspace_error_codes_do_not_escape_through_host() {
        let rules = contract();
        assert_eq!(rules["host"].as_object().unwrap().len(), 9);
        for name in ["NOT_FOUND", "UNSUPPORTED", "EXPIRED"] {
            assert!(rules["host"].get(name).is_none());
            assert!(rules["workspace"][name].is_number());
        }
        assert_eq!(rules["commands"]["/run"]["status"], 202);
        assert!(rules["commands"].get("/constructor").is_none());
    }
}
