//! One trusted host and one immutable provider route per stdio session.
use agent_kernel::gateway::{Batch, Gateway, Route};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::{self, BufRead, Cursor, Read, Write};

const MAX_LINE: usize = 16 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Command {
    Open {
        route: Route,
    },
    Prepare {
        body: Value,
        #[serde(default)]
        tools: Vec<Value>,
        #[serde(default)]
        instructions: String,
        #[serde(default)]
        buffered: bool,
    },
    Feed {
        base64: String,
    },
    Finish {},
    Cancel {},
}

#[derive(Serialize)]
#[serde(untagged)]
enum Output {
    Ack(bool),
    Request(Value),
    Batch(Batch),
}

#[derive(Serialize)]
struct Success {
    ok: bool,
    result: Output,
}

#[derive(Default)]
struct Session {
    gateway: Option<Gateway>,
    active: bool,
}

impl Session {
    fn command(&mut self, line: &[u8]) -> Result<Output, &'static str> {
        let cmd: Command = serde_json::from_slice(line).map_err(|_| "INVALID_COMMAND")?;
        if let Command::Open { route } = cmd {
            if self.gateway.is_some() {
                return Err("INVALID_STATE");
            }
            self.gateway = Some(Gateway::new(route).map_err(|_| "INVALID_ROUTE")?);
            return Ok(Output::Ack(true));
        }

        let gateway = self.gateway.as_mut().ok_or("INVALID_STATE")?;
        let batch = match cmd {
            Command::Prepare {
                body,
                tools,
                instructions,
                buffered,
            } if !self.active => {
                let request = gateway
                    .prepare(body, tools, &instructions, buffered)
                    .map_err(|_| "INVALID_REQUEST")?;
                self.active = true;
                return Ok(Output::Request(request));
            }
            Command::Feed { base64 } if self.active => {
                let chunk = STANDARD.decode(base64).map_err(|_| "INVALID_BASE64")?;
                gateway.feed(&chunk)
            }
            Command::Finish {} if self.active => gateway.finish(),
            Command::Cancel {} if self.active => {
                gateway.cancel();
                self.active = false;
                return Ok(Output::Ack(true));
            }
            _ => return Err("INVALID_STATE"),
        }
        .map_err(|_| "INVALID_STATE")?;
        self.active = !batch.terminal;
        Ok(Output::Batch(batch))
    }
}

pub fn run() -> anyhow::Result<()> {
    serve(io::stdin().lock(), io::stdout().lock(), MAX_LINE)?;
    Ok(())
}

