//! Event order and IDs for a single Responses-compatible stream.

use super::opaque_id;
use serde_json::{Value, json};

pub(super) struct Events {
    pub id: String,
    item: String,
    sequence: u64,
}

impl Events {
    pub fn new() -> Self {
        Self {
            id: format!("resp_{}", opaque_id()),
            item: format!("msg_{}", opaque_id()),
            sequence: 0,
        }
    }

    fn send(&mut self, out: &mut Vec<Value>, kind: &str, mut fields: Value) {
        fields["type"] = format!("response.{kind}").into();
        fields["sequence_number"] = self.sequence.into();
        self.sequence += 1;
        out.push(fields);
    }

    fn response(&self, mut receipt: Value, status: &str) -> Value {
        receipt["id"] = self.id.clone().into();
        receipt["object"] = "response".into();
        receipt["status"] = status.into();
        receipt["output"] = json!([]);
        receipt
    }

    pub fn start(&mut self, out: &mut Vec<Value>, receipt: &Value) {
        if self.sequence == 0 {
            let response = self.response(receipt.clone(), "in_progress");
            self.send(out, "created", json!({"response":response}));
        }
    }

    fn content_event(&mut self, out: &mut Vec<Value>, kind: &str, mut fields: Value) {
        fields["item_id"] = self.item.clone().into();
        fields["output_index"] = 0.into();
        fields["content_index"] = 0.into();
        self.send(out, kind, fields);
    }

    fn message(&self, status: &str, content: Value) -> Value {
        json!({
            "id":self.item, "type":"message", "role":"assistant",
            "status":status, "content":content
        })
    }

    pub fn delta(&mut self, out: &mut Vec<Value>, first: bool, delta: &str) {
        if first {
            self.send(
                out,
                "output_item.added",
                json!({
                    "output_index":0, "item":self.message("in_progress",json!([]))
                }),
            );
            self.content_event(
                out,
                "content_part.added",
                json!({
                    "part":{"type":"output_text","text":"","annotations":[]}
                }),
            );
        }
        self.content_event(out, "output_text.delta", json!({"delta":delta}));
    }

    fn tool(&mut self, out: &mut Vec<Value>, index: usize, tool: &Value) {
        let (key, prefix) = if tool["type"] == "custom_tool_call" {
            ("input", "custom_tool_call_input")
        } else {
            ("arguments", "function_call_arguments")
        };
        let mut pending = tool.clone();
        pending["status"] = "in_progress".into();
        pending[key] = "".into();
        self.send(
            out,
            "output_item.added",
            json!({"output_index":index,"item":pending}),
        );
        self.send(
            out,
            &format!("{prefix}.delta"),
            json!({
                "output_index":index,"item_id":tool["id"],"delta":tool[key]
            }),
        );
        self.send(
            out,
            &format!("{prefix}.done"),
            json!({
                "output_index":index,"item_id":tool["id"],(key):tool[key]
            }),
        );
        self.send(
            out,
            "output_item.done",
            json!({"output_index":index,"item":tool}),
        );
    }

    pub fn finish(
        &mut self,
        receipt: Value,
        text: &str,
        tools: Vec<Value>,
        incomplete: Option<&str>,
    ) -> Vec<Value> {
        let mut out = vec![];
        let mut output = vec![];
        let status = if incomplete.is_some() {
            "incomplete"
        } else {
            "completed"
        };
        if !text.is_empty() {
            let full = json!({"type":"output_text","text":text,"annotations":[]});
            let message = self.message(status, json!([full]));
            self.content_event(&mut out, "output_text.done", json!({"text":text}));
            self.content_event(&mut out, "content_part.done", json!({"part":full}));
            self.send(
                &mut out,
                "output_item.done",
                json!({"output_index":0,"item":message}),
            );
            output.push(message);
        }
        for tool in tools {
            self.tool(&mut out, output.len(), &tool);
            output.push(tool);
        }
        let mut response = self.response(receipt, status);
        response["output"] = Value::Array(output);
        if let Some(reason) = incomplete {
            response["incomplete_details"] = json!({"reason":reason});
        }
        let mut fields = json!({});
        fields["response"] = response;
        self.send(&mut out, status, fields);
        out
    }
}
