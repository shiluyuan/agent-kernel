use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io,
    sync::{Arc, LazyLock, OnceLock},
    time::Duration,
};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt},
    sync::mpsc,
    time::timeout,
};

pub const FRAME_LIMIT: usize = 2 * 1024 * 1024;

// Stop serialization at the physical frame limit, including any pool envelope.
// Escaping a large string can otherwise allocate several times the limit.
struct FrameBuffer(Vec<u8>);
impl io::Write for FrameBuffer {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > FRAME_LIMIT - self.0.len() {
            return Err(io::Error::other("frame exceeds 2 MiB"));
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

// An immutable, complete JSON line. Only this handle is copied for replay.
// Share the allocation without copying the Vec into an Arc<[u8]> or exposing
// the payload via Debug.
#[derive(Clone)]
pub(crate) struct Frame(Arc<Encoded>);
struct Encoded {
    line: Box<[u8]>,
    payload_len: usize,
}
impl Frame {
    pub(crate) fn encode(value: &Value) -> Result<Self> {
        Self::encode_with_prefix(value, &[])
    }
    fn encode_with_prefix(value: &Value, prefix: &[u8]) -> Result<Self> {
        use io::Write;

        let mut buf = FrameBuffer(Vec::with_capacity(256));
        buf.write_all(prefix)?;
        serde_json::to_writer(&mut buf, value)?;
        let payload_len = buf.0.len() - prefix.len();
        if !prefix.is_empty() {
            buf.write_all(b"}")?;
        }
        buf.0.reserve_exact(1);
        buf.0.push(b'\n');
        Ok(Self(Arc::new(Encoded {
            line: buf.0.into_boxed_slice(),
            payload_len,
        })))
    }
    pub(crate) fn as_bytes(&self) -> &[u8] {
        &self.0.line
    }
    // Journal accounting is per v1 connection and excludes the envelope and LF.
    pub(crate) fn payload_len(&self) -> usize {
        self.0.payload_len
    }
    #[cfg(test)]
    pub(crate) fn json(&self) -> Value {
        serde_json::from_slice(self.as_bytes()).unwrap()
    }
}

#[derive(Clone)]
pub(crate) struct Output {
    tx: mpsc::Sender<Frame>,
    prefix: Arc<[u8]>,
}
impl Output {
    pub(crate) fn new(tx: mpsc::Sender<Frame>, channel: Option<&str>) -> Self {
        let prefix = match channel {
            Some(id) => format!(r#"{{"channel":{},"frame":"#, json!(id))
                .into_bytes()
                .into(),
            None => Arc::default(),
        };
        Self { tx, prefix }
    }
    pub(crate) fn encode(&self, value: &Value) -> Result<Frame> {
        Frame::encode_with_prefix(value, &self.prefix)
    }
    pub(crate) async fn reserve(&self) -> Result<mpsc::Permit<'_, Frame>> {
        self.tx.reserve().await.context("host output closed")
    }
    /// Best-effort notifications only. Never drop an event or RPC response.
    pub(crate) fn try_send(&self, value: Value) -> Result<()> {
        self.tx
            .try_reserve()
            .context("host output unavailable")?
            .send(self.encode(&value)?);
        Ok(())
    }
    pub(crate) async fn send(&self, value: Value) -> Result<()> {
        self.reserve().await?.send(self.encode(&value)?);
        Ok(())
    }
}

pub(crate) async fn write_frames<W: AsyncWrite + Unpin>(
    mut output: W,
    mut rx: mpsc::Receiver<Frame>,
    stalled: &'static str,
) -> Result<()> {
    while let Some(frame) = rx.recv().await {
        timeout(Duration::from_secs(5), async {
            output.write_all(frame.as_bytes()).await?;
            output.flush().await
        })
        .await
        .context(stalled)??;
    }
    Ok(())
}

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
// A short-lived client typically uses only four methods. Keep just one copy
// of the shared definitions and never cache an untrusted method name.
struct Contracts {
    shared: Value,
    methods: HashMap<String, (Value, OnceLock<jsonschema::Validator>)>,
}

impl Contracts {
    fn load() -> Self {
        let mut schema: Value =
            serde_json::from_str(include_str!("../docs/contracts/host-rpc.schema.json")).unwrap();
        let Value::Object(defs) = schema["$defs"].take() else {
            panic!("missing RPC definitions")
        };
        let mut shared = serde_json::Map::new();
        let mut methods = HashMap::new();
        for (key, value) in defs {
            if key.starts_with("params.") || key.starts_with("result.") {
                methods.insert(key, (value, OnceLock::new()));
            } else {
                shared.insert(key, value);
            }
        }
        Self {
            shared: Value::Object(shared),
            methods,
        }
    }

    fn get(&self, key: &str) -> Option<&jsonschema::Validator> {
        let (schema, compiled) = self.methods.get(key)?;
        Some(compiled.get_or_init(|| {
            let mut method = schema.clone();
            method["$defs"] = self.shared.clone();
            validator(&method)
        }))
    }
}

static METHODS: LazyLock<Contracts> = LazyLock::new(Contracts::load);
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
    let mut frame = json!({"jsonrpc":"2.0","id":id});
    frame["result"] = result;
    frame
}
pub fn error(id: &Value, code: i32, kind: &str, message: &str) -> Value {
    let retryable = matches!(kind, "registry_busy" | "backpressure");
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message,"data":{"kind":kind,"retryable":retryable}}})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rpc_compiles_only_known_methods_on_first_use() {
        let contracts = Contracts::load();
        let compiled = || {
            contracts
                .methods
                .values()
                .filter(|(_, v)| v.get().is_some())
                .count()
        };
        assert_eq!(compiled(), 0);
        assert!(contracts.get("params.made-up").is_none());
        let first = contracts.get("params.kernel.initialize").unwrap();
        assert!(std::ptr::eq(
            first,
            contracts.get("params.kernel.initialize").unwrap()
        ));
        assert_eq!(compiled(), 1);
        // Detect a broken bundled schema even for rarely used endpoints.
        for key in contracts.methods.keys() {
            contracts.get(key).unwrap();
        }
        assert_eq!(compiled(), contracts.methods.len());
    }

    #[tokio::test]
    async fn writer_preserves_whole_lines_across_partial_writes() {
        let (tx, rx) = mpsc::channel(2);
        let channel = "quoted\"\\\n";
        let payload = json!({"jsonrpc":"2.0", "result":"文字\n🚀"});
        let control = json!({"retire":true});
        Output::new(tx.clone(), Some(channel))
            .send(payload.clone())
            .await
            .unwrap();
        tx.send(Frame::encode(&control).unwrap()).await.unwrap();
        drop(tx);
        let (write, read) = tokio::io::duplex(3);
        let task = tokio::spawn(write_frames(write, rx, "writer stalled"));
        let mut reader = tokio::io::BufReader::new(read);
        assert_eq!(
            read_frame(&mut reader).await.unwrap(),
            Some(json!({"channel":channel, "frame":payload}))
        );
        assert_eq!(read_frame(&mut reader).await.unwrap(), Some(control));
        assert!(read_frame(&mut reader).await.unwrap().is_none());
        task.await.unwrap().unwrap();
    }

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