fn serve(mut input: impl BufRead, mut output: impl Write, limit: usize) -> io::Result<()> {
    let mut session = Session::default();
    let mut line = Vec::new();
    // Serialize into a bounded slice before writing any part of the reply.
    let mut reply = vec![0; limit];
    loop {
        line.clear();
        let n = input
            .by_ref()
            .take(limit as u64)
            .read_until(b'\n', &mut line)?;
        if n == 0 {
            return Ok(());
        }
        let result = if line.ends_with(b"\n") {
            session.command(&line)
        } else if n == limit {
            input.skip_until(b'\n')?;
            Err("LINE_TOO_LARGE")
        } else {
            Err("TRUNCATED_COMMAND")
        };
        let mut close = false;
        match result {
            Ok(result) => {
                let mut cursor = Cursor::new(&mut reply[..limit - 1]);
                if serde_json::to_writer(&mut cursor, &Success { ok: true, result }).is_ok() {
                    let len = cursor.position() as usize;
                    output.write_all(&reply[..len])?;
                } else {
                    // The adapter may already have advanced private history.
                    output.write_all(br#"{"ok":false,"error":"REPLY_TOO_LARGE"}"#)?;
                    close = true;
                }
            }
            Err(code) => serde_json::to_writer(&mut output, &json!({"ok":false,"error":code}))?,
        }
        output.write_all(b"\n")?;
        output.flush()?;
        if close {
            return Ok(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OPEN: &str =
        r#"{"op":"open","route":{"protocol":"responses","model":"m","maxTokens":9}}"#;
    const PREPARE: &str = r#"{"op":"prepare","body":{"model":"m","stream":true,"input":"hello"}}"#;

    #[derive(Default)]
    struct Pipe {
        bytes: Vec<u8>,
        responses: Vec<Value>,
    }
    impl Write for Pipe {
        fn write(&mut self, data: &[u8]) -> io::Result<usize> {
            self.bytes.extend_from_slice(data);
            Ok(data.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            assert_eq!(self.bytes.last(), Some(&b'\n'));
            self.responses.push(serde_json::from_slice(&self.bytes)?);
            self.bytes.clear();
            Ok(())
        }
    }

    fn run(input: &[u8], limit: usize) -> Vec<Value> {
        let mut pipe = Pipe::default();
        serve(io::BufReader::with_capacity(7, input), &mut pipe, limit).unwrap();
        assert!(pipe.bytes.is_empty());
        assert!(!json!(pipe.responses).to_string().contains("PRIVATE"));
        pipe.responses
    }

    fn feed(data: &[u8]) -> String {
        json!({"op":"feed","base64":STANDARD.encode(data)}).to_string()
    }

    #[test]
    fn flushes_one_batch_per_chunk_and_rejects_reentry() {
        let delta = "data: {\"type\":\"response.output_text.delta\",\"delta\":\"你好\"}\n\n";
        let split = delta.find('你').unwrap() + 1;
        let done = feed(b"data: {\"type\":\"response.completed\",\"response\":{\"id\":\"r\"}}\n\n");
        let commands = [
            PREPARE,
            OPEN,
            OPEN,
            PREPARE,
            PREPARE,
            &feed(&delta.as_bytes()[..split]),
            r#"{"op":"feed","base64":"PRIVATE!"}"#,
            &feed(&delta.as_bytes()[split..]),
            &done,
            r#"{"op":"finish"}"#,
        ];
        let out = run((commands.join("\n") + "\n").as_bytes(), 1024);
        assert_eq!(out.len(), commands.len());
        for i in [0, 2, 4, 9] {
            assert_eq!(out[i], json!({"ok":false,"error":"INVALID_STATE"}));
        }
        assert_eq!(out[1], json!({"ok":true,"result":true}));
        assert_eq!(out[3]["result"]["max_output_tokens"], 9);
        assert_eq!(out[5]["result"]["events"], json!([]));
        assert_eq!(out[6]["error"], "INVALID_BASE64");
        assert_eq!(out[7]["result"]["events"][0]["delta"], "你好");
        assert_eq!(out[7]["result"]["terminal"], false);
        assert_eq!(out[8]["result"]["completed"], true);
    }

    #[test]
    fn cancellation_and_stream_errors_release_only_the_exchange() {
        let error = feed(b"data: {\"type\":\"error\",\"error\":{\"code\":\"invalid_api_key\",\"message\":\"PRIVATE\"}}\n\n");
        let commands = [
            OPEN,
            r#"{"op":"prepare","body":{"model":"PRIVATE","stream":true}}"#,
            PREPARE,
            &feed(b"data: PRIVATE"),
            r#"{"op":"cancel"}"#,
            PREPARE,
            &error,
            PREPARE,
            r#"{"op":"finish"}"#,
        ];
        let out = run((commands.join("\n") + "\n").as_bytes(), 1024);
        assert_eq!(out[1]["error"], "INVALID_REQUEST");
        assert_eq!(out[4]["result"], true);
        assert_eq!(out[6]["result"]["failure"], "AUTH");
        assert_eq!(out[8]["result"]["failure"], "INVALID_REQUEST");
    }

    #[test]
    fn malformed_lines_recover_and_incomplete_last_line_is_never_executed() {
        let mut input = b"\xffPRIVATE\n{\"op\":\"finish\",\"PRIVATE\":true}\n".to_vec();
        input.extend_from_slice(&[b'x'; 2048]);
        input.extend_from_slice(format!("{OPEN}\n{OPEN}\r\n{PREPARE}").as_bytes());
        let out = run(&input, 128);
        assert_eq!(out.len(), 5);
        assert_eq!(out[0]["error"], "INVALID_COMMAND");
        assert_eq!(out[1]["error"], "INVALID_COMMAND");
        assert_eq!(out[2]["error"], "LINE_TOO_LARGE");
        assert_eq!(out[3]["result"], true);
        assert_eq!(out[4]["error"], "TRUNCATED_COMMAND");
    }

    #[test]
    fn oversized_reply_is_atomic_and_ends_the_session() {
        let input = format!("{OPEN}\n{PREPARE}\n{}\n{PREPARE}\n", feed(b":\n\n"));
        let out = run(input.as_bytes(), 128);
        assert_eq!(out.len(), 3);
        assert_eq!(out[2], json!({"ok":false,"error":"REPLY_TOO_LARGE"}));
    }
}
