use super::{
    Protocol, Route,
    chat::{Chat, ChatStream},
    failure::classify_error,
    messages::{MessageStream, Messages},
    responses::{Responses, receipt},
    sse::{Decoder, Event},
};
use anyhow::{Result, bail, ensure};
use serde::Serialize;
use serde_json::{Value, json};

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Batch {
    /// Validated public events only. A null event denotes the legacy `[DONE]` marker.
    pub events: Vec<Value>,
    pub accepted: bool,
    pub terminal: bool,
    pub completed: bool,
    pub truncated: bool,
    pub receipt: Value,
    pub tool: Option<Value>,
    /// UTF-8 sizes in stream order. No reasoning, signatures or wire framing.
    pub output_bytes: Vec<(&'static str, usize)>,
    pub failure: Option<&'static str>,
}

impl Batch {
    fn measure(&mut self, kind: &'static str, value: &Value) {
        if let Some(text) = value.as_str().filter(|s| !s.is_empty()) {
            self.output_bytes.push((kind, text.len()));
        }
    }
}

enum Codec {
    Responses,
    Chat(Box<ChatStream>),
    Messages(Box<MessageStream>),
}

struct Active {
    codec: Codec,
    decoder: Decoder,
    response: Responses,
    tools: Vec<Value>,
    failure: Option<&'static str>,
}

/// Create a gateway for one host-authorized turn. The route is immutable.
/// Multiple tool exchanges reuse provider history; never share it across users.
pub struct Gateway {
    route: Route,
    chat: Chat,
    messages: Messages,
    active: Option<Active>,
}

impl Gateway {
    pub fn new(route: Route) -> Result<Self> {
        route.validate()?;
        Ok(Self {
            route,
            chat: Chat::default(),
            messages: Messages::default(),
            active: None,
        })
    }
    /// Call after the host has validated tool permissions, before sending any bytes.
    pub fn prepare(
        &mut self,
        mut body: Value,
        tools: Vec<Value>,
        instructions: &str,
        buffered: bool,
    ) -> Result<Value> {
        ensure!(self.active.is_none(), "exchange in progress");
        self.route.bind(&mut body, &tools)?;
        let effort = self.route.effort.as_deref();
        let codec = match self.route.protocol {
            Protocol::Responses => Codec::Responses,
            Protocol::ChatCompletions => {
                let (payload, stream) = self.chat.prepare(
                    &body,
                    &tools,
                    instructions,
                    self.route.official_openai,
                    effort,
                )?;
                body = payload;
                Codec::Chat(Box::new(stream))
            }
            Protocol::Messages => {
                body["system"] = instructions.into();
                let (payload, stream) = self.messages.prepare(
                    &body,
                    &tools,
                    self.route.thinking_mode.as_deref(),
                    effort,
                )?;
                body = payload;
                Codec::Messages(Box::new(stream))
            }
        };
        self.begin(codec, tools, buffered);
        Ok(body)
    }

    fn begin(&mut self, codec: Codec, tools: Vec<Value>, buffered: bool) {
        let mb = 1024 * 1024;
        let decoder = match codec {
            Codec::Messages(_) => Decoder::new(mb, 2 * mb),
            Codec::Responses if !buffered => Decoder::new(2 * mb, usize::MAX),
            _ => Decoder::new(2 * mb, 8 * mb),
        };
        self.active = Some(Active {
            codec,
            decoder,
            response: Responses::default(),
            tools,
            failure: None,
        });
    }

    /// Standalone decoder for a Messages stream already opened by an embedding host.
    pub fn decode_messages(names: Vec<String>) -> Self {
        let mut gateway = Self::new(Route::new("decoder", Protocol::Messages, 1)).unwrap();
        gateway.begin(
            Codec::Messages(Box::new(MessageStream::new(names, false))),
            vec![],
            false,
        );
        gateway
    }

    pub fn cancel(&mut self) {
        self.active = None;
    }

    /// A terminal batch closes the exchange immediately. Drop the HTTP reader
    /// at that point, even if the server leaves the connection open.
    pub fn feed(&mut self, chunk: &[u8]) -> Result<Batch> {
        self.read(Some(chunk))
    }
    pub fn finish(&mut self) -> Result<Batch> {
        self.read(None)
    }
    fn read(&mut self, chunk: Option<&[u8]>) -> Result<Batch> {
        let Some(mut active) = self.active.take() else {
            bail!("no active exchange")
        };
        let mut batch = Batch::default();
        if self.dispatch(&mut active, chunk, &mut batch).is_err() {
            batch.failure = Some(active.failure.unwrap_or("INVALID_REQUEST"));
            batch.events.clear();
            batch.output_bytes.clear();
            batch.tool = None;
        }
        let r = &active.response;
        batch.accepted = r.accepted && batch.failure.is_none();
        batch.completed = r.completed && batch.failure.is_none();
        batch.truncated = r.truncated;
        batch.terminal = r.ended || batch.failure.is_some();
        batch.receipt = match &active.codec {
            Codec::Messages(stream) => {
                batch.truncated |= stream.truncated();
                stream.receipt()
            }
            Codec::Chat(stream) if r.receipt.is_null() => receipt(&stream.receipt()),
            _ if r.receipt.is_null() => json!({}),
            _ => r.receipt.clone(),
        };
        if !batch.terminal {
            self.active = Some(active)
        }
        Ok(batch)
    }
    fn dispatch(
        &mut self,
        active: &mut Active,
        chunk: Option<&[u8]>,
        batch: &mut Batch,
    ) -> Result<()> {
        let mut rest = chunk.unwrap_or_default();
        while !active.response.ended
            && let Some(event) = active.decoder.next_event(&mut rest)?
        {
            if event.data.trim() == "[DONE]" {
                match &mut active.codec {
                    Codec::Chat(stream) => {
                        let frames = stream.end(self.route.allow_done, &mut self.chat)?;
                        self.emit(active, frames, batch)?;
                    }
                    Codec::Messages(_) => bail!("premature marker"),
                    Codec::Responses => {
                        active.response.completed = self.route.allow_done;
                        active.response.ended = true;
                        batch.events.push(Value::Null)
                    }
                }
            } else {
                self.event(active, event, batch)?;
            }
        }
        if chunk.is_none() && !active.response.ended {
            active.decoder.finish()?;
            if let Codec::Chat(stream) = &mut active.codec {
                let frames = stream.end(false, &mut self.chat)?;
                self.emit(active, frames, batch)?;
            }
            ensure!(active.response.ended, "missing terminal event");
        }
        Ok(())
    }
    fn event(&mut self, active: &mut Active, event: Event, batch: &mut Batch) -> Result<()> {
        let value: Value = serde_json::from_str(&event.data)?;
        ensure!(value.is_object(), "expected event object");
        let kind = value["type"].as_str();
        if matches!(kind, Some("error" | "response.failed"))
            || !value["error"].is_null()
            || value["response"]["status"] == "failed"
            || !value["response"]["error"].is_null()
        {
            active.failure = Some(classify_error(0, &value));
            if let Codec::Chat(stream) = &mut active.codec {
                let _ = stream.feed(value);
            } else {
                active.response.receipt = receipt(&value["response"]);
            }
            bail!("provider rejected exchange")
        }
        match &mut active.codec {
            Codec::Messages(stream) => {
                ensure!(
                    event
                        .name
                        .as_deref()
                        .is_none_or(|s| s.is_empty() || Some(s) == kind),
                    "mismatched event"
                );
                if kind == Some("content_block_delta")
                    && value["delta"]["type"] == "input_json_delta"
                {
                    batch.measure("tool", &value["delta"]["partial_json"]);
                }
                for public in stream.feed(value)? {
                    if public["type"] == "content_block_delta"
                        && public["delta"]["type"] == "text_delta"
                    {
                        batch.measure("text", &public["delta"]["text"]);
                    }
                    batch.events.push(public);
                }
                active.response.accepted = stream.started();
                if stream.done() {
                    let mut result = stream.finish(&mut self.messages)?;
                    if let Some(call) = result["calls"].get_mut(0) {
                        call["type"] = "tool_use".into();
                        batch.tool = Some(call.take());
                    }
                    active.response.ended = true;
                    active.response.completed = true;
                }
            }
            Codec::Chat(stream) => {
                let frames = stream.feed(value)?;
                self.emit(active, frames, batch)?;
            }
            Codec::Responses if kind != Some("ping") => self.emit(active, vec![value], batch)?,
            _ => (),
        }
        Ok(())
    }
    fn emit(&self, active: &mut Active, events: Vec<Value>, batch: &mut Batch) -> Result<()> {
        for value in events {
            active
                .response
                .accept(&value, &active.tools, self.route.strict_tools)?;
            match value["type"].as_str() {
                Some("response.output_text.delta") => batch.measure("text", &value["delta"]),
                Some(
                    "response.function_call_arguments.delta"
                    | "response.custom_tool_call_input.delta",
                ) => batch.measure("tool", &value["delta"]),
                _ => {}
            }
            batch.events.push(value);
        }
        Ok(())
    }
}

#[cfg(test)]
#[test]
fn terminal_usage_is_independent_of_trailing_transport_bytes() -> Result<()> {
    let mut gateway = Gateway::new(Route::new("fixture", Protocol::Responses, 32))?;
    let request = json!({"model":"fixture","input":"hi","stream":true});
    let event = json!({"type":"response.completed","response":{
        "status":"completed","usage":{"input_tokens":3,"output_tokens":1}
    }});
    let mut frame = format!("data: {event}\n\n").into_bytes();
    frame.push(0xff);
    for split in 0..=frame.len() {
        gateway.prepare(request.clone(), vec![], "", false)?;
        let first = gateway.feed(&frame[..split])?;
        let result = if first.terminal {
            first
        } else {
            gateway.feed(&frame[split..])?
        };
        assert!(result.completed);
        assert_eq!(result.receipt["usage"]["inputTokens"], 3);
    }
    gateway.prepare(request, vec![], "", false)?;
    assert_eq!(gateway.feed(&[0xff])?.failure, Some("INVALID_REQUEST"));
    Ok(())
}
